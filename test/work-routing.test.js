import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { addWorktree, worktrees } from '../server/git.js';
import { makeRepo, gitIn, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function setup(t) {
  const temp = tmpDir();
  const projects = path.join(temp, 'projects');
  fs.mkdirSync(projects);
  const a = makeRepo(path.join(projects, 'alpha'));
  const b = makeRepo(path.join(projects, 'beta'));
  const h = await startTestServer({
    workspaces: { root: projects, repos: [a, b] },
    orchestration: { review: { promptTemplate: '#reviewer round={round} approve-at=1' } },
  });
  t.after(async () => { await h.close(); rmrf(temp); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const { workspaces } = await state();
  const [alpha, beta] = ['alpha', 'beta'].map((name) => workspaces.find((ws) => ws.name === name));
  const root = workspaces.find((ws) => ws.kind === 'root');
  const tool = (sid, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': sid });
  const submit = (sid, nodes) => tool(sid, 'submit_plan', { nodes });
  const node = (id, repo, dependencies = []) => ({ id, access: 'write', workspaceId: repo.id, goal: 'Обнови контракт #done updated', acceptance: ['tested'], dependencies });
  const checks = await h.api('PUT', '/api/settings', { checks: { byWorkspace: { [alpha.id]: 'node -e "0"', [beta.id]: 'node -e "0"' } } });
  assert.equal(checks.status, 200);
  return { h, state, root, alpha, beta, tool, submit, node };
}

test('обычный вход допускает один план с двумя repo, дубль не открывает новые чаты, продолжение сохраняет результаты', async (t) => {
  const { h, state, root, alpha, beta, tool, submit, node } = await setup(t);
  const request = { cwd: root.path, kind: 'chat', prompt: 'Обнови общий контракт и проверь оба сервиса', workspaceIds: [alpha.id, beta.id] };
  const attempts = await Promise.all([h.api('POST', '/api/sessions', request), h.api('POST', '/api/sessions', request)]);
  assert.deepEqual(attempts.map(({ status }) => status), [200, 200]);
  const { id, workRoute } = attempts[0].body;
  assert.equal(attempts[1].body.id, id);
  assert.equal(workRoute.strategy, 'delegate');
  assert.equal((await tool(id, 'worker_start', { spec: '#done duplicate' })).status, 403);
  const plan = await submit(id, [node('a', alpha), node('b', beta)]);
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const checkpoint = async () => (await h.api('GET', '/api/work-runs/' + workRoute.id)).body;
  const accepted = await waitFor(async () => {
    const current = await checkpoint();
    return current.plan?.settledAt && current;
  }, { timeout: 24000, what: 'оба результата приняты' });
  assert.deepEqual(accepted.plan.nodes.map((n) => n.accepted), [['tested'], ['tested']]);
  assert.ok(accepted.plan.nodes.every((n) => n.checkpoints[0]?.head));
  const before = (await state()).sessions.filter((s) => s.parentId === id && s.plan).map((s) => s.id);
  const continued = await h.api('POST', '/api/handoff', { input: `Продолжи ${workRoute.id}` });
  assert.equal(continued.body.session.id, id);
  assert.equal(continued.body.routing.strategy, 'reuse');
  assert.equal(continued.body.routing.revision, 2);
  assert.deepEqual((await checkpoint()).plan.nodes, accepted.plan.nodes);
  assert.deepEqual((await state()).sessions.filter((s) => s.parentId === id && s.plan).map((s) => s.id), before);
  const staleTree = accepted.plan.nodes[0].checkpoints[0].cwd;
  fs.writeFileSync(path.join(staleTree, 'after-check.txt'), 'new changes');
  const stale = await h.api('POST', '/api/handoff', { input: 'Продолжи после правок в дереве', workRunId: workRoute.id });
  assert.equal(stale.body.session.id, id);
  assert.deepEqual((await checkpoint()).reconciliation.invalidated, ['a']);
});

test('простой вопрос в общей папке открывает один чат без допуска плана', async (t) => {
  const { h, state, root, alpha, submit, node } = await setup(t);
  const response = await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path, prompt: 'Что такое worktree?' });
  assert.equal(response.status, 200);
  assert.equal(response.body.workRoute.strategy, 'direct');
  await waitFor(() => fs.existsSync(response.body.settingsPath), { what: 'настройки координатора' });
  const settings = JSON.parse(fs.readFileSync(response.body.settingsPath, 'utf8'));
  assert.ok(settings.tools.exclude.includes('run_shell_command'));
  assert.ok(settings.tools.exclude.includes('agent'));
  assert.deepEqual(Object.keys(settings.mcpServers), ['harness']);
  assert.equal((await submit(response.body.id, [node('x', alpha)])).status, 409);
  assert.equal((await state()).sessions.filter((s) => s.parentId === response.body.id).length, 0);
});

test('похожее имя, неизвестный ID и неоднозначный repo не запускают исполнителя', async (t) => {
  const { h, alpha, submit, node } = await setup(t);
  const goals = await Promise.all(['Обнови обработку запросов', 'Проверь обработку запросов'].map((input) =>
    h.api('POST', '/api/handoff', { input, workspaceIds: [alpha.id] })));
  assert.ok(goals.every((goal) => goal.status === 200));
  const ambiguous = await h.api('POST', '/api/handoff', { input: 'Продолжи обработку запросов', workspaceIds: [alpha.id] });
  const unknown = await h.api('POST', '/api/handoff', { input: 'Продолжи EXAMPLE-111' });
  for (const response of [ambiguous, unknown]) {
    assert.equal(response.status, 200);
    assert.equal(response.body.routing.state, 'selection_required');
    assert.equal(response.body.session.turnCount ?? 0, 0);
    assert.equal((await submit(response.body.session.id, [node('x', alpha)])).status, 409);
  }
  const candidates = (await h.api('GET', '/api/work-runs/' + ambiguous.body.routing.id)).body.candidates;
  assert.equal(candidates.length, 2);
  const picked = await h.api('POST', '/api/sessions/' + ambiguous.body.session.id + '/messages', {
    text: 'Продолжи: первый вариант', workRunId: goals[0].body.routing.id,
  });
  assert.equal(picked.body.sessionId, goals[0].body.session.id);
});

test('рабочее дерево с dirty изменениями не становится базой writer', async (t) => {
  const { h, alpha, submit, node } = await setup(t);
  const filename = path.join(alpha.path, 'dirty.txt');
  fs.writeFileSync(filename, 'Незакоммичённый результат\n');
  const run = await h.api('POST', '/api/handoff', { input: 'Исправь контракт', workspaceIds: [alpha.id] });
  const rejected = await submit(run.body.session.id, [node('x', alpha)]);
  assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
  assert.equal(fs.readFileSync(filename, 'utf8'), 'Незакоммичённый результат\n');
  assert.match(gitIn(alpha.path, 'status', '--porcelain'), /dirty/);
});

test('продолжение /full-task с ранее назначенным worker оставляет один workflow', async (t) => {
  const { h, root, alpha, state, tool, submit, node } = await setup(t);
  const coordinator = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path, prompt: '/full-task Согласуй исправление' })).body;
  await waitFor(async () => (await state()).sessions.find((s) => s.id === coordinator.id)?.turnCount, { what: 'legacy turn' });
  const writer = await tool(coordinator.id, 'worker_start', { workspace: alpha.name, spec: '#done legacy worker' });
  assert.equal(writer.status, 200, JSON.stringify(writer.body));
  const continued = await h.api('POST', '/api/handoff', { input: 'Продолжи ранее розданные задания', sessionId: coordinator.id });
  assert.equal(continued.body.session.id, coordinator.id);
  assert.equal(continued.body.routing.strategy, 'reuse');
  assert.equal((await submit(coordinator.id, [node('repeat', alpha)])).status, 409);
  const workers = (await state()).sessions.filter((s) => s.parentId === coordinator.id);
  assert.deepEqual(workers.map((s) => s.id), [writer.body.id]);
});

