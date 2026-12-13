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
    return async (method, endpoint, body, headers = {}) => {
      const response = await fetch(reopened.url + endpoint, { method, headers: { 'x-harness-token': reopened.token, 'content-type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body) });
      return response.json();
    };
  };
  return { h, chat, route, send, messages, receipt, records, gate, tool, restart };
}

test('lost advice echo stays unconfirmed and the next MCP reply does not repeat it', async t => {
  const f = await fixture(t, 'headless');
  f.gate('advice.drop');
  await f.send('#guard-flow', 'guard-lost');
  for (const id of ['advice', 'retry']) {
    await f.tool(id);
    f.gate(id + '.open');
    f.gate(id + '.publish');
  }
  await waitFor(async () => (await f.messages()).some(m => m.tool?.id === 'retry' && m.tool.status === 'ok'));
  const [first, retry] = f.records('mcp');
  assert.match(first.content.at(-1).text, /adviceReceipt/);
  assert.equal(retry.content.length, 1);
  const notes = (await f.messages()).filter(m => m.systemInfo === 'behavior-guard');
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /Доставка не подтверждена/);
  assert.equal(f.records('prompts').length, 1);
});

for (const transport of ['headless', 'acp']) test(transport + ' behavior advice rides a completed send_message with its result intact', async t => {
  const f = await fixture(t, transport);
  await f.send('#guard-flow', 'original-guard');
  await f.tool('advice');
  const notes = async () => (await f.messages()).filter(m => m.systemInfo === 'behavior-guard');
  assert.match((await notes())[0].text, /Доставка не подтверждена/);
  f.gate('advice.open');
  const response = await waitFor(() => f.records('mcp')[0]);
  assert.equal(response.isError, false);
  assert.equal(response.content.length, 2);
  assert.match(response.content[1].text, /adviceReceipt/);
  assert.match((await notes())[0].text, /Доставка не подтверждена/);
  f.gate('advice.publish');
  await waitFor(async () => (await notes()).some(m => m.text.includes('Доставка подтверждена')));
  assert.equal((await f.messages()).find(m => m.tool?.id === 'advice').tool.output, response.content[0].text);
  assert.equal((await notes()).length, 1);
  const { notifications } = (await f.h.api('GET', '/api/state')).body;
  assert.equal(notifications.filter(n => n.text === 'Fixture side effect').length, 1);
  assert.equal(f.records('prompts').length, 1);
});

test('a successful read loop gets advice through another completed tool, without replay or a new turn', async t => {
  const f = await fixture(t, 'headless');
  await f.send('#guard-success', 'repeat-read');
  await f.tool('advice');
  f.gate('advice.open');
  const response = await waitFor(() => f.records('mcp')[0]);
  assert.match(response.content[1].text, /те же данные/);
  f.gate('advice.publish');
  await waitFor(async () => (await f.messages()).some(m => m.systemInfo === 'behavior-guard' && m.text.includes('Доставка подтверждена')));
  assert.equal(f.records('prompts').length, 1);
});

test('a pending user message takes priority over advice on the same reply', async t => {
  const f = await fixture(t, 'acp');
  await f.send('#guard-flow', 'original-guard');
  await f.tool('advice');
  await f.send('Уточнение', 'guard-user-input');
  f.gate('advice.open');
  const response = await waitFor(() => f.records('mcp')[0]);
  assert.equal(response.content.length, 2);
  assert.match(response.content[1].text, /Уточнение/);
  assert.doesNotMatch(response.content[1].text, /adviceReceipt/);
  f.gate('advice.publish');
  await waitFor(async () => (await f.receipt('guard-user-input')).state === 'completed');
  const note = (await f.messages()).find(m => m.systemInfo === 'behavior-guard');
  assert.match(note.text, /Доставка не подтверждена/);
  assert.equal(f.records('prompts').length, 1);
});

