import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const provider = fileURLToPath(new URL('./fixtures/steer-provider.mjs', import.meta.url));
async function fixture(t, transport, { atRoot = false, launcher = 'mock', secondRepo = false } = {}) {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  if (secondRepo) makeRepo(path.join(root, 'other'));
  const cwd = atRoot ? root : repo;
  const agentsDir = path.join(root, 'profiles');
  fs.mkdirSync(agentsDir);
  fs.writeFileSync(path.join(agentsDir, 'Explore.md'), '---\napprovalMode: plan\n---\nRead only.\n');
  const shim = path.join(root, 'fixture.cmd');
  if (launcher === 'gigacode') fs.writeFileSync(shim, 'set GIGACODE_PACKAGE_IDENTITY=' + 'a'.repeat(64) + '\n');
  const launch = launcher === 'gigacode'
    ? { command: shim, node: process.execPath, cliEntry: provider, isolatedHome: true, modelsDiscovery: null, acpClientFs: true }
    : { command: [process.execPath, provider] };
  const configOverrides = { history: { adopt: false }, recovery: { autoResume: false }, mcpServersFrom: null,
    integrations: { tasks: { enabled: false }, pr: { enabled: false } },
    ...(atRoot ? { workspaces: { root, repos: secondRepo ? ['repo', 'other'] : ['repo'] } } : {}),
    agents: { fixture: { launcher, transport, agentsDir, ...launch } } };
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

async function optionalQuestion(f, text) {
  const q = await f.h.api('POST', '/api/agent/ask', { question: text, blocking: false }, { 'x-harness-session': f.chat.id });
  assert.equal(q.status, 200);
  const { questionId, expectedTurn } = q.body;
  const answer = value => f.h.api('POST', f.route + '/answer', {
    questionId, expectedTurn, ...(value == null ? { skip: true } : { answer: value }),
  });
  const current = async () => (await f.messages()).find(m => m.id === questionId)?.question;
  return { questionId, expectedTurn, answer, current };
}

for (const transport of ['acp', 'headless']) test(transport + ' передаёт два ответа в текущем ходе по порядку, без повторного запуска', async t => {
  const f = await fixture(t, transport);
  await f.send('#steer-flow', 'optional-start');
  await f.tool('first');
  const first = await optionalQuestion(f, 'Куда сохранить?');
  const second = await optionalQuestion(f, 'Что проверять?');
  assert.equal((await first.answer('В каталог отчётов')).status, 200);
  assert.equal((await first.answer('В каталог отчётов')).status, 200);
  assert.equal((await second.answer('Только YAML')).status, 200);
  const session = async () => (await f.h.api('GET', '/api/state')).body.sessions.find(s => s.id === f.chat.id);
  assert.deepEqual((await session()).queue.map(item => item.answerTo), [first.questionId, second.questionId]);
  assert.equal((await first.current()).answerDelivery, 'queued');
  f.gate('first.open');
  const reply = await waitFor(() => f.records('mcp')[0]);
  const addressed = JSON.parse(reply.content[1].text.split('\n').at(-1)).messages;
  assert.deepEqual(addressed.map(m => [m.role, m.answerTo, m.text]), [
    ['user', first.questionId, 'В каталог отчётов'], ['user', second.questionId, 'Только YAML'],
  ]);
  assert.equal((await first.current()).answerDelivery, 'dispatching');
  f.gate('first.publish');
  await f.tool('second');
  assert.equal((await first.current()).answerDelivery, 'completed');
  assert.equal((await second.current()).answerDelivery, 'completed');
  assert.equal((await session()).queue.length, 0);
  assert.equal((await session()).turnCount, 1);
  f.gate('second.open');
  f.gate('second.publish');
  await waitFor(async () => (await f.receipt('optional-start')).state === 'completed');
  assert.deepEqual(f.records('operations'), ['A', 'В каталог отчётов', 'Только YAML', 'B', 'C']);
  assert.equal(f.records('prompts').length, 1);
  assert.deepEqual((await f.messages()).filter(m => m.answerTo).map(m => m.answerTo), [first.questionId, second.questionId]);
});

test('после обнаружения двух проектов ведущий один раз пересматривает самостоятельную работу', async t => {
  const f = await fixture(t, 'acp', { atRoot: true, launcher: 'gigacode', secondRepo: true });
  for (const name of ['after-0', 'after-1', 'after-2', 'again']) {
    f.gate(name + '.open');
    f.gate(name + '.publish');
  }
  await f.send('Собери результаты в сервисах из списка #project-batch', 'projects');
  await waitFor(async () => (await f.receipt('projects')).state === 'completed');
  const replies = f.records('mcp').map(row => JSON.parse(row.content[0].text));
  assert.deepEqual(replies.map(r => !!r.next), [false, false, true, false]);
  assert.match(replies[2].next, /independent_parts.*submit_plan/);
  assert.match(f.records('prompts')[0], /check_in/);
  assert.equal(f.records('prompts').length, 1);
});

test('обычный Enter после нативных команд передаёт уточнение в той же ACP-сессии, не обрывая ни одну команду', async t => {
  const f = await fixture(t, 'acp', { launcher: 'gigacode', atRoot: true });
  const current = async () => (await f.h.api('GET', '/api/state')).body.sessions.find(s => s.id === f.chat.id);
  await f.send('Проверь два результата #steer-native-batch', 'native-start');
  await f.tool('native-b');
  const before = await current();
  await f.send('Уточняю условие #native-correction', 'native-fix');
  f.gate('a.done');
  await waitFor(() => f.records('operations').length);
  await new Promise(resolve => setTimeout(resolve, 2100));
  assert.deepEqual(f.records('operations'), ['native-a']);
  assert.equal((await f.receipt('native-fix')).state, 'queued');
  f.gate('b.done');
  await waitFor(async () => (await f.receipt('native-fix')).state === 'completed', { timeout: 6000, what: 'native-only clarification' });
  const after = await current();
  assert.ok(before.acpConnection.pid);
  assert.equal(after.acpConnection.pid, before.acpConnection.pid);
  assert.equal(after.externalSessionId, before.externalSessionId);
  assert.deepEqual(f.records('operations'), ['native-a', 'native-b', 'cancel', 'new decision']);
  const prompts = f.records('prompts');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /уточнение/i);
  assert.equal(prompts[1].split('#native-correction').length, 2);
  assert.equal((await f.receipt('native-start')).state, 'completed');
  assert.ok(!(await f.messages()).some(m => /Остановлено пользователем/.test(m.text)));
  assert.equal(after.planProgress.revision, 2);
  assert.equal(after.planProgress.steps[0].status, 'completed');
  assert.equal(after.queued, 0);
});