test('параллельные результаты одного repo сохраняются отдельно и блокируют неподтверждённое объединение', async (t) => {
  const { h, alpha, submit, node } = await setup(t);
  const base = gitIn(alpha.path, 'rev-parse', 'HEAD').trim();
  const run = await h.api('POST', '/api/handoff', { input: 'Обнови две независимые части контракта', workspaceIds: [alpha.id] });
  const res = await submit(run.body.session.id, [node('one', alpha), node('two', alpha), node('combine', alpha, ['one', 'two'])]);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const result = await waitFor(async () => {
    const route = (await h.api('GET', '/api/work-runs/' + run.body.routing.id)).body;
    return route.plan?.settledAt && route.plan;
  }, { timeout: 24000, what: 'завершение проверки на двух деревьях' });
  const [one, two, combine] = result.nodes;
  assert.deepEqual(result.nodes.map((n) => n.state), ['accepted', 'accepted', 'blocked']);
  assert.match(combine.reason, /one.*two.*сохранены/);
  const paths = [one, two].map((n) => n.checkpoints[0].cwd);
  assert.notEqual(paths[0], paths[1]);
  assert.ok(paths.every((cwd) => fs.existsSync(cwd) && gitIn(cwd, 'rev-parse', 'HEAD').trim() === base));
  assert.equal(gitIn(alpha.path, 'rev-parse', 'HEAD').trim(), base);
});