test('another ACP call cannot confirm advice even when it echoes the receipt', async t => {
  const f = await fixture(t, 'acp');
  f.gate('advice.spoof');
  f.gate('advice.drop');
  await f.send('#guard-flow', 'original-guard');
  await f.tool('advice');
  f.gate('advice.open');
  await waitFor(async () => (await f.messages()).some(m => m.tool?.id === 'other' && m.tool.status === 'ok'));
  assert.match((await f.messages()).find(m => m.systemInfo === 'behavior-guard').text, /Доставка не подтверждена/);
  f.gate('advice.publish');
  await f.tool('retry');
  f.gate('retry.open');
  const retry = await waitFor(() => f.records('mcp')[1]);
  f.gate('retry.publish');
  assert.equal(retry.content.length, 1);
  assert.match((await f.messages()).find(m => m.systemInfo === 'behavior-guard').text, /Доставка не подтверждена/);
});

test('a task edit between the MCP response and echo leaves advice unconfirmed', async t => {
  const f = await fixture(t, 'acp');
  const { body: task } = await f.h.api('POST', '/api/tasks', { title: 'Guard revision fixture' });
  assert.equal((await f.h.api('POST', `/api/tasks/${task.id}/assign`, { sessionId: f.chat.id })).status, 200);
  await waitFor(async () => f.records('prompts').length === 1 &&
    (await f.h.api('GET', '/api/state')).body.sessions.find(s => s.id === f.chat.id)?.status === 'idle');
  await f.send('#guard-flow', 'original-guard');
  await f.tool('advice');
  f.gate('advice.open');
  const response = await waitFor(() => f.records('mcp')[0]);
  assert.match(response.content[1].text, /adviceReceipt/);
  assert.equal((await f.h.api('PATCH', `/api/tasks/${task.id}`, { description: 'Revised requirement' })).status, 200);
  f.gate('advice.publish');
  const settled = await waitFor(async () => (await f.messages()).find(m => m.tool?.id === 'advice' && m.tool.status === 'ok'));
  assert.equal(settled.tool.output, response.content[0].text);
  assert.match((await f.messages()).find(m => m.systemInfo === 'behavior-guard').text, /Доставка не подтверждена/);
  assert.equal(f.records('prompts').length, 2);
});

test('ACP with no final MCP reply keeps advice unconfirmed and opens no prompt', async t => {
  const f = await fixture(t, 'acp');
  await f.send('#guard-no-reply', 'original-guard');
  await waitFor(async () => (await f.receipt('original-guard')).state === 'completed');
  assert.match((await f.messages()).find(m => m.systemInfo === 'behavior-guard').text, /Доставка не подтверждена/);
  assert.deepEqual(f.records('mcp'), []);
  assert.equal(f.records('prompts').length, 1);
});

for (const transport of ['acp', 'headless']) test(`${transport} sends a selected queued message on the live turn without restarting or resuming other chats`, async t => {
  const f = await fixture(t, transport);
  const other = await f.h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: f.h.dataDir });
  await f.send('#steer-flow', 'original-001');
  await f.tool('first');
  const { instanceId } = (await f.h.api('GET', '/api/runtime/status')).body;
  await f.h.api('POST', '/api/runtime/pause', { instanceId });
  await f.h.api('POST', '/api/sessions/' + other.body.id + '/messages', { text: 'untouched' });
  await f.send('Это подождёт', 'fifo-001', 'queue');
  const choice = await f.send('Уточнение внутри хода', 'manual-now-001', 'queue');
  const select = () => f.h.api('POST', f.route + '/queue/send',
    { targetId: choice.id, expectedTurn: 1, manualSend: true, interrupt: false });
  assert.equal((await select()).status, 200);
  assert.equal((await select()).status, 200);
  f.gate('first.open');
  await waitFor(() => f.records('mcp').length);
  f.gate('first.publish');
  await f.tool('second');
  f.gate('second.open');
  await waitFor(() => f.records('mcp').length === 2);
  f.gate('second.publish');
  await waitFor(async () => (await f.receipt('original-001')).state === 'completed');
  assert.deepEqual(f.records('operations'), ['A', 'Уточнение внутри хода', 'B', 'C']);
  assert.equal(f.records('prompts').length, 1);
  assert.equal((await f.receipt('manual-now-001')).state, 'completed');
  assert.equal((await f.receipt('fifo-001')).state, 'queued');
  const [delivered] = (await f.messages()).filter(m => m.clientMessageId === 'manual-now-001');
  assert.equal(delivered.deliveryVia, 'mcp');
  assert.equal(delivered.turn, 1);
  assert.equal((await f.h.api('GET', '/api/runtime/status')).body.mode, 'paused');
  const neighbour = (await f.h.api('GET', '/api/state')).body.sessions.find(s => s.id === other.body.id);
  assert.equal(neighbour.turnCount, 0);
  assert.deepEqual(neighbour.queue.map(q => q.text), ['untouched']);
});