test('если нет ответа Harness, ответ на вопрос ждёт завершения команды и передаётся один раз', async t => {
  const f = await fixture(t, 'acp');
  await f.send('#steer-shell', 'optional-shell');
  await f.tool('shell');
  const q = await optionalQuestion(f, 'Куда сохранить?');
  await q.answer('Рядом с проектом');
  assert.equal((await q.current()).answerDelivery, 'queued');
  f.gate('shell.finish');
  f.gate('shell.end');
  await waitFor(async () => (await q.current()).answerDelivery === 'completed');
  assert.deepEqual(f.records('operations'), ['shell effect']);
  assert.equal(f.records('prompts').length, 2);
  assert.ok(f.records('prompts')[1].includes(q.questionId));
  assert.equal((await f.messages()).filter(m => m.answerTo === q.questionId).length, 1);
});

test('короткий ответ не обгоняет предыдущий, который не поместился в текущий ход', async t => {
  const f = await fixture(t, 'acp');
  await f.send('#steer-flow', 'large-answer');
  await f.tool('first');
  const a = await optionalQuestion(f, 'Условия?');
  const b = await optionalQuestion(f, 'Дополнения?');
  const large = 'Пункт. '.repeat(750);
  assert.equal((await a.answer(large)).status, 200);
  assert.equal((await b.answer('Уточнение к условиям')).status, 200);
  for (const file of ['first.open', 'first.publish', 'second.open', 'second.publish']) f.gate(file);
  await waitFor(async () => (await a.current()).answerDelivery === 'completed' && (await b.current()).answerDelivery === 'completed');
  assert.deepEqual(f.records('operations'), ['A', 'B', 'C']);
  const prompts = f.records('prompts').join('\n');
  assert.ok(prompts.includes(large.trim()) && prompts.indexOf(a.questionId) < prompts.indexOf(b.questionId));
  assert.deepEqual((await f.messages()).filter(m => m.answerTo).map(m => m.answerTo), [a.questionId, b.questionId]);
});

