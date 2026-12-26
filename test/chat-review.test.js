import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startServer } from '../server/index.js';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

function assertChangeReview(session, turn, state, reviewerId) {
  const review = session.changeReview;
  assert.ok(Number.isSafeInteger(review?.at) && review.at > 0, JSON.stringify(review));
  assert.deepEqual(review, { turn, state, at: review.at, ...(reviewerId && { reviewerId }) });
}

test('обычный чат оценивает действительную правку до запуска независимого ревьюера', async t => {
  const cwd = makeRepo(tmpDir());
  const yaml = path.join(cwd, 'app.yml');
  fs.writeFileSync(yaml, 'cache:\n  ttl: 30\n');
  gitIn(cwd, 'add', 'app.yml');
  gitIn(cwd, 'commit', '-qm', 'config');
  const h = await startTestServer({ agents: { mock: { modelsDiscovery: null,
    settings: { agents: { allowedGrades: ['default', 'review', 'strong'], modelGrades: {
      default: 'DeepSeek-V4.1-Flash-1017', review: 'DeepSeek-V4.1-Flash-1017', strong: 'GLM-5.3-Flash',
    } } } } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const ws = (await h.api('POST', '/api/workspaces', { path: cwd })).body;
  const author = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', workspaceId: ws.id, model: 'DeepSeek-V4.1-Flash-1017' })).body;
  assert.ok(author.id, JSON.stringify(author));
  const headers = { 'x-harness-session': author.id };
  const args = { review_changes: true, spec: 'Проверь сохранение срока хранения. #done Проверено' };
  const inspect = async () => (await h.api('GET', '/api/state')).body.sessions;
  const current = async () => (await inspect()).find(s => s.id === author.id);
  const env = { ...process.env, HARNESS_TOKEN: h.srv.token, HARNESS_URL: h.srv.url, HARNESS_SESSION_ID: author.id, HARNESS_RETRY_MS: '2000' };
  delete env.HARNESS_SERVER_JSON;
  delete env.HARNESS_CREDENTIAL_EXCHANGE;
  const run = async () => JSON.parse((await promisify(execFile)(process.execPath,
    ['mcp/harness-mcp.js', 'call', 'worker_run', JSON.stringify(args)], { env, windowsHide: true, timeout: 30000 })).stdout);
  const tools = (await h.api('GET', '/api/agent/tools', undefined, headers)).body;
  assert.equal(tools.find(tool => tool.name === 'worker_run').inputSchema.properties.review_changes.type, 'boolean');
  fs.writeFileSync(yaml, 'cache:\n  ttl: 45\n');
  assert.equal((await h.api('POST', `/api/sessions/${author.id}/messages`, {
    text: '#say Запускаю worker_run(review_changes:true).\n#slow',
  })).status, 200);
  const { turnCount: turn, mcpLease } = await waitFor(async () => {
    const s = await current();
    const messages = (await h.api('GET', `/api/sessions/${author.id}/messages`)).body;
    return s.mcpLease && messages.some(m => m.kind === 'assistant' && m.text.includes('Запускаю worker_run')) && s;
  });
  const scoped = { ...headers, 'x-harness-token': deriveMcpToken(h.srv.token, author.id, mcpLease.id) };
  assert.equal((await h.api('POST', '/api/agent/check_in', {}, scoped)).status, 200);
  assert.match(gitIn(cwd, 'diff'), /\+  ttl: 45/);
  assert.equal((await current()).changeReview, undefined);
  assert.equal((await inspect()).length, 1);
  const scopedTools = (await h.api('GET', '/api/agent/tools', undefined, scoped)).body;
  assert.equal(scopedTools.find(tool => tool.name === 'worker_run').inputSchema.properties.title.type, 'string');
  const assessed = await h.api('POST', '/api/agent/worker_run', { ...args, title: 'Проверка' }, scoped);
  assert.equal(assessed.status, 200, JSON.stringify(assessed.body));
  assert.equal(assessed.body.status, 'not_needed');
  assertChangeReview(await current(), turn, 'not_needed');
  await waitFor(async () => (await current()).status === 'idle');

  fs.writeFileSync(yaml, 'cache:\n  ttl: 30\n');
  assert.equal((await run()).status, 'not_needed');
  assertChangeReview(await current(), turn, 'not_needed');
  fs.writeFileSync(yaml, 'cache:\n  ttl: 45\n');
  assert.equal((await run()).status, 'not_needed');
  assert.equal((await inspect()).length, 1);
  const unsafe = await h.api('POST', '/api/agent/worker_run', { ...args, approvalMode: 'yolo' }, headers);
  assert.equal(unsafe.status, 400);
  assert.match(unsafe.body.error, /строковый title/);
  assertChangeReview(await current(), turn, 'failed');
  fs.writeFileSync(path.join(cwd, 'server.js'), 'export const ttl = 45;\n');
  const slow = { ...args, spec: args.spec + '\n#slow' };
  const start = (title) => h.api('POST', '/api/agent/worker_run', { ...slow, title }, headers);
  const [first, duplicate] = await Promise.all([start('Произвольный заголовок #fail'), start('Другой заголовок')]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(duplicate.status, 200, JSON.stringify(duplicate.body));
  assert.ok(first.body.sessionId);
  assert.equal(duplicate.body.sessionId, first.body.sessionId);
  assertChangeReview(await current(), turn, 'running', first.body.sessionId);
  assert.equal((await inspect()).length, 2);
  const wait = (id) => h.api('GET', `/api/agent/worker_wait?sessionId=${id}&timeoutMs=15000`, undefined, headers);
  const result = (await wait(first.body.sessionId)).body;
  assert.equal(result.status, 'done', JSON.stringify(result));
  assertChangeReview(await current(), turn, 'reported', first.body.sessionId);
  const reviewer = (await inspect()).find(s => s.id === result.sessionId);
  assert.equal(reviewer.parentId, author.id);
  assert.equal(reviewer.model, 'GLM-5.3-Flash');
  assert.equal(reviewer.readOnly, true);
  assert.equal(reviewer.approvalMode, 'default');
  assert.equal(reviewer.approvalPolicy.scope, 'restricted');
  assert.equal((await h.api('POST', '/api/agent/worktree_claim', {}, { 'x-harness-session': reviewer.id })).status, 403);
  assert.equal(reviewer.title, 'Независимое ревью');
  assert.equal(reviewer.cwd, cwd);
  assert.equal(fs.readFileSync(yaml, 'utf8'), 'cache:\n  ttl: 45\n');
});

async function backgroundReview(t, spec) {
  const cwd = makeRepo(tmpDir());
  const h = await startTestServer();
  t.after(async () => { await h.close(); rmrf(cwd); });
  const ws = (await h.api('POST', '/api/workspaces', { path: cwd })).body;
  const owner = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', workspaceId: ws.id })).body;
  fs.writeFileSync(path.join(cwd, 'server.js'), 'export const limit = 45;\n');
  const call = (tool, args, caller = owner.id) =>
    h.api('POST', '/api/agent/' + tool, args, { 'x-harness-session': caller });
  const state = async () => (await h.api('GET', '/api/state')).body.sessions;
  const messages = async id => (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
  const reviewer = await call('worker_run', { review_changes: true, spec });
  assert.equal(reviewer.status, 200, JSON.stringify(reviewer.body));
  const id = reviewer.body.sessionId;
  assert.ok(id);
  const lookup = async () => (await state()).find(s => s.id === id);
  await waitFor(async () => { const s = await lookup(); return s.status === 'running' && s.turnCount > 0; });
  const release = await h.api('GET', '/api/agent/worker_wait?sessionId=' + id + '&timeoutMs=0&release=1', undefined,
    { 'x-harness-session': owner.id });
  assert.equal(release.body.status, 'background', JSON.stringify(release.body));
  return { h, id, owner, call, messages, state, lookup, release: release.body };
}

for (const change of ['untracked', 'tracked', 'HEAD']) test('устаревшее ревью сохраняет текст без подтверждения: ' + change, async t => {
  const { owner, id, state, lookup, messages } = await backgroundReview(t, 'Проверь предел\n#hang 2000\n#done Проверил предел 45');
  if (change === 'HEAD') gitIn(owner.cwd, 'commit', '--allow-empty', '-qm', 'next');
  else fs.appendFileSync(path.join(owner.cwd, change === 'tracked' ? 'README.md' : 'server.js'), 'changed\n');
  const report = await waitFor(async () => (await lookup()).report);
  assert.equal(report.status, 'failed');
  assert.match(report.summary, /устарел/);
  assert.match(report.summary, /Проверил предел 45/);
  const parent = (await state()).find(s => s.id === owner.id);
  assertChangeReview(parent, 0, 'failed', id);
  await waitFor(async () => (await messages(owner.id)).some(m => m.from === id && m.text.includes(report.summary)));
});

test('индексация во время ревью отклоняет done и сообщает один итог обеим сторонам', async t => {
  const { h, id, owner, call, messages, lookup } = await backgroundReview(t, 'Проверь изменения\n#hang 15000');
  gitIn(owner.cwd, 'add', '--', 'server.js');
  const finish = () => call('worker_done', { status: 'done', summary: 'Проверил исходное состояние' }, id);
  const first = await finish();
  assert.equal(first.status, 200);
  assert.equal(first.body.accepted, false, JSON.stringify(first.body));
  assert.equal(first.body.status, 'failed');
  assert.match(first.body.reason, /индекс/);
  const repeat = await finish();
  assert.equal(repeat.body.duplicate, true);
  assert.equal(repeat.body.accepted, false);
  assert.equal(repeat.body.reason, first.body.reason);
  const report = (await lookup()).report;
  assert.equal(report.status, 'failed');
  assert.match(report.summary, /Проверил исходное состояние/);
  const waited = await h.api('GET', '/api/agent/worker_wait?sessionId=' + id + '&timeoutMs=0', undefined,
    { 'x-harness-session': owner.id });
  assert.equal(waited.body.status, 'failed');
  assert.equal(waited.body.accepted, false);
  assert.equal(waited.body.reason, first.body.reason);
  assert.equal(waited.body.summary, report.summary);
  assert.equal((await messages(id)).filter(m => m.kind === 'system' && m.text.includes(first.body.reason)).length, 1);
  const deliveries = async () => (await messages(owner.id)).filter(m => m.from === id && m.text.includes(report.summary));
  await waitFor(async () => (await deliveries()).length);
  assert.equal((await deliveries()).length, 1);
  assert.equal((await deliveries())[0].agentMessage.status, 'failed');
});

test('фоновое ревью получает уточнение и вердикт без остановки или повторного запуска', async t => {
  const { id, owner, call, release, state, lookup, messages } = await backgroundReview(t, 'Проверь предел\n#hang 2400');
  const queued = await call('send_message', { to: id, body: 'Сверь границу. #done Проверил предел 45', client_op_id: 'review-boundary' });
  assert.equal(queued.body.receipt?.state, 'queued', JSON.stringify(queued.body));
  const stopped = await call('worker_stop', { session_id: id });
  assert.equal(stopped.body.stopped, false, JSON.stringify(stopped.body));
  assert.equal(stopped.body.status, 'review_pending');
  assert.equal(stopped.body.queued, 1);
  assert.ok(release.summary.includes(id));
  const checked = await call('worker_inspect', {});
  assert.equal(checked.body.id, id, JSON.stringify(checked.body));
  assert.equal(checked.body.report, null);
  await waitFor(async () => (await lookup()).report?.status === 'done', { timeout: 15000 });
  const parent = (await state()).find(s => s.id === owner.id);
  assert.equal(parent.changeReview.state, 'reported');
  assert.equal((await state()).filter(s => s.parentId === owner.id).length, 1);
  assert.equal((await messages(id)).filter(m => m.kind === 'user' && m.text.includes('Сверь границу')).length, 1);
  assert.equal((await lookup()).queued, 0);
  await waitFor(async () => (await messages(owner.id)).some(m => m.from === id && m.text.includes('Проверил предел 45')));
});

test('фоновый ревьюер без отчёта получает один запрос вердикта в своём чате', async t => {
  const { id, owner, state, lookup, messages } = await backgroundReview(t, 'Проверь предел\n#hang 500');
  const finished = await waitFor(async () => {
    const s = await lookup();
    return s.report && !s.pid && !s.turnClosing && s;
  }, { timeout: 15000 });
  assert.equal(finished.report.status, 'no_report');
  assert.equal(finished.turnCount, 2);
  const inputs = (await messages(id)).filter(m => m.kind === 'user');
  assert.equal(inputs.length, 2);
  assert.match(inputs[1].text, /worker_done/);
  assert.doesNotMatch(inputs[1].text, /#hang/);
  assert.equal((await state()).find(s => s.id === owner.id).changeReview.state, 'failed');
});

test('фоновому ревьюеру с незакрытым вызовом не отправляется запрос вердикта', async t => {
  const { id, lookup, messages } = await backgroundReview(t, 'Проверь предел\n#notoolresult\n#hang 500');
  const finished = await waitFor(async () => {
    const s = await lookup();
    return s.finishedAt && !s.pid && !s.turnClosing && s;
  });
  const history = await messages(id);
  assert.ok(history.some(m => m.tool?.id === 'lost_1' && m.tool.status !== 'ok'));
  assert.equal(finished.turnCount, 1);
  assert.equal(finished.queued, 0);
  assert.equal(history.filter(m => m.kind === 'user').length, 1);
});

test('явная остановка ревью по текущему ходу не подписывается от лица пользователя', async t => {
  const { id, owner, call, lookup, messages, state } = await backgroundReview(t, '#slow');
  const turn = (await lookup()).turnCount;
  assert.equal((await call('worker_stop', { session_id: id, expected_turn: turn + 1 })).status, 409);
  const stop = await call('worker_stop', { session_id: id, expected_turn: turn });
  assert.equal(stop.body.stopped, true, JSON.stringify(stop.body));
  await waitFor(async () => (await lookup()).status === 'stopped' && !(await lookup()).stopping);
  const notes = (await messages(id)).filter(m => m.kind === 'system').map(m => m.text);
  assert.ok(notes.includes('Остановлено ведущим агентом'), JSON.stringify(notes));
  assert.ok(!notes.includes('Остановлено пользователем'));
  assert.equal((await state()).find(s => s.id === owner.id).changeReview.state, 'failed');
  await waitFor(async () => (await messages(owner.id)).some(m =>
    m.agentMessage?.subtype === 'worker_stopped' && m.text.includes('вердикт не получен')));
});

test('поздний отчёт старого ревью не меняет исход новой попытки в том же чате', async t => {
  const root = tmpDir();
  const cwd = makeRepo(path.join(root, 'repo'));
  const h = await startTestServer();
  t.after(async () => { await h.close(); rmrf(root); });
  const ws = (await h.api('POST', '/api/workspaces', { path: cwd })).body;
  const create = async input => (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', ...input })).body;
  const author = await create({ workspaceId: ws.id });
  const otherTree = (await h.api('POST', `/api/workspaces/${ws.id}/worktrees`, { name: 'review-other-tree' })).body;
  assert.ok(otherTree.path);
  const other = await create({ cwd: otherTree.path });
  assert.ok(other.id);
  const sessions = async () => (await h.api('GET', '/api/state')).body.sessions;
  const current = async id => (await sessions()).find(s => s.id === id);
  const headers = { 'x-harness-session': author.id };
  const start = (spec, extra = {}, actor = headers) =>
    h.api('POST', '/api/agent/worker_run', { review_changes: true, spec, ...extra }, actor);
  const wait = async id => (await h.api('GET', `/api/agent/worker_wait?sessionId=${id}&timeoutMs=15000`, undefined, headers)).body;

  fs.writeFileSync(path.join(cwd, 'server.js'), 'export const value = 45;\n');
  const denied = await start('Попытка сменить дерево', { worktree: 'new', title: 'Проверка' });
  assert.equal(denied.status, 400);
  assertChangeReview(await current(author.id), 0, 'failed');
  assert.equal((await sessions()).length, 2);
  const old = await start('Проверь изменения. #slow\n#done Первый отчёт');
  assert.equal(old.status, 200, JSON.stringify(old.body));
  assertChangeReview(await current(author.id), 0, 'running', old.body.sessionId);
  const blockedReuse = await start('Проверь изменения. #slow\n#done Первый отчёт', { description: 'Лишнее поле', title: 'Проверка' });
  assert.equal(blockedReuse.status, 400);
  assertChangeReview(await current(author.id), 0, 'failed');
  assert.equal((await current(other.id)).changeReview, undefined);
  assert.equal((await start('Проверь второе дерево', {}, { 'x-harness-session': other.id })).body.status, 'not_needed');
  assertChangeReview(await current(other.id), 0, 'not_needed');

  const next = await start('Ревьюер завершит ход без отчёта');
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.notEqual(next.body.sessionId, old.body.sessionId);
  assert.equal((await wait(next.body.sessionId)).status, 'no_report');
  assertChangeReview(await current(author.id), 0, 'failed', next.body.sessionId);
  const latest = (await current(author.id)).changeReview;
  assert.equal((await wait(old.body.sessionId)).status, 'done');
  assert.deepEqual((await current(author.id)).changeReview, latest);
  assertChangeReview(await current(other.id), 0, 'not_needed');

  const stopped = await start('Остановленный ревьюер #slow');
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  assert.equal((await h.api('POST', `/api/sessions/${stopped.body.sessionId}/stop`)).status, 200);
  assert.equal((await wait(stopped.body.sessionId)).status, 'stopped');
  assertChangeReview(await current(author.id), 0, 'failed', stopped.body.sessionId);

  const failedTurn = (await current(author.id)).turnCount;
  const rejected = await start('Ревьюер зафиксирует сбой. #fail');
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal((await wait(rejected.body.sessionId)).status, 'failed');
  assertChangeReview(await current(author.id), failedTurn, 'failed', rejected.body.sessionId);
});

test('перезапуск завершает прерванную оценку и запуск без живого ревьюера', async t => {
  const cwd = makeRepo(tmpDir());
  const h = await startTestServer();
  t.after(async () => { await h.close(); rmrf(cwd); });
  const ws = (await h.api('POST', '/api/workspaces', { path: cwd })).body;
  const create = async () => (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', workspaceId: ws.id })).body;
  const assessing = await create();
  const running = await create();
  await h.srv.close();
  const dbFile = path.join(h.dataDir, 'db.json');
  const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  const at = Date.now();
  const reviewerId = 's_missing';
  db.sessions.find(s => s.id === assessing.id).changeReview = { turn: 0, state: 'assessing', at };
  db.sessions.find(s => s.id === running.id).changeReview = { turn: 0, state: 'running', at, reviewerId };
  fs.writeFileSync(dbFile, JSON.stringify(db));

  const restarted = await startServer({
    dataDir: h.dataDir, configFile: h.configFile, port: 0,
    configOverrides: { defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false },
      integrations: { tasks: { enabled: false } }, agents: { mock: { modelsDiscovery: null } } },
  });
  try {
    const response = await fetch(restarted.url + '/api/state', { headers: { 'x-harness-token': restarted.token } });
    assert.equal(response.status, 200);
    const { sessions } = await response.json();
    assertChangeReview(sessions.find(s => s.id === assessing.id), 0, 'failed');
    assertChangeReview(sessions.find(s => s.id === running.id), 0, 'failed', reviewerId);
  } finally { await restarted.close(); }
});

test('после сверки ведущий получает сохранённый вердикт ровно один раз', async t => {
  const { createSessions } = await import('../server/sessions.js');
  const { createOrchestration } = await import('../server/orchestration.js');
  const { createStore } = await import('../server/store.js');
  const root = tmpDir();
  const config = { root, agents: { mock: { launcher: 'mock' } }, git: {}, orchestration: {} };
  const bus = { send() {} };
  let store, sessions, api;
  const open = () => {
    store = createStore(path.join(root, 'data'));
    store.db.runtimePaused = true;
    sessions = createSessions({ store, config, bus });
    api = createOrchestration({ config, store, sessions, bus, tasks: { find() {} } });
  };
  const close = async () => { api.closeWaits(); await sessions.close(); store.close(); };
  open();
  t.after(async () => { await close(); rmrf(root); });
  const report = (id, status) => api.call('worker_done', { status, summary: 'Проверено' }, id, true);
  const base = { cwd: root, kind: 'chat', agent: 'mock', workspaceId: 'ws', status: 'idle', turnCount: 1 };
  for (const id of ['current', 'failed', 'stopped', 'replaced', 'moved']) {
    const reviewer = { ...base, id: 'review-' + id, role: 'worker', parentId: id, queue: [],
      independentReview: true, ephemeral: true, readOnly: true, askedParent: true };
    const owner = { ...base, id, role: 'solo', queue: [], startBlocked: 'reconciliation',
      changeReview: { reviewerId: reviewer.id, turn: 1, state: 'running' } };
    store.db.sessions.push(owner, reviewer);
    const status = id === 'failed' ? 'failed' : 'done';
    await report(reviewer.id, status);
    assert.equal(owner.queue.length, 0);
    assert.equal(reviewer.askedParent, true);
    if (id === 'stopped') owner.status = 'stopped';
    if (id === 'replaced') owner.changeReview = { reviewerId: 'another', turn: 2, state: 'running' };
    if (id === 'moved') owner.workspaceId = 'new';
    assert.throws(() => sessions.confirmReconciliation(id, 'stale'), { status: 409 });
    const revision = sessions.view(owner).reconciliationRevision;
    if (id === 'current') {
      const fault = t.mock.method(store, 'commitDb', () => { throw new Error('test'); });
      assert.throws(() => sessions.confirmReconciliation(id, revision, true), { status: 503 });
      fault.mock.restore();
      assert.equal(owner.queue.length, 0);
      assert.equal(reviewer.askedParent, true);
    }
    sessions.confirmReconciliation(id, revision, id === 'current' || id === 'stopped');
    const expected = id === 'current' || id === 'failed';
    assert.deepEqual(owner.queue.map(item => item.from), expected ? [reviewer.id] : []);
    if (expected) {
      assert.equal(owner.queue[0].clientMessageId, reviewer.report.handoff.id);
      assert.equal(owner.queue[0].agentMessage.status, status);
      assert.equal(reviewer.askedParent, false);
      await report(reviewer.id, status);
      assert.equal(owner.queue.length, 1);
      reviewer.askedParent = true; // Crash after committing the receipt but before clearing the flag.
    }
  }
  store.commitDb();
  await close();
  open();
  api.resumeWaits();
  for (const id of ['current', 'failed']) {
    assert.equal(sessions.get(id).queue.length, 1);
    assert.equal(sessions.get('review-' + id).askedParent, false);
  }
  for (const id of ['stopped', 'replaced', 'moved']) assert.equal(sessions.get(id).queue.length, 0);
  const parallel = { ...base, id: 'parallel', parentId: 'current', role: 'worker', queue: [],
    independentReview: true, ephemeral: true, readOnly: true, askedParent: true };
  store.db.sessions.push(parallel);
  await report(parallel.id, 'done');
  assert.deepEqual(sessions.get('current').queue.map(m => m.from), ['review-current', 'parallel']);

  // The reviewer can finish while the owner is still recovering, before a reconciliation prompt exists.
  const afterRecovery = ['new-reviewer', 'new-turn', 'same'];
  for (const id of afterRecovery) {
    const reviewer = { ...base, id: 'acp-' + id, role: 'worker', parentId: id, queue: [],
      independentReview: true, ephemeral: true, readOnly: true, askedParent: true };
    const owner = { ...base, id, role: 'solo', queue: [], acpRecovery: { state: 'required' },
      changeReview: { reviewerId: reviewer.id, turn: 1, state: 'running' } };
    store.db.sessions.push(owner, reviewer);
    await report(reviewer.id, 'done');
    assert.equal(owner.queue.length, 0);
    owner.acpRecovery = null;
    if (id === 'new-reviewer') owner.changeReview = { reviewerId: 'another', turn: 1, state: 'running' };
    if (id === 'new-turn') {
      owner.turnCount = 2;
      owner.changeReview = { reviewerId: reviewer.id, turn: 2, state: 'running' };
    }
  }
  store.commitDb();
  await close();
  open();
  api.resumeWaits();
  for (const id of afterRecovery) {
    const reviewer = sessions.get('acp-' + id);
    await report(reviewer.id, 'done');
    assert.deepEqual(sessions.get(id).queue.map(m => m.from), id === 'same' ? [reviewer.id] : []);
    assert.equal(reviewer.report.handoff.reviewTurn, 1);
  }
});