test('Сейчас не отменяет занятую оболочку и передаёт выбранное сообщение первым после естественного завершения', async t => {
  const f = await fixture(t, 'acp');
  await f.send('#steer-shell', 'shell-original');
  await f.tool('shell');
  await f.send('Следующее', 'shell-later', 'queue');
  const choice = await f.send('Сначала это', 'shell-now', 'queue');
  const select = await f.h.api('POST', f.route + '/queue/send', { targetId: choice.id, expectedTurn: 1, manualSend: true });
  assert.equal(select.status, 200);
  f.gate('shell.finish');
  await waitFor(() => f.records('operations').includes('shell effect'));
  assert.equal(f.records('prompts').length, 1);
  f.gate('shell.end');
  await waitFor(async () => (await f.receipt('shell-later')).state === 'completed');
  assert.equal((await f.receipt('shell-original')).state, 'completed');
  assert.deepEqual(f.records('prompts').slice(1), ['Сначала это', 'Следующее']);
});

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
  const pending = await f.send(second, 'steer-003');
  assert.equal((await f.h.api('POST', f.route + '/queue/send',
    { interrupt: true, targetId: pending.id, expectedTurn: 1 })).status, 200);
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

async function mailSender(f) {
  const started = await f.h.api('POST', '/api/agent/worker_run', { spec: '#linger-child', profile: 'Explore', background: true },
    { 'x-harness-session': f.chat.id });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const sender = started.body.sessionId;
  return async (text, subtype, client_op_id) => {
    const sent = await f.h.api('POST', '/api/agent/send_message', { to: 'parent', body: text, subtype, client_op_id },
      { 'x-harness-session': sender });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    return { sender, receipt: sent.body.receipt };
  };
}

