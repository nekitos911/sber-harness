import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOrchestration } from '../server/orchestration.js';

function setup() {
  const workspace = { id: 'ws', name: 'project', path: process.cwd(), isGit: false };
  const task = { id: 't', status: 'todo', deps: [], workspaceId: workspace.id, targets: ['main'], title: 'Task', description: 'Spec', ports: [] };
  const caller = { id: 'c', role: 'coordinator', kind: 'chat', agent: 'mock', workspaceId: workspace.id, cwd: process.cwd() };
  const reviewer = { id: 'r', role: 'reviewer', kind: 'chat', title: 'Reviewer', taskId: task.id };
  const records = [caller, reviewer];
  const find = (id) => records.find((s) => s.id === id);
  const sessions = {
    hooks: {}, find, get: find, registryDir: () => 'registry', resolveAgent() {}, isRunning: () => false, executionQueued: () => false,
    async create(s) {
      const session = { ...s, id: 's' + records.length, status: 'idle' };
      records.push(session);
      return session;
    },
    update: (id, patch) => Object.assign(find(id), patch),
    deliver() {}, remove() {}, flag() {}, setStatus() {}, note() {},
    messages: () => [{ kind: 'assistant', text: 'VERDICT: APPROVED', at: Date.now() }],
  };
  const tasks = {
    get: () => task, find: () => task, update: (_, patch) => Object.assign(task, patch),
    addLog() {}, key: () => 'T-1', list: () => [],
  };
  const orchestration = createOrchestration({
    config: { defaultAgent: 'mock', agents: { mock: {} }, root: process.cwd() },
    tasks, sessions,
    store: { db: { tasks: [task], sessions: records, workspaces: [workspace], notifications: [] }, save() {} },
    bus: { send() {} },
  });
  return { orchestration, caller, reviewer, task, sessions, records };
}

test('simultaneous worker_start claims the task before awaiting workspace lookup', async () => {
  const { orchestration, caller, task, records } = setup();
  const start = () => orchestration.call('worker_start', { task_id: task.id, workspace: 'project', worktree: 'current' }, caller.id);
  const results = await Promise.allSettled([start(), start()]);
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(results.find((x) => x.status === 'rejected').reason.status, 409);
  assert.equal(records.filter((x) => x.role === 'worker').length, 1);
});

for (const [status, summary] of [
  ['failed', 'VERDICT: APPROVED'],
  ['done', 'I could not complete checks'],
  ['done', 'HIGH: unresolved\nVERDICT: APPROVED'],
  ['done', 'VERDICT: CHANGES_REQUESTED\nVERDICT: APPROVED'],
]) {
  test('review cannot approve: ' + JSON.stringify([status, summary]), async () => {
    const { orchestration, caller, reviewer, task } = setup();
    task.review = { state: 'reviewing', reviewerSessionId: reviewer.id, workerSessionId: caller.id, round: 1 };
    const result = await orchestration.call('worker_done', { status, summary }, reviewer.id);
    assert.equal(result.verdict, 'INCONCLUSIVE');
    assert.equal(task.review.state, 'review_stopped');
  });
}

test('reviewing turn ending without a report cannot admit a verdict from the transcript', () => {
  const { reviewer, caller, task, sessions } = setup();
  task.review = { state: 'reviewing', reviewerSessionId: reviewer.id, workerSessionId: caller.id, round: 1 };
  sessions.hooks.turnEnded(reviewer, { reported: false, stopped: false, queueEmpty: true });
  assert.equal(task.review.state, 'review_stopped');
});

test('reports from a previous task owner are rejected', async () => {
  const { orchestration, task, records } = setup();
  const old = { id: 'old', kind: 'chat', role: 'worker', taskId: task.id };
  records.push(old);
  task.assigneeSessionId = 'new';
  await assert.rejects(orchestration.call('worker_done', { status: 'done', summary: 'old' }, old.id), { status: 409 });
  assert.equal(old.report, undefined);
  old.turnCount = 1;
  old.report = { status: 'done', summary: 'earlier report', turn: 1 };
  await assert.rejects(orchestration.call('worker_done', { status: 'done', summary: 'replay' }, old.id), { status: 409 });
  assert.equal(old.report.summary, 'earlier report');
});
