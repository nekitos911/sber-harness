import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const provider = fileURLToPath(new URL('./fixtures/steer-provider.mjs', import.meta.url));

test('ACP carries a correction above the MCP limit after both native calls finish', async t => {
  const root = tmpDir('steer-native-');
  const cwd = makeRepo(path.join(root, 'repo'));
  const shim = path.join(root, 'fixture.cmd');
  fs.writeFileSync(shim, 'set GIGACODE_PACKAGE_IDENTITY=' + 'a'.repeat(64) + '\n');
  const h = await startTestServer({ recovery: { autoResume: false }, integrations: { pr: { enabled: false } },
    agents: { fixture: { launcher: 'gigacode', transport: 'acp', command: shim, node: process.execPath,
      cliEntry: provider, isolatedHome: true, modelsDiscovery: null, acpClientFs: true } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const chat = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd });
  assert.equal(chat.status, 200);
  const route = '/api/sessions/' + chat.body.id;
  const current = async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.body.id);
  const send = async (text, clientMessageId) => {
    const response = await h.api('POST', route + '/messages', { text, clientMessageId });
    assert.equal(response.status, 200, JSON.stringify(response.body));
  };
  const gate = file => fs.writeFileSync(path.join(cwd, file), '');
  const records = name => {
    const file = path.join(cwd, name + '.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) : [];
  };
  await send('#steer-native-batch', 'native-start');
  const nativeTools = async () => (await h.api('GET', route + '/messages')).body.flatMap(m => m.tool ?? []);
  await waitFor(async () => (await nativeTools()).some(tool => tool.id === 'native-b' && tool.status === 'running'));
  const before = await current();
  const long = 'a'.repeat(7999);
  await send(long, 'native-long');
  await send('Уточнение B #native-correction', 'native-short');
  await send('Уточнение C', 'native-last');
  gate('a.done');
  await waitFor(async () => (await nativeTools()).some(tool => tool.id === 'native-a' && tool.status === 'ok'));
  assert.deepEqual(records('operations'), ['native-a']);
  gate('b.done');
  await waitFor(async () => (await h.api('GET', route + '/delivery/native-last')).body.receipt?.state === 'completed');
  const after = await current();
  assert.ok(before.acpConnection.pid);
  assert.equal(after.acpConnection.pid, before.acpConnection.pid);
  assert.equal(after.externalSessionId, before.externalSessionId);
  assert.deepEqual(records('operations'), ['native-a', 'native-b', 'cancel', 'new decision']);
  assert.equal(records('prompts').length, 2);
  const prompt = records('prompts')[1];
  assert.match(prompt, /Уточнение пользователя к текущей работе/);
  assert.ok(prompt.includes(long) && prompt.indexOf(long) < prompt.indexOf('Уточнение B') &&
    prompt.indexOf('Уточнение B') < prompt.indexOf('Уточнение C'));
});

for (const transport of ['acp', 'headless']) {
  test(transport + ' keeps short steer behind a correction that exceeds the MCP limit', async t => {
    const cwd = tmpDir('steer-order-');
    const h = await startTestServer({ recovery: { autoResume: false },
      integrations: { pr: { enabled: false } },
      agents: { fixture: { launcher: 'mock', transport, command: [process.execPath, provider], modelsDiscovery: null } } });
    t.after(async () => { await h.close(); rmrf(cwd); });
    const chat = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd });
    assert.equal(chat.status, 200);
    const route = '/api/sessions/' + chat.body.id;
    const messages = async () => (await h.api('GET', route + '/messages')).body;
    const send = async (text, clientMessageId, deliveryMode = 'steer') => {
      const response = await h.api('POST', route + '/messages', { text, clientMessageId, deliveryMode });
      assert.equal(response.status, 200, JSON.stringify(response.body));
    };
    const gate = file => fs.writeFileSync(path.join(cwd, file), '');
    const records = name => {
      const file = path.join(cwd, name + '.jsonl');
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) : [];
    };
    const long = 'я'.repeat(4100);
    const short = 'Отмени предыдущее. Вариант B';
    await send('#steer-flow', 'original-001');
    await waitFor(async () => (await messages()).some(m => m.tool?.id === 'first' && m.tool.status === 'running'));
    await send('Обычная очередь', 'queue-0001', 'queue');
    await send(long, 'steer-long');
    await send(short, 'steer-short');
    for (const step of ['first', 'second']) {
      gate(step + '.open');
      gate(step + '.publish');
    }
    await waitFor(async () => (await h.api('GET', route + '/delivery/queue-0001')).body.receipt?.state === 'completed');
    assert.deepEqual(records('mcp').map(reply => reply.content.length), [1, 1]);
    assert.deepEqual(records('operations'), ['A', 'B', 'C']);
    const prompt = records('prompts').at(1);
    assert.ok(prompt.includes(long) && prompt.indexOf(long) < prompt.indexOf(short));
    assert.equal(records('prompts').at(2), 'Обычная очередь');
    const ids = ['steer-long', 'steer-short'];
    assert.deepEqual((await messages()).filter(m => ids.includes(m.clientMessageId)).map(m => m.clientMessageId), ids);
    for (const id of ids) {
      const { receipt } = (await h.api('GET', route + '/delivery/' + id)).body;
      assert.equal(receipt.state, 'completed');
    }
  });
}