test('точное Git-дерево выбирает нужного worker при одинаковых именах веток', async (t) => {
  const { h, alpha, beta, state } = await setup(t);
  const a = path.join(path.dirname(alpha.path), 'alpha-checkout');
  const b = path.join(path.dirname(beta.path), 'beta-checkout');
  gitIn(alpha.path, 'worktree', 'add', '-b', 'feature/same', a);
  gitIn(beta.path, 'worktree', 'add', '-b', 'feature/same', b);
  const sA = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: a, title: 'Одинаковое название' })).body;
  const sB = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: b, title: 'Одинаковое название' })).body;
  const file = path.join(a, 'pending.txt');
  fs.writeFileSync(file, 'user work');
  const reused = await h.api('POST', '/api/handoff', { input: 'Продолжи изменения', worktree: a });
  assert.equal(reused.status, 200);
  assert.equal(reused.body.session.id, sA.id);
  assert.equal(reused.body.routing.strategy, 'reuse');
  assert.equal(fs.readFileSync(file, 'utf8'), 'user work');
  const current = await state();
  assert.equal(current.sessions.length, 2);
  assert.equal(current.sessions.find((session) => session.id === sB.id).turnCount ?? 0, 0);
});

test('зависимый routed writer получает отдельное дерево на чистом принятом HEAD', async (t) => {
  const { h, alpha, submit, node } = await setup(t);
  const run = await h.api('POST', '/api/handoff', { input: 'Обнови контракт и проверь потребителя', workspaceIds: [alpha.id] });
  const result = await submit(run.body.session.id, [node('first', alpha), node('dependent', alpha, ['first'])]);
  assert.equal(result.status, 200);
  const settled = await waitFor(async () => {
    const route = (await h.api('GET', '/api/work-runs/' + run.body.routing.id)).body;
    return route.plan?.settledAt && route.plan;
  }, { timeout: 24000, what: 'зависимый узел в отдельном дереве' });
  assert.deepEqual(settled.nodes.map((n) => n.state), ['accepted', 'accepted']);
  const [first, dependent] = settled.nodes.map((n) => n.checkpoints[0]);
  assert.equal(dependent.head, first.head);
  assert.notEqual(dependent.cwd, first.cwd);
});

test('routed messages keep receipts when the first reply is lost and the chat has already started', async (t) => {
  const { h, root } = await setup(t);
  const source = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path })).body;
  const url = '/api/sessions/' + source.id + '/messages';
  const msg = { text: 'Что такое worktree?', clientMessageId: 'route-first-message' };
  const sent = await h.api('POST', url, msg);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.sessionId, source.id);
  assert.equal(sent.body.receipt.clientMessageId, msg.clientMessageId);
  const transcript = async () => (await h.api('GET', url)).body;
  await waitFor(async () => (await transcript()).some((m) => m.kind === 'assistant'));
  const replay = await h.api('POST', url, msg);
  assert.equal(replay.body.receipt.id, sent.body.receipt.id);
  assert.equal(replay.body.routing.id, sent.body.routing.id);
  assert.equal((await h.api('POST', url, { ...msg, text: 'another message' })).status, 409);
  assert.equal((await transcript()).filter((m) => m.clientMessageId === msg.clientMessageId).length, 1);
});