test('следующий необязательный ask может передать ответ на предыдущий вопрос без повтора', async t => {
  const f = await fixture(t, 'acp');
  await f.send('#next-question', 'ask-next');
  await f.tool('next');
  const q = await optionalQuestion(f, 'Где хранить итог?');
  await q.answer('В отчётах');
  f.gate('next.open');
  f.gate('next.publish');
  await waitFor(async () => (await f.receipt('ask-next')).state === 'completed');
  assert.deepEqual(f.records('operations'), [
    { role: 'user', answerTo: q.questionId, expectedTurn: q.expectedTurn, text: 'В отчётах' },
  ]);
  assert.equal(f.records('prompts').length, 1);
  assert.equal((await q.current()).answerDelivery, 'completed');
  const next = (await f.messages()).find(m => m.question?.text === 'Логи приложить?');
  assert.ok(next && !next.question.answered);
});

test('неподтверждённое эхо ответа на вопрос не посылается снова', async t => {
  const f = await fixture(t, 'acp');
  await f.send('#steer-flow', 'lost-answer');
  await f.tool('first');
  const q = await optionalQuestion(f, 'Нужны подробности?');
  await q.answer('Да');
  for (const file of ['first.drop', 'first.open', 'first.publish', 'second.open', 'second.publish']) f.gate(file);
  await waitFor(async () => (await f.receipt('lost-answer')).state === 'completed');
  assert.equal((await q.current()).answerDelivery, 'unknown_delivery');
  assert.equal(f.records('prompts').length, 1);
  assert.equal(f.records('mcp').filter(reply => reply.content.length > 1).length, 1);
  assert.equal((await f.messages()).filter(m => m.answerTo === q.questionId).length, 1);
});

test('обычный координатор читает зарегистрированный проект через workspace_ops только при полном доступе', async t => {
  const f = await fixture(t, 'acp', { atRoot: true, launcher: 'gigacode' });
  const call = (action, path, extra) => f.h.api('POST', '/api/agent/workspace_ops', { action, path, ...extra },
    { 'x-harness-session': f.chat.id });
  const select = mode => f.h.api('PATCH', f.route, { approvalMode: mode });
  assert.equal((await select('auto')).status, 200);
  fs.writeFileSync(path.join(f.chat.cwd, 'repo', 'contract.txt'), 'demo');
  await f.send('Собери контракты сервисов #steer-files', 'root-read');
  await f.tool('first');
  const listing = await call('list', '.');
  assert.equal(listing.status, 200, JSON.stringify(listing.body));
  assert.deepEqual(listing.body.entries.map(x => x.name), ['repo']);
  assert.equal((await call('read', 'repo/contract.txt')).body.content, 'demo');
  assert.equal((await call('read', 'repo/.git/config')).status, 403);
  assert.equal((await call('read', 'profiles/Explore.md')).status, 403);
  assert.equal((await call('write', 'repo/contract.txt', { text: 'modified' })).status, 403);
  assert.equal(fs.readFileSync(path.join(f.chat.cwd, 'repo', 'contract.txt'), 'utf8'), 'demo');
  assert.equal((await select('default')).status, 200);
  assert.equal((await call('read', 'repo/contract.txt')).status, 403);
  for (const file of ['first.open', 'first.publish', 'second.open', 'second.publish']) f.gate(file);
  await waitFor(async () => (await f.receipt('root-read')).state === 'completed');
});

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

