import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../server/store.js';
import { createTasks } from '../server/tasks.js';
import { registerTaskRoutes } from '../server/task-routes.js';
import { createSessions } from '../server/sessions.js';
import { createOrchestration } from '../server/orchestration.js';
import { tmpDir, rmrf } from './helpers.js';

// Keep execution paused. Exercise the real tool handlers, transcript and task journal in TEMP.
function fixture(t) {
  const root = tmpDir();
  const store = createStore(root);
  const config = { root, agents: { mock: { launcher: 'mock', userHooks: false } }, orchestration: {}, git: {} };
  const frames = [];
  const bus = { send: frame => frames.push(frame) };
  const tasks = createTasks({ store, bus });
  const sessions = createSessions({ store, config, bus });
  sessions.pauseExecution(true);
  const orch = createOrchestration({ config, store, sessions, tasks, bus });
  t.after(async () => { orch.closeWaits(); await sessions.close(); store.close(); rmrf(root); });
  const add = (id, fields = {}) => {
    const s = { id, kind: 'chat', agent: 'mock', title: id, role: 'worker', cwd: root,
      status: 'idle', turnCount: 1, queue: [], ...fields };
    store.db.sessions.push(s);
    return s;
  };
  const task = tasks.create({ title: 'Отчёт', status: 'in_progress' });
  const worker = add('worker', { taskId: task.id });
  tasks.update(task.id, { assigneeSessionId: worker.id }, 'harness');
  const done = (summary, status = 'done') => orch.call('worker_done', { status, summary }, worker.id);
  const send = (to, body, client_op_id) => orch.call('send_message', { to, body, client_op_id }, worker.id);
  const outgoing = () => store.messages(worker.id).filter(m => m.outgoingMessage);
  return { store, sessions, orch, tasks, task, worker, done, send, outgoing, add, frames };
}

test('accepting a report is conditional on the displayed iteration, including during delivery verification', async t => {
  const { store, task, tasks, worker, done } = fixture(t);
  let accept, duringCheck;
  registerTaskRoutes({ store, tasks, config: {}, orch: { delivery: { canMarkDone: async () => duringCheck?.() } },
    route(method, path, handler) { if (method === 'POST' && path.endsWith('/accept-report')) accept = handler; } });
  await done('Первый отчёт');
  const rendered = () => {
    const report = task.log.findLast(e => e.type === 'agent_done');
    return { params: { id: task.id }, body: { updatedAt: task.updatedAt, logLength: task.log.length,
      sessionId: worker.id, at: report.at, summary: report.data.summary } };
  };
  const first = rendered();
  const replace = () => tasks.addLog(task.id, worker.id, 'Агент закончил', 'agent_done', { sessionId: worker.id, summary: 'Новый отчёт' });
  replace();
  await assert.rejects(accept(first), { status: 409 });
  assert.notEqual(task.status, 'done');
  worker.queued = 1;
  await assert.rejects(accept(rendered()), { status: 409 });
  worker.queued = 0;
  task.targets = ['develop', 'release'];
  duringCheck = replace;
  await assert.rejects(accept(rendered()), { status: 409 });
  assert.notEqual(task.status, 'done');
  duringCheck = () => { task.checks = { state: 'failed' }; };
  await assert.rejects(accept(rendered()), { status: 409 });
  assert.notEqual(task.status, 'done');
  task.checks = { state: 'passed' };
  duringCheck = () => { task.updatedAt++; };
  const version = rendered();
  assert.equal((await accept(version)).status, 'done');
  await assert.rejects(accept(version), { status: 409 });
});

test('ordinary reports survive rework, redact secrets and stay bounded before acceptance', async t => {
  const { task, worker, done, orch, sessions } = fixture(t);
  await done('Итог token=hidden123 ' + 'Я'.repeat(7000));
  await done('duplicate');
  await orch.rework(task.id, { notes: 'Уточни результат SC_TOKEN=hidden123' });
  assert.equal(task.status, 'in_progress');
  // Simulate the queued turn being taken, without starting a CLI.
  worker.queue = [];
  worker.turnCount++;
  worker.status = 'idle';
  sessions.wakeExecution();
  await Promise.resolve();
  await done('Нужны данные', 'failed');
  const log = task.log.filter(e => ['agent_done', 'rework', 'agent_failed'].includes(e.type));
  assert.deepEqual(log.map(e => e.type), ['agent_done', 'rework', 'agent_failed']);
  assert.doesNotMatch(JSON.stringify(log), /hidden123|duplicate/);
  assert.ok(Buffer.byteLength(log[0].data.summary) <= 4000);
  assert.equal(log[0].data.sessionId, worker.id);
  assert.equal(log[2].data.summary, 'Нужны данные');
});