test('rerouting carries receipt and delivery mode to the verified owner', async (t) => {
  const { h, root, alpha, submit, node } = await setup(t);
  const created = (await h.api('POST', '/api/handoff', { input: 'Проверь контракт', workspaceIds: [alpha.id], approvalMode: 'plan' })).body;
  assert.equal(created.session.approvalMode, 'plan');
  assert.equal((await submit(created.session.id, [node('no-write', alpha)])).status, 409);
  const defaultRun = (await h.api('POST', '/api/handoff', { input: 'Проверь другой контракт', workspaceIds: [alpha.id], approvalMode: 'default' })).body;
  const cannotWiden = await h.api('POST', '/api/handoff', { input: 'Продолжи в режиме plan', workRunId: defaultRun.routing.id, approvalMode: 'plan' });
  assert.equal(cannotWiden.status, 409);
  const source = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path })).body;
  const url = '/api/sessions/' + source.id + '/messages';
  const msg = { text: 'Продолжи проверку', workRunId: created.routing.id, clientMessageId: 'route-transfer-message', deliveryMode: 'steer' };
  const sent = await h.api('POST', url, msg);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.sessionId, created.session.id);
  assert.equal(sent.body.receipt.clientMessageId, msg.clientMessageId);
  const replay = await h.api('POST', url, msg);
  assert.equal(replay.body.receipt.id, sent.body.receipt.id);
  assert.equal((await h.api('POST', url, { ...msg, deliveryMode: 'queue' })).status, 409);
  assert.equal((await h.api('POST', '/api/sessions/' + source.id + '/messages', { ...msg, clientMessageId: 'short' })).status, 400);
});