async function uploadImage(f, sid = f.chat.id) {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const res = await fetch(f.h.srv.url + '/api/sessions/' + sid + '/attachments?name=' + encodeURIComponent('Снимок экрана.png'), {
    method: 'POST', headers: { 'x-harness-token': f.h.srv.token, 'content-type': 'image/png' }, body: png,
  });
  assert.equal(res.status, 200);
  return { file: (await res.json()).path, png };
}

const imageCases = [['steer', 'acp'], ['queue', 'acp'], ['steer', 'headless']];
for (const [mode, transport] of imageCases) test(`изображение и уточнение доходят в одном ходе через MCP — ${mode} (${transport})`, async t => {
  const f = await fixture(t, transport, { atRoot: true, launcher: 'gigacode' });
  const first = await fetch(f.h.srv.url + f.route + '/attachments?name=work.zip', {
    method: 'POST', headers: { 'x-harness-token': f.h.srv.token }, body: Buffer.from('archive fixture'),
  });
  assert.equal(first.status, 200);
  const archive = (await first.json()).path;
  const task = mode === 'queue' ? 'Сравни требования к сервисам' : 'Собери контракты сервисов';
  const original = task + ' #steer-files [Файл №1]\n\nВложения:\n1. ' + archive;
  const opened = await f.h.api('POST', f.route + '/messages', { text: original, manualSend: true, clientMessageId: 'image-original' });
  assert.equal(opened.status, 200);
  await f.tool('first');
  const state = async () => (await f.h.api('GET', '/api/state')).body.sessions.find(s => s.id === f.chat.id);
  const lead = await state();
  assert.ok(lead.atRoot && lead.readOnly && lead.routingId && lead.role === 'coordinator');
  const providerPid = async () => transport === 'acp' ? (await state()).acpConnection.pid : (await state()).pid;
  const pid = await providerPid();
  assert.ok(pid);
  const { file, png } = await uploadImage(f);
  const draft = await uploadImage(f);
  fs.writeFileSync(path.join(f.chat.cwd, 'unpublished.json'), JSON.stringify(draft.file));
  const sentDir = path.resolve(file, '..', '..', 'sent');
  const initial = fs.readdirSync(sentDir);
  assert.equal(initial.length, 1);
  assert.ok(initial[0].endsWith('-work.zip'));
  assert.ok(!f.records('prompts')[0].includes(path.dirname(archive)));
  assert.ok(f.records('prompts')[0].includes(path.join(sentDir, initial[0])));
  const text = 'Задачи [Изображение №1]\n\nВложения:\n1. ' + file;
  const item = await f.send(text, 'image-correction', mode);
  if (mode === 'queue') {
    assert.equal((await state()).queue[0].inBandTurn, undefined);
    const choose = () => f.h.api('POST', f.route + '/queue/send',
      { targetId: item.id, expectedTurn: 1, manualSend: true });
    assert.equal((await choose()).status, 200);
    assert.equal((await choose()).status, 200);
  }
  assert.equal((await state()).queue[0].inBandTurn, 1);
  assert.deepEqual(fs.readdirSync(sentDir), initial, 'the CLI cannot see queued files yet');
  f.gate('first.open');
  await waitFor(() => f.records('mcp').length);
  assert.equal((await f.receipt('image-correction')).state, 'dispatching');
  if (transport === 'acp') fs.writeFileSync(path.join(sentDir, 'extra.txt'), 'not delivered by a user');
  f.gate('first.publish');
  await f.tool('second');
  assert.equal(await providerPid(), pid);
  if (transport === 'acp') assert.deepEqual(f.records('client-read'), [
    { sent: 'archive fixture', draftDenied: true, plantedDenied: true },
  ]);
  const [a, correction, b] = f.records('operations');
  assert.deepEqual([a, b], ['A', 'B']);
  const [intro, deliveredFile] = correction.split('\n\nВложения:\n1. ');
  assert.equal(intro, 'Задачи [Изображение №1]');
  assert.deepEqual(f.records('image'), [{ bytes: png.toString('base64'), roots: [sentDir] }]);
  assert.equal(path.dirname(deliveredFile), sentDir);
  assert.deepEqual(fs.readdirSync(sentDir).sort(), [...initial, path.basename(deliveredFile), ...(transport === 'acp' ? ['extra.txt'] : [])].sort());
  assert.ok(!correction.includes(draft.file));
  assert.deepEqual(fs.readFileSync(deliveredFile), png);
  assert.equal((await f.receipt('image-correction')).via, 'mcp');
  const visible = (await f.messages()).filter(m => m.clientMessageId === 'image-correction');
  assert.deepEqual(visible.map(m => [m.turn, m.text, m.deliveryState]), [[1, text, 'completed']]);
  f.gate('second.open');
  f.gate('second.publish');
  await waitFor(async () => (await f.receipt('image-original')).state === 'completed');
  assert.equal(f.records('prompts').length, 1);
  assert.equal(f.records('operations').length, 4);
});

