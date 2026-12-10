import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const provider = fileURLToPath(new URL('./fixtures/steer-provider.mjs', import.meta.url));
async function fixture(t, transport, { atRoot = false } = {}) {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const cwd = atRoot ? root : repo;
  const agentsDir = path.join(root, 'profiles');
  fs.mkdirSync(agentsDir);
  fs.writeFileSync(path.join(agentsDir, 'Explore.md'), '---\napprovalMode: plan\n---\nRead only.\n');
  const configOverrides = { history: { adopt: false }, recovery: { autoResume: false }, mcpServersFrom: null,
    integrations: { tasks: { enabled: false }, pr: { enabled: false } },
    ...(atRoot ? { workspaces: { root, repos: ['repo'] } } : {}),
    agents: { fixture: { launcher: 'mock', transport, agentsDir, command: [process.execPath, provider] } } };
  const h = await startTestServer(configOverrides);
  let reopened;
  t.after(async () => { await reopened?.close(); await h.close(); rmrf(root); });
  const { body: chat } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd });
  const route = `/api/sessions/${chat.id}`;
  const send = async (text, clientMessageId, deliveryMode) => {
    const result = await h.api('POST', route + '/messages', { text, clientMessageId, deliveryMode });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.receipt;
  };
  const messages = async () => (await h.api('GET', route + '/messages')).body;
  const receipt = async id => (await h.api('GET', route + '/delivery/' + id)).body.receipt;
  const records = name => {
    const file = path.join(cwd, name + '.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  };
  const gate = name => fs.writeFileSync(path.join(cwd, name), '');
  const tool = id => waitFor(async () => (await messages()).some(m => m.tool?.id === id && m.tool.status === 'running'));
  const restart = async () => {
    await h.srv.close();
    reopened = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides });
    return async (method, endpoint, body) => {
      const response = await fetch(reopened.url + endpoint, { method, headers: { 'x-harness-token': reopened.token, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body) });
      return response.json();
    };
  };
  return { h, chat, route, send, messages, receipt, records, gate, tool, restart };
}

for (const transport of ['acp', 'headless']) test(`${transport} delivers two corrections through existing MCP results between operations`, async t => {
  const f = await fixture(t, transport);
  await f.send('#steer-flow', 'original-001');
  await f.tool('first');
  await f.send('Это подождёт', 'fifo-001', 'queue');
  const first = 'Проверь B  точно\nи покажи результат.';
  const firstReceipt = await f.send(first, 'steer-001');
  assert.equal(firstReceipt.state, 'queued');
  const next = 'Проверь B в другом режиме.';
  await f.send(next, 'steer-002', 'steer');
  f.gate('first.open');
  const mcp = await waitFor(() => f.records('mcp')[0]);
  assert.equal((await f.receipt('steer-001')).state, 'dispatching');
  assert.equal((await f.receipt('fifo-001')).state, 'queued');
  assert.equal(mcp.content.length, 2);
  assert.doesNotThrow(() => JSON.parse(mcp.content[0].text));
  f.gate('first.publish');
  await f.tool('second');
  assert.equal(f.records('prompts').length, 1);
  assert.deepEqual(f.records('operations'), ['A', first, next, 'B']);
  const second = 'Проверь C.';
  await f.send(second, 'steer-003');
  f.gate('second.open');
  await waitFor(() => f.records('mcp')[1]);
  f.gate('second.publish');
  await waitFor(async () => (await f.receipt('fifo-001'))?.state === 'completed');
  assert.deepEqual(f.records('operations'), ['A', first, next, 'B', second, 'C']);
  assert.equal(f.records('prompts').length, 2);
  assert.equal(f.records('prompts')[1], 'Это подождёт');
  for (const id of ['steer-001', 'steer-002', 'steer-003']) {
    assert.equal((await f.receipt(id)).state, 'completed');
    const inputs = (await f.messages()).filter(m => m.clientMessageId === id);
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].turn, 1);
    assert.equal(inputs[0].deliveryVia, 'mcp');
  }
  assert.equal((await f.send(first, 'steer-001')).state, 'completed');
  if (transport === 'acp') {
    const api = await f.restart();
    const receipt = (await api('POST', f.route + '/messages', { text: first, clientMessageId: 'steer-001' })).receipt;
    assert.deepEqual([receipt.id, receipt.state, receipt.via], [firstReceipt.id, 'completed', 'mcp']);
    assert.equal(f.records('prompts').length, 2);
  }
});