test('routed ACP reconciliation after 400 uses only its own live lease and reads requirements', async (t) => {
  const temp = tmpDir();
  const projects = path.join(temp, 'projects');
  fs.mkdirSync(projects);
  const repo = makeRepo(path.join(projects, 'alpha'));
  const options = path.resolve('scripts/mock-acp-agent.js');
  const h = await startTestServer({
    workspaces: { root: projects, repos: [repo] },
    recovery: { autoResume: false },
    agents: { routeacp: { launcher: 'mock', transport: 'acp', acpClientFs: true,
      command: [process.execPath, options], approvalMode: 'default', approvalModes: ['default'], modelsDiscovery: null } },
  });
  t.after(async () => { await h.close(); rmrf(temp); });
  const result = await h.api('POST', '/api/sessions', { kind: 'chat', cwd: projects, agent: 'routeacp', prompt: 'Исходная цель #slow' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const { id, settingsPath } = result.body;
  const state = async () => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === id);
  const messages = () => h.api('GET', `/api/sessions/${id}/messages`).then((res) => res.body);
  const headers = (key, session = id) => ({ 'x-harness-token': key, 'x-harness-session': session });
  const call = (key, tool, args, session) => h.api('POST', '/api/agent/' + tool, args, headers(key, session));
  const exchange = async () => {
    if (!fs.existsSync(settingsPath)) return null;
    const bridge = JSON.parse(fs.readFileSync(settingsPath, 'utf8')).mcpServers.harness.env.HARNESS_TOKEN;
    const lease = await call(bridge, 'credential', {});
    return lease.status === 200 ? lease.body.token : null;
  };
  const normal = await waitFor(exchange, { what: 'normal ACP lease' });
  assert.equal((await call(normal, 'worker_start', { spec: 'duplicate' })).status, 403);
  const ask = await call(normal, 'ask', { question: 'Добавить диагностику?', blocking: false });
  assert.equal(ask.status, 200);
  assert.equal(ask.body.blocking, false);
  assert.equal((await h.api('POST', `/api/sessions/${id}/answer`, {
    questionId: ask.body.questionId, expectedTurn: ask.body.expectedTurn, skip: true,
  })).status, 200);
  await waitFor(async () => (await state()).status === 'idle', { timeout: 15000 });
  await h.api('POST', `/api/sessions/${id}/messages`, { text: '#terminated-short', clientMessageId: 'routed-terminated-input' });
  await waitFor(async () => (await state()).acpRecovery?.state === 'required');
  assert.equal((await call(normal, 'read_chat_history', {})).status, 401);
  assert.equal((await h.api('POST', `/api/sessions/${id}/continue-in-new-chat`, {})).body.id, id);
  const recovery = await waitFor(exchange, { what: 'new recovery ACP lease' });
  assert.notEqual(recovery, normal);
  const list = await h.api('GET', '/api/agent/tools', undefined, headers(recovery));
  assert.ok(list.body.some((entry) => entry.name === 'read_chat_history'));
  assert.ok(!list.body.some((entry) => entry.name === 'ask' || entry.name === 'submit_plan'));
  const history = await call(recovery, 'read_chat_history', { scope: 'requirements' });
  assert.equal(history.status, 200);
  assert.ok(history.body.entries.some((entry) => entry.text.includes('Исходная цель')));
  assert.equal((await call(recovery, 'read_chat_history', { session_id: 'any-other-chat' })).status, 400);
  assert.equal((await call(recovery, 'read_chat_history', {}, 'foreign-session')).status, 401);
  assert.equal((await call(recovery, 'ask', { question: 'side effect', blocking: false })).status, 409);
  await waitFor(async () => !(await state()).acpRecovery, { timeout: 15000 });
  assert.equal((await messages()).filter((m) => m.clientMessageId === 'routed-terminated-input').length, 1);
});

test('a routed branch is new even when two Git aliases race for the same name', async (t) => {
  const temp = tmpDir();
  t.after(() => rmrf(temp));
  const repo = makeRepo(path.join(temp, 'repo'));
  const alias = path.join(temp, 'alias');
  fs.symlinkSync(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const start = gitIn(repo, 'rev-parse', 'HEAD').trim();
  const options = { branch: 'feature/routed', start, requireNew: true };
  const outcomes = await Promise.allSettled([addWorktree(repo, options), addWorktree(alias, options)]);
  const made = outcomes.find((entry) => entry.status === 'fulfilled');
  const denied = outcomes.find((entry) => entry.status === 'rejected');
  assert.equal(denied?.reason.status, 409);
  assert.equal(made.value.head, start);
  assert.equal((await worktrees(repo)).length, 2);
  const local = path.join(made.value.path, 'pending.txt');
  fs.writeFileSync(local, 'preserve');
  await assert.rejects(addWorktree(alias, options), { status: 409 });
  assert.equal(fs.readFileSync(local, 'utf8'), 'preserve');
});

test('source GET and DELETE reconcile routed delivery without touching another source', async (t) => {
  const { h, state, root, alpha } = await setup(t);
  const owner = (await h.api('POST', '/api/handoff', { input: 'Проверь контракт #hang 5000', workspaceIds: [alpha.id] })).body;
  await waitFor(async () => (await state()).sessions.find((s) => s.id === owner.session.id)?.status === 'running');
  const source = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path })).body;
  const other = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path })).body;
  const data = { text: 'Продолжи сводку', workRunId: owner.routing.id, clientMessageId: 'route-source-cancel-key', deliveryMode: 'steer' };
  const path = '/api/sessions/' + source.id;
  const receipt = '/delivery/' + data.clientMessageId;
  assert.equal((await h.api('POST', path + '/messages', data)).status, 200);
  const read = await h.api('GET', path + receipt);
  assert.equal(read.body.routingStatus, 'routed');
  assert.equal(read.body.sessionId, owner.session.id);
  assert.equal(read.body.receipt.state, 'queued');
  assert.equal((await h.api('GET', '/api/sessions/' + other.id + receipt)).status, 404);
  assert.equal((await h.api('DELETE', '/api/sessions/' + other.id + receipt)).body.receipt.state, 'cancelled');
  assert.equal((await h.api('GET', path + receipt)).body.receipt.state, 'queued');
  assert.equal((await h.api('POST', path + '/messages', { ...data, workspaceIds: ['w_wrong'] })).status, 409);
  assert.equal((await h.api('DELETE', path + receipt)).body.routingStatus, 'cancelled');
  assert.equal((await h.api('POST', path + '/messages', data)).body.receipt.state, 'cancelled');
  assert.ok(!(await state()).sessions.find((s) => s.id === owner.session.id).queue.some((q) => q.clientMessageId === data.clientMessageId));
});