test('вложения из другого чата, изменённые файлы и отменённый ввод не публикуются в текущем ходе', async t => {
  const f = await fixture(t, 'acp');
  await f.send('#steer-flow', 'scope-original');
  await f.tool('first');
  const other = await f.h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: f.h.dataDir });
  const { file } = await uploadImage(f);
  const foreign = (await uploadImage(f, other.body.id)).file;
  const sent = path.resolve(file, '..', '..', 'sent');
  const body = name => 'Смотри [Изображение №1]\n\nВложения:\n1. ' + name;
  const state = async () => (await f.h.api('GET', '/api/state')).body.sessions.find(s => s.id === f.chat.id);
  const cancel = async id => assert.equal((await f.h.api('DELETE', f.route + '/queue/' + id)).status, 200);
  const link = path.join(path.dirname(file), '20260101-000000-link.png');
  fs.linkSync(foreign, link);
  for (const [i, name] of [foreign, link, path.join(path.dirname(file), 'absent.png')].entries()) {
    const item = await f.send(body(name), 'scope-rejected-' + i);
    assert.equal((await state()).queue[0].inBandTurn, undefined);
    await cancel(item.id);
  }
  const withdrawn = await f.send(body(file), 'scope-cancelled');
  assert.equal((await state()).queue[0].inBandTurn, 1);
  await cancel(withdrawn.id);
  const changed = await f.send(body(file), 'scope-changed');
  fs.writeFileSync(file, 'changed before delivery');
  f.gate('first.open');
  await waitFor(() => f.records('mcp').length);
  assert.equal(f.records('mcp')[0].content.length, 1);
  assert.deepEqual(fs.readdirSync(sent), []);
  assert.equal((await f.receipt('scope-cancelled')).state, 'cancelled');
  assert.equal((await f.receipt('scope-changed')).state, 'queued');
  await cancel(changed.id);
  for (const gate of ['first.publish', 'second.open', 'second.publish']) f.gate(gate);
  await waitFor(async () => (await f.receipt('scope-original')).state === 'completed');
  assert.deepEqual(f.records('operations'), ['A', 'B', 'C']);
});