test('implicit continuation stays addressed to a running chat in the projects root', async t => {
  const f = await fixture(t, 'acp', { atRoot: true });
  const opened = await f.h.api('POST', f.route + '/messages', { text: '#steer-flow', cut: true, clientMessageId: 'original-root' });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  await f.tool('first');
  const text = 'Доделай это и проверь B.';
  await f.send(text, 'steer-root');
  f.gate('first.open');
  f.gate('first.publish');
  await f.tool('second');
  assert.deepEqual(f.records('operations'), ['A', text, 'B']);
  assert.equal((await f.receipt('steer-root')).via, 'mcp');
  assert.equal((await f.messages()).find(m => m.clientMessageId === 'steer-root').turn, 1);
  f.gate('second.open');
  f.gate('second.publish');
});

test('a different ACP tool result cannot confirm an MCP receipt across restart', async t => {
  const f = await fixture(t, 'acp');
  await f.send('#steer-flow', 'original-spoof');
  await f.tool('first');
  const text = 'Уточнение с неизвестной доставкой';
  const queued = await f.send(text, 'unknown-inband');
  f.gate('first.spoof');
  f.gate('first.open');
  await waitFor(async () => (await f.messages()).some(m => m.tool?.id === 'other' && m.tool.status === 'ok'));
  assert.equal((await f.receipt('unknown-inband')).state, 'dispatching');
  const api = await f.restart();
  const replay = await api('POST', f.route + '/messages', { text, clientMessageId: 'unknown-inband' });
  assert.equal(replay.receipt.id, queued.id);
  assert.equal(replay.receipt.state, 'unknown_delivery');
  const state = (await api('GET', '/api/state')).sessions.find(s => s.id === f.chat.id);
  assert.ok(state.acpRecovery || state.interrupted?.reason === 'unknown_result', JSON.stringify(state));
  const transcript = await api('GET', f.route + '/messages');
  const [record, ...duplicates] = transcript.filter(m => m.clientMessageId === 'unknown-inband');
  assert.equal(record.text, text);
  assert.equal(record.queueId, queued.id);
  assert.equal(record.deliveryState, 'unknown_delivery');
  assert.deepEqual(duplicates, []);
  assert.equal(f.records('prompts').length, 1);
});

test('a released Harness worker wait carries the user input in the parent turn and leaves the worker running', async t => {
  const f = await fixture(t, 'acp');
  await f.send('#steer-wait', 'original-wait');
  await f.tool('first');
  f.gate('first.open');
  const state = async () => (await f.h.api('GET', '/api/state')).body.sessions;
  const child = await waitFor(async () => (await state()).find(s => s.awaitedBy === f.chat.id && s.status === 'running'));
  const text = 'Проверь B, пока исполнитель читает A.';
  await f.send(text, 'steer-wait-child');
  const response = await waitFor(() => f.records('mcp')[0]);
  assert.equal(JSON.parse(response.content[0].text).status, 'background');
  assert.equal(response.content.length, 2);
  f.gate('first.publish');
  await waitFor(async () => (await f.receipt('steer-wait-child'))?.state === 'completed');
  assert.deepEqual(f.records('operations'), ['A', text, 'B']);
  const retained = (await state()).find(s => s.id === child.id);
  assert.equal(retained.status, 'running');
  assert.equal(retained.awaitedBy, null);
  assert.equal((await f.messages()).find(m => m.clientMessageId === 'steer-wait-child').turn, 1);
  f.gate('child.finish');
});