for (const transport of ['headless', 'acp']) test(`${transport} confirms important agent mail alongside human steer and holds info in FIFO`, async t => {
  const f = await fixture(t, transport);
  await f.send('#steer-flow', 'agent-role-original');
  await f.tool('first');
  const send = await mailSender(f);
  const info = await send('Обычная информация.', 'info', 'test-info');
  const finding = 'Блокер от исполнителя.';
  const important = await send(finding, 'blocking_finding', 'test-finding');
  const human = 'Уточнение человека.';
  assert.equal((await f.h.api('POST', f.route + '/messages', {
    text: human, clientMessageId: 'human-role-steer', agentMessage: { role: 'agent', senderSessionId: important.sender },
  })).status, 200);
  f.gate('first.open');
  const reply = await waitFor(() => f.records('mcp')[0]);
  const { messages } = JSON.parse(reply.content[1].text.trim().split('\n').at(-1));
  assert.deepEqual(messages.map(m => [m.role, m.text]), [['agent', finding], ['user', human]]);
  assert.equal(messages[0].senderSessionId, important.sender);
  assert.equal(messages[0].senderRole, 'worker');
  assert.equal(messages[0].kind, 'message');
  assert.equal((await f.receipt(important.receipt.clientMessageId)).state, 'dispatching');
  assert.equal((await f.receipt(info.receipt.clientMessageId)).state, 'queued');
  f.gate('first.publish');
  await f.tool('second');
  assert.deepEqual(f.records('operations'), ['A', finding, human, 'B']);
  const records = (await f.messages()).filter(m => m.clientMessageId === important.receipt.clientMessageId);
  assert.equal(records.length, 1);
  assert.equal(records[0].text, finding);
  assert.equal(records[0].agentMessage.senderSessionId, important.sender);
  assert.deepEqual((await send(finding, 'blocking_finding', 'test-finding')).receipt,
    await f.receipt(important.receipt.clientMessageId));
  assert.equal(f.records('prompts').length, 1);
  // The queued note must drain even when the child connects before the parent finishes its turn.
  const [parent, child] = await waitFor(async () => {
    const { sessions } = (await f.h.api('GET', '/api/state')).body;
    const ids = [f.chat.id, important.sender].map(id => sessions.find(s => s.id === id)?.externalSessionId);
    return ids.every(Boolean) && ids;
  }, { what: 'parent and child provider sessions' });
  assert.notEqual(parent, child);
  f.gate('second.open');
  f.gate('second.publish');
  await waitFor(async () => (await f.receipt(info.receipt.clientMessageId))?.state === 'completed');
  assert.equal(f.records('prompts').length, 2);
  f.gate('child.finish');
});

test('ACP carries queued corrections on the first MCP reply after a permission is resolved', async t => {
  const f = await fixture(t, 'acp');
  await f.send('#steer-permission', 'before-permission');
  const permission = await waitFor(async () => (await f.messages()).find(m => m.kind === 'permission')?.permission);
  const send = await mailSender(f);
  const human = 'Учти ещё один сценарий.';
  const critical = 'Ошибка при чтении настроек.';
  const clarification = 'Сравни требования к разным версиям.';
  await f.send(human, 'during-permission');
  const urgent = await send(critical, 'critical_error', 'critical');
  f.gate('first.open');
  assert.equal((await waitFor(() => f.records('mcp')[0])).content.length, 1);
  f.gate('first.publish');
  assert.equal((await f.h.api('POST', f.route + '/permission', { permissionId: permission.id, optionId: 'reject' })).status, 200);
  await f.tool('second');
  const extra = await send(clarification, 'requirements_clarification', 'clarification');
  f.gate('second.open');
  const reply = await waitFor(() => f.records('mcp')[1]);
  assert.equal(reply.content.length, 2);
  const { messages } = JSON.parse(reply.content[1].text.trim().split('\n').at(-1));
  assert.deepEqual(messages.map(m => [m.role, m.subtype, m.text]), [
    ['user', undefined, human], ['agent', 'critical_error', critical], ['agent', 'requirements_clarification', clarification],
  ]);
  f.gate('second.publish');
  await waitFor(() => f.records('operations').includes('C'));
  for (const id of ['during-permission', urgent.receipt.clientMessageId, extra.receipt.clientMessageId]) {
    await waitFor(async () => (await f.receipt(id)).state === 'completed');
    assert.equal((await f.receipt(id)).via, 'mcp');
    assert.equal((await f.messages()).filter(m => m.clientMessageId === id).length, 1);
  }
  assert.deepEqual(f.records('operations'), ['A', 'B', human, critical, clarification, 'C']);
  assert.equal(f.records('prompts').length, 1);
  f.gate('child.finish');
});