test('после ручной остановки повторный выбор «Сейчас» отправляет именно отложенное изображение', async t => {
  const f = await fixture(t, 'acp');
  await f.send('#steer-shell', 'photo-original');
  await f.tool('shell');
  const { file } = await uploadImage(f);
  const text = 'Задачи [Изображение №1]\n\nВложения:\n1. ' + file;
  const target = await f.send(text, 'photo-selected', 'queue');
  await f.send('Пока в очереди', 'photo-later', 'queue');
  const state = async () => (await f.h.api('GET', '/api/state')).body.sessions.find(s => s.id === f.chat.id);
  const choose = () => f.h.api('POST', f.route + '/queue/send',
    { targetId: target.id, expectedTurn: 1, manualSend: true, interrupt: false });
  assert.equal((await choose()).status, 200);
  f.gate('shell.finish');
  await waitFor(() => f.records('operations').includes('shell effect'));
  await f.h.api('POST', f.route + '/stop');
  await waitFor(async () => {
    const s = await state();
    return s.status === 'stopped' && !s.stopping && !s.pid && !s.turnClosing;
  });
  assert.equal((await f.receipt('photo-selected')).state, 'queued');
  const { instanceId } = (await f.h.api('GET', '/api/runtime/status')).body;
  await f.h.api('POST', '/api/runtime/pause', { instanceId });
  const sent = await choose();
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.ok(sent.body.turnCount === 2 || sent.body.executionQueued, 'a successful send must start or wait for admission');
  await waitFor(async () => (await f.receipt('photo-selected')).state === 'completed');
  assert.equal((await choose()).status, 409);
  assert.equal(f.records('prompts').filter(p => p.includes('Задачи [Изображение №1]')).length, 1);
  assert.equal((await f.messages()).filter(m => m.clientMessageId === 'photo-selected').length, 1);
  assert.equal((await f.receipt('photo-later')).state, 'queued');
  assert.equal((await f.h.api('GET', '/api/runtime/status')).body.mode, 'paused');
});

test('Сейчас в самопродолжении ACP передаёт только выбранный текст через check_in, без отмены и повтора', async t => {
  const f = await fixture(t, 'acp', { launcher: 'gigacode' });
  await f.send('#self-check-in', 'original-001');
  await waitFor(async () => (await f.receipt('original-001')).state === 'completed');
  f.gate('self.begin');
  await f.tool('busy');
  await f.send('Останется в очереди', 'queued-001', 'queue');
  const now = await f.send('Заверши текущую проверку', 'priority-001', 'queue');
  const select = turn => f.h.api('POST', f.route + '/queue/send', { targetId: now.id, expectedTurn: turn, manualSend: true });
  assert.equal((await select(0)).status, 409);
  assert.equal((await select(1)).status, 200);
  assert.equal((await select(1)).status, 200);
  f.gate('busy.open');
  f.gate('busy.publish');
  await f.tool('checkpoint');
  assert.deepEqual(f.records('operations'), [['busy']]);
  assert.equal((await f.receipt('priority-001')).state, 'queued');
  f.gate('checkpoint.open');
  await waitFor(async () => (await f.receipt('priority-001')).state === 'dispatching');
  f.gate('checkpoint.publish');
  await waitFor(async () => (await f.receipt('priority-001')).state === 'completed');
  assert.deepEqual(f.records('operations'), [['busy'], ['checkpoint', 'Заверши текущую проверку']]);
  assert.equal((await f.receipt('queued-001')).state, 'queued');
  assert.equal(f.records('prompts').length, 1);
});