test('selection has no receipt and a pre-admission tombstone prevents routing', async (t) => {
  const { h, state, root } = await setup(t);
  const source = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path })).body;
  const path = '/api/sessions/' + source.id;
  const data = { text: 'Продолжи неизвестную задачу', clientMessageId: 'route-selection-request' };
  const receipt = '/delivery/' + data.clientMessageId;
  const sent = await h.api('POST', path + '/messages', data);
  assert.equal(sent.body.routingStatus, 'selection_required');
  assert.equal(sent.body.receipt, undefined);
  assert.deepEqual((await h.api('GET', path + receipt)).body, sent.body);
  assert.equal((await h.api('DELETE', path + receipt)).body.routingStatus, 'cancelled');
  assert.equal((await h.api('POST', path + '/messages', data)).body.routingStatus, 'cancelled');
  const next = { ...data, clientMessageId: 'route-before-admission' };
  const count = (await state()).sessions.length;
  assert.equal((await h.api('DELETE', path + '/delivery/' + next.clientMessageId)).body.receipt.state, 'cancelled');
  assert.equal((await h.api('POST', path + '/messages', next)).body.receipt.state, 'cancelled');
  assert.equal((await state()).sessions.length, count);
});

test('a pending route is durably observable and cancellation during async creation prevents delivery', async () => {
  const { createWorkRouting } = await import('../server/work-routing.js');
  const source = { id: 's_origin', kind: 'chat' };
  const target = { id: 's_empty', kind: 'chat' };
  const sessions = {
    continuityId: (id) => id === 's_old' ? source.id : id,
    get: () => source, find: () => null, resolveAgent: () => ({ agentCfg: {} }),
    create: () => new Promise((resolve) => { release = resolve; }),
    remove: (id) => { assert.equal(id, target.id); removed = true; },
    deliver: () => assert.fail('an operator-cancelled route never sends a prompt'),
  };
  let release, removed = false;
  const store = { db: { workspaces: [], tasks: [], sessions: [] }, commitDb() {} };
  const router = createWorkRouting({ store, sessions, config: { defaultAgent: 'mock', agents: { mock: { launcher: 'mock' } } } });
  const delivery = { sourceId: 's_old', clientMessageId: 'route-pending-alias' };
  const opening = router.open({ id: 'root', path: process.cwd() }, 'точная цель', {}, {}, null, delivery);
  await waitFor(() => release);
  assert.equal(router.readMessage(source.id, delivery.clientMessageId).routingStatus, 'pending');
  assert.equal(createWorkRouting({ store, sessions, config: {} }).readMessage(source.id, delivery.clientMessageId).routingStatus, 'interrupted');
  assert.equal(router.cancelMessage('s_old', delivery.clientMessageId).routingStatus, 'cancelled');
  release(target);
  await opening;
  assert.equal(removed, true);
  assert.equal(router.replayMessage('точная цель', {}, delivery).routingStatus, 'cancelled');
  assert.throws(() => router.replayMessage('другая цель', {}, delivery), { status: 409 });
});

test('a same-ID receipt in the target chat is never claimed or cancelled by a route', async (t) => {
  const { h, state, root, alpha } = await setup(t);
  const target = (await h.api('POST', '/api/handoff', { input: 'Проверь #hang 5000', workspaceIds: [alpha.id] })).body;
  await waitFor(async () => (await state()).sessions.find((s) => s.id === target.session.id)?.status === 'running');
  const source = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path })).body;
  const id = 'route-target-collision';
  const direct = '/api/sessions/' + target.session.id;
  const origin = '/api/sessions/' + source.id;
  const key = '/delivery/' + id;
  assert.equal((await h.api('POST', direct + '/messages', { text: 'Чужая очередь', clientMessageId: id })).status, 200);
  const original = (await h.api('GET', direct + key)).body.receipt;
  const routed = { text: 'Продолжи сводку', workRunId: target.routing.id, clientMessageId: id };
  assert.equal((await h.api('POST', origin + '/messages', routed)).status, 409);
  assert.equal((await h.api('GET', origin + key)).body.routingStatus, 'rejected');
  assert.equal((await h.api('DELETE', origin + key)).body.routingStatus, 'cancelled');
  assert.deepEqual((await h.api('GET', direct + key)).body.receipt, original);
});