test('important agent mail preserves an active ACP shell and waits for the next eligible turn', async t => {
  const f = await fixture(t, 'acp');
  await f.send('#steer-shell', 'active-shell-original');
  await f.tool('shell');
  const send = await mailSender(f);
  const text = 'Проверь результат команды перед продолжением.';
  const { receipt } = await send(text, 'blocking_finding', 'active-shell-finding');
  assert.equal(receipt.state, 'queued');
  assert.equal(f.records('prompts').length, 1);
  f.gate('shell.finish');
  await waitFor(() => f.records('operations').includes('shell effect'));
  assert.deepEqual(f.records('operations'), ['shell effect']);
  assert.equal((await f.receipt(receipt.clientMessageId)).state, 'queued');
  assert.equal(f.records('prompts').length, 1);
  f.gate('shell.end');
  await waitFor(async () => (await f.receipt(receipt.clientMessageId))?.state === 'completed');
  assert.equal(f.records('prompts').length, 2);
  assert.equal((await f.messages()).filter((message) => message.text === text).length, 1);
  f.gate('child.finish');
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
  const send = await mailSender(f);
  const agent = await send('Результат без подтверждения.', 'dependency_result', 'unknown-agent');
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
  const agentReceipt = (await api('GET', f.route + '/delivery/' + agent.receipt.clientMessageId)).receipt;
  assert.deepEqual([agentReceipt.id, agentReceipt.state], [agent.receipt.id, 'unknown_delivery']);
  const replayedAgent = await api('POST', '/api/agent/send_message', { to: 'parent', body: 'Результат без подтверждения.',
    subtype: 'dependency_result', client_op_id: 'unknown-agent' }, { 'x-harness-session': agent.sender });
  assert.deepEqual(replayedAgent.receipt, agentReceipt);
  const agentRecord = transcript.filter(m => m.clientMessageId === agentReceipt.clientMessageId);
  assert.equal(agentRecord.length, 1);
  assert.equal(agentRecord[0].agentMessage.senderSessionId, agent.sender);
  assert.equal(f.records('prompts').length, 1);
});

for (const transport of ['headless', 'acp']) test(`${transport}: a late Harness worker wait carries pending input before the deadline and leaves the worker running`, async t => {
  const f = await fixture(t, transport);
  await f.send('#steer-wait', 'original-wait');
  await f.tool('first');
  const state = async () => (await f.h.api('GET', '/api/state')).body.sessions;
  const text = 'Проверь B, пока исполнитель читает A.';
  await f.send(text, 'steer-wait-child');
  f.gate('first.open');
  const response = await waitFor(() => f.records('mcp')[0], { timeout: 5000, what: 'released MCP result without waiting for the steer deadline' });
  const child = await waitFor(async () => (await state()).find(s => s.parentId === f.chat.id && s.status === 'running'));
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

test('important agent mail wakes the real coordinator wait before the worker finishes', async t => {
  const f = await fixture(t, 'acp');
  await f.send('#steer-wait', 'agent-wait-original');
  await f.tool('first');
  f.gate('first.open');
  const state = async () => (await f.h.api('GET', '/api/state')).body.sessions;
  const worker = await waitFor(async () => (await state()).find(s => s.awaitedBy === f.chat.id && s.status === 'running'));
  const text = 'Нужна сверка результата B.';
  const sent = await f.h.api('POST', '/api/agent/send_message', { to: 'parent', body: text,
    subtype: 'blocking_finding', client_op_id: 'agent-wait' }, { 'x-harness-session': worker.id });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const result = await waitFor(() => f.records('mcp')[0], { timeout: 5000, what: 'released MCP result with important mail' });
  assert.equal(JSON.parse(result.content[0].text).status, 'background');
  const [delivered] = JSON.parse(result.content[1].text.trim().split('\n').at(-1)).messages;
  assert.deepEqual([delivered.role, delivered.senderSessionId, delivered.text], ['agent', worker.id, text]);
  assert.equal((await f.receipt(sent.body.receipt.clientMessageId)).state, 'dispatching');
  f.gate('first.publish');
  await waitFor(async () => (await f.receipt(sent.body.receipt.clientMessageId))?.state === 'completed');
  assert.deepEqual(f.records('operations'), ['A', text, 'B']);
  const child = (await state()).find(s => s.id === worker.id);
  assert.equal(child.status, 'running');
  assert.equal(child.awaitedBy, null);
  assert.equal(f.records('prompts').length, 1);
  f.gate('child.finish');
});