test('остановка самопродолжения без квитанции check_in не повторяет выбранный текст', async t => {
  const f = await fixture(t, 'acp', { launcher: 'gigacode' });
  await f.send('#self-check-in', 'original-001');
  await waitFor(async () => (await f.receipt('original-001')).state === 'completed');
  for (const step of ['self.begin', 'busy.open', 'busy.publish']) f.gate(step);
  await f.tool('checkpoint');
  const now = await f.send('Проверь результат один раз', 'priority-001', 'queue');
  const url = f.route + '/queue/send';
  const target = { targetId: now.id, expectedTurn: 1 };
  assert.equal((await f.h.api('POST', url, { ...target, interrupt: true })).status, 409);
  assert.equal((await f.h.api('POST', url, { ...target, manualSend: true })).status, 200);
  f.gate('checkpoint.drop');
  f.gate('checkpoint.open');
  await waitFor(async () => (await f.receipt('priority-001')).state === 'dispatching');
  f.gate('checkpoint.publish');
  await waitFor(() => f.records('operations').length === 2);
  assert.equal((await f.h.api('POST', f.route + '/stop')).status, 200);
  assert.equal((await f.receipt('priority-001')).state, 'unknown_delivery');
  assert.equal(f.records('prompts').length, 1);
});

test('ACP without a Harness call sends ordered corrections once in the next prompt despite a lost POST reply', async t => {
  const f = await fixture(t, 'acp');
  await f.send('#steer-shell', 'shell-original');
  await f.tool('shell');
  const chat = async () => (await f.h.api('GET', '/api/state')).body.sessions.find(s => s.id === f.chat.id);
  const initial = await chat();
  assert.ok(initial.externalSessionId);
  const first = { text: 'Сначала вариант Б', clientMessageId: 'steer-first', deliveryMode: 'steer', manualSend: true };
  const second = { ...first, text: 'Уточнение к Б', clientMessageId: 'steer-second' };
  const response = await fetch(f.h.srv.url + f.route + '/messages', { method: 'POST',
    headers: { 'x-harness-token': f.h.srv.token, 'content-type': 'application/json' }, body: JSON.stringify(first) });
  assert.equal(response.status, 200);
  await response.body.cancel(); // The client has no receipt from this request.
  const post = input => f.h.api('POST', f.route + '/messages', input);
  const queued = await f.receipt(first.clientMessageId);
  assert.equal(queued.state, 'queued');
  const other = (await post(second)).body.receipt;
  assert.deepEqual((await post(first)).body.receipt, queued);
  assert.deepEqual((await chat()).queue.map(item => item.id), [queued.id, other.id]);
  f.gate('shell.finish');
  await waitFor(() => f.records('operations').includes('shell effect'));
  assert.equal(f.records('prompts').length, 1);
  f.gate('shell.end');
  await waitFor(async () => (await f.receipt(second.clientMessageId)).state === 'completed');
  const current = await chat();
  assert.equal(current.externalSessionId, initial.externalSessionId);
  assert.equal(current.turnCount, initial.turnCount + 1);
  assert.equal(current.queued, 0);
  assert.deepEqual(f.records('operations'), ['shell effect']);
  assert.deepEqual(f.records('prompts').slice(1), [first.text + '\n\n' + second.text]);
  const rows = await f.messages();
  for (const [input, original] of [[first, queued], [second, other]]) {
    assert.deepEqual((await post(input)).body.receipt, { ...original, state: 'completed' });
    assert.deepEqual(rows.filter(m => m.clientMessageId === input.clientMessageId)
      .map(m => [m.turn, m.deliveryVia, m.deliveryState]), [[current.turnCount, undefined, 'completed']]);
  }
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

test('the in-turn byte limit includes agent metadata and preserves the entire note for the next turn', async t => {
  const f = await fixture(t, 'acp');
  await f.send('#steer-flow', 'agent-budget');
  await f.tool('first');
  const send = await mailSender(f);
  const text = 'я'.repeat(3990);
  const { receipt } = await send(text, 'critical_error', 'long-note');
  for (const file of ['first.open', 'first.publish', 'second.open', 'second.publish']) f.gate(file);
  await waitFor(async () => (await f.receipt(receipt.clientMessageId))?.state === 'completed');
  assert.equal(f.records('prompts').length, 2);
  assert.ok(f.records('prompts')[1].includes(text));
  assert.ok(!JSON.stringify(f.records('mcp')).includes(text));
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

test('headless: reservation requires matching arguments and an unambiguous call', async t => {
  const f = await fixture(t, 'headless');
  await f.send('#steer-flow', 'matching-original');
  await f.tool('first');
  const correction = 'Уточнение для операции B';
  await f.send(correction, 'matching-correction');
  const { body } = await f.h.api('GET', '/api/state');
  const { mcpLease } = body.sessions.find(s => s.id === f.chat.id);
  const headers = { 'x-harness-session': f.chat.id, 'x-harness-token': deriveMcpToken(f.h.srv.token, f.chat.id, mcpLease.id) };
  const reserve = input => f.h.api('POST', '/api/agent/steer_response', { tool: 'whoami', input }, headers);
  await t.test('rejects different arguments even with one visible call', async () => {
    assert.deepEqual(await reserve({ session_id: f.chat.id }), { status: 200, body: { ok: true } });
    assert.equal((await f.receipt('matching-correction')).state, 'queued');
  });
  const output = path.join(f.h.dataDir, 'runs', f.chat.id, 'turn-1.out.ndjson');
  const event = data => fs.appendFileSync(output, JSON.stringify(data) + '\n');
  event({ type: 'tool_use', tool_name: 'mcp__harness__whoami', tool_id: 'parallel-identical', parameters: {} });
  await f.tool('parallel-identical');
  await t.test('rejects two identical calls', async () => {
    assert.deepEqual(await reserve({}), { status: 200, body: { ok: true } });
    assert.equal((await f.receipt('matching-correction')).state, 'queued');
  });
  event({ type: 'tool_result', tool_id: 'parallel-identical', status: 'success', output: '{}' });
  // An unrelated call with the same name stays open during reservation.
  event({ type: 'tool_use', tool_name: 'mcp__harness__whoami', tool_id: 'parallel-distinct', parameters: { session_id: f.chat.id } });
  await f.tool('parallel-distinct');
  const { body: reply } = await reserve({});
  assert.deepEqual(JSON.parse(reply.text.trim().split('\n').at(-1)).messages, [{ role: 'user', text: correction }]);
  assert.equal((await f.receipt('matching-correction')).state, 'dispatching');
});

for (const drop of [false, true]) test(`headless: the live call ${drop ? 'requires an echo' : 'can confirm its reserved reply'} after restart`, async t => {
  const f = await fixture(t, 'headless');
  await f.send('#steer-flow', 'restart-original');
  await f.tool('first');
  const correction = 'Уточнение для операции B';
  const queued = await f.send(correction, 'restart-correction');
  f.gate('first.open');
  await waitFor(() => f.records('mcp')[0]?.content.length === 2);
  assert.equal((await f.receipt('restart-correction')).state, 'dispatching');
  const findChat = state => state.sessions.find(s => s.id === f.chat.id);
  const pid = findChat((await f.h.api('GET', '/api/state')).body).pid;
  assert.ok(pid);
  const api = await f.restart();
  const state = async () => findChat(await api('GET', '/api/state'));
  assert.equal((await state()).pid, pid);
  if (drop) f.gate('first.drop');
  for (const gate of ['first.publish', 'second.open', 'second.publish']) f.gate(gate);
  await waitFor(async () => (await state()).status !== 'running');
  const { receipt } = await api('GET', f.route + '/delivery/restart-correction');
  const delivery = drop ? 'unknown_delivery' : 'completed';
  assert.deepEqual([receipt.id, receipt.state], [queued.id, delivery]);
  const transcript = await api('GET', f.route + '/messages');
  assert.deepEqual(transcript.filter(m => m.clientMessageId === 'restart-correction').map(m => [m.text, m.deliveryState]),
    [[correction, delivery]]);
  assert.equal((await state()).interrupted?.reason, drop ? 'unknown_result' : undefined);
  assert.equal(f.records('prompts').length, 1);
  assert.deepEqual(f.records('operations'), drop ? ['A', 'B', 'C'] : ['A', correction, 'B', 'C']);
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