test('native reports retain failed and verified iterations without copying evidence or rejected calls', async t => {
  const { task, worker, done, store } = fixture(t);
  worker.workflow = { harness: true };
  await assert.rejects(done('not verified'), { status: 409 });
  await done('Ошибка Bearer secret-value', 'failed');
  await done('Ошибка Bearer secret-value', 'failed');
  worker.turnCount++;
  store.db.nativeWorkflows[worker.id] = { phase: 'verified', revision: 2, sources: [], requirements: [{ id: 'one' }],
    verification: { passed: true, revision: 2, evidenceVersion: 1, items: [{ id: 'one', evidence: 'private-proof' }] } };
  await done('Исправлено');
  await done('duplicate');
  const reports = task.log.filter(e => e.type.startsWith('agent_'));
  assert.deepEqual(reports.map(e => e.type), ['agent_failed', 'agent_done']);
  assert.doesNotMatch(JSON.stringify(reports), /secret-value|private-proof|duplicate|not verified/);
  assert.equal(reports[1].data.summary, 'Исправлено');
});

test('sender sees accepted recipients and technical-looking text once per operation, with no echo', async t => {
  const { worker, add, send, outgoing, frames } = fixture(t);
  const child = add('child', { parentId: worker.id });
  const body = 'Модель: mock';
  const first = await send(child.id, body, 'one');
  await send(child.id, body, 'one');
  await send(child.id, body, 'two');
  await assert.rejects(send('missing', body, 'three'), { status: 404 });
  assert.equal(outgoing().length, 2);
  assert.equal(worker.queue.length, 0);
  assert.equal(outgoing()[0].text, body);
  assert.ok(first.receipt.clientMessageId);
  assert.deepEqual(outgoing()[0].outgoingMessage, { to: child.id, targets: [child.id], subtype: 'info',
    receiptId: first.receipt.clientMessageId });
  assert.notEqual(outgoing()[1].outgoingMessage.receiptId, first.receipt.clientMessageId);
  assert.equal(frames.filter(f => f.t === 'msg' && f.msg.outgoingMessage).length, 2);
  await send('user', 'password=secret123 client_secret=secret123', 'four');
  assert.doesNotMatch(outgoing().at(-1).text, /secret123/);
  assert.deepEqual(outgoing().at(-1).outgoingMessage.targets, ['user']);
});

test('a visible tool with matching input suppresses the fallback, a missing input does not', async t => {
  const { store, worker, send, add, outgoing } = fixture(t);
  add('child', { parentId: worker.id });
  add('alreadyDone', { parentId: worker.id, report: { status: 'done' } });
  store.putMessage(worker.id, { id: 'call', sessionId: worker.id, kind: 'tool', turn: worker.turnCount,
    tool: { name: 'mcp__harness__send_message', status: 'running', input: { to: 'child', body: 'visible' } } });
  await send('child', 'visible', 'one');
  assert.equal(outgoing().length, 0);
  store.putMessage(worker.id, { id: 'group', sessionId: worker.id, kind: 'tool', turn: worker.turnCount,
    tool: { name: 'harness.send_message', status: 'running', input: null } });
  await send('@all', 'broadcast', 'two');
  assert.deepEqual(outgoing().map(m => m.outgoingMessage.targets), [['child']]);
});

test('the task journal and sender copy survive reopening the store without a final session report', async t => {
  const { worker, task, store, sessions, orch, done, send } = fixture(t);
  worker.role = 'solo';
  task.targets = ['main', 'release'];
  await send('user', 'MCP: mock', 'notice');
  await done('На проверке');
  await done('На проверке');
  assert.equal(worker.report, null);
  orch.closeWaits();
  await sessions.close();
  store.close();
  const next = createStore(store.dataDir);
  try {
    const reports = next.db.tasks.find(row => row.id === task.id).log.filter(e => e.type === 'agent_done');
    assert.deepEqual(reports.map(e => e.data.summary), ['На проверке']);
    assert.deepEqual(next.messages(worker.id).filter(m => m.outgoingMessage).map(m => m.text), ['MCP: mock']);
  } finally { next.close(); }
});
