import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOrchestration } from '../server/orchestration.js';
import { plainFolderEvidence } from '../server/plain-folder-evidence.js';
import { rmrf, tmpDir } from './helpers.js';

function setup(cwd = process.cwd()) {
  const workspace = { id: 'ws', name: 'project', path: cwd, isGit: false };
  const task = { id: 't', status: 'todo', deps: [], workspaceId: workspace.id, targets: ['main'], title: 'Task', description: 'Spec', ports: [] };
  const caller = { id: 'c', role: 'coordinator', kind: 'chat', agent: 'mock', workspaceId: workspace.id, cwd };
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
  const db = { tasks: [task], sessions: records, workspaces: [workspace], notifications: [] };
  const orchestration = createOrchestration({
    config: { git: { defaultBase: 'main' }, defaultAgent: 'mock', agents: { mock: {} }, root: process.cwd() },
    tasks, sessions,
    store: { db, save() {}, commitDb() {} },
    bus: { send() {} },
  });
  return { orchestration, caller, reviewer, task, sessions, records, db };
}

test('Stop team closes a failed reviewer still assigned to the round, without closing a replacement', () => {
  for (const replaced of [true, false]) {
    const { orchestration, caller, reviewer, task, sessions } = setup();
    Object.assign(reviewer, { status: 'error', parentId: caller.id });
    task.review = { state: 'reviewing', reviewerSessionId: replaced ? 'new' : reviewer.id, workerSessionId: caller.id, round: 1 };
    sessions.stop = id => { sessions.find(id).status = 'stopped'; };
    orchestration.stopTeam(caller.id, { planId: '', revision: 0 });
    assert.equal(task.review.state, replaced ? 'reviewing' : 'review_stopped');
    assert.equal(reviewer.archived, undefined);
  }
});

test('simultaneous worker_start claims the task before awaiting workspace lookup', async t => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const { orchestration, caller, task, records } = setup(dir);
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

test('native review escalates only a structured critical finding and still requests changes for legacy verdicts', async t => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  for (const [summary, findings, escalated] of [
    ['CRITICAL: quoted from an earlier report\nVERDICT: CHANGES_REQUESTED', undefined, false],
    ['CRITICAL: quoted from an earlier report', [{ severity: 'HIGH', message: 'Needs a test' }], false],
    ['A verified critical regression', [{ severity: 'CRITICAL', message: 'Wrong result' }], true],
  ]) {
    const { orchestration, caller, reviewer, task, db } = setup(dir);
    Object.assign(caller, { workflow: { harness: true }, status: 'idle' });
    Object.assign(reviewer, { readOnly: true, parentId: caller.id, turnCount: 1 });
    const nativePolicy = 'policy';
    db.nativeWorkflows[caller.id] = { phase: 'reviewing', revision: 1, profile: 'FAST',
      requirements: [], sources: [], reviewCount: 1, review: { policy: nativePolicy } };
    task.review = { state: 'reviewing', reviewerSessionId: reviewer.id, reviewerTurn: 1,
      workerSessionId: caller.id, round: 1, nativePolicy,
      candidates: [{ cwd: dir, ...await plainFolderEvidence(db.workspaces[0], dir) }] };
    const report = { status: 'done', summary, ...(findings && { verdict: 'CHANGES_REQUESTED', findings }) };
    const result = await orchestration.call('worker_done', report, reviewer.id);
    assert.deepEqual(result, { ok: true, verdict: 'CHANGES_REQUESTED' });
    assert.equal(task.review.state, 'changes_requested');
    const record = db.nativeWorkflows[caller.id];
    assert.equal(record.phase, 'implementing');
    assert.equal(record.firstCritical === true, escalated);
    assert.equal(record.reviewCount, escalated ? 2 : 1);
  }
});

test('a submitted review of a stale snapshot is inconclusive, separate from a crashed reviewer', async t => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const { reviewer, caller, task, sessions, orchestration, db } = setup(dir);
  sessions.setStatus = (id, status) => { sessions.find(id).status = status; };
  task.review = { state: 'reviewing', reviewerSessionId: reviewer.id, workerSessionId: caller.id, round: 1,
    candidates: [{ cwd: dir, ...await plainFolderEvidence(db.workspaces[0], dir, []), fingerprint: 'older' }] };
  const result = await orchestration.call('worker_done', { status: 'done', summary: 'VERDICT: APPROVED' }, reviewer.id);
  assert.equal(result.verdict, 'INCONCLUSIVE');
  assert.equal(result.accepted, false);
  assert.match(result.reason, /изменил/i);
  assert.equal(reviewer.status, 'done');
  assert.equal(reviewer.report.verdict, result.verdict);
  assert.equal(reviewer.report.reason, task.review.stoppedReason);
  assert.equal(task.review.state, 'review_stopped');
});

test('reviewing turn ending without a report cannot admit a verdict from the transcript', () => {
  const { reviewer, caller, task, sessions } = setup();
  task.review = { state: 'reviewing', reviewerSessionId: reviewer.id, workerSessionId: caller.id, round: 1 };
  sessions.hooks.turnEnded(reviewer, { reported: false, stopped: false, queueEmpty: true });
  assert.equal(task.review.state, 'review_stopped');
});

test('a stale or unattached reviewer cannot close an identified round', () => {
  const { reviewer, caller, task, sessions } = setup();
  task.review = { state: 'reviewing', reviewerSessionId: reviewer.id, workerSessionId: caller.id, round: 2, attempt: 'second-round' };
  for (const parentId of [undefined, 'different-worker']) {
    sessions.hooks.turnEnded({ ...reviewer, parentId }, { reported: false, stopped: false, queueEmpty: true });
    assert.equal(task.review.state, 'reviewing');
  }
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

test('a direct start respects source and business criteria already bound by a different managed lead', async () => {
  const { orchestration, caller, records, db, sessions } = setup();
  caller.workflow = { harness: true };
  const owner = { ...caller, id: 'managed' };
  records.push(owner);
  const criterion = 'A credit keeps its invoice number';
  const record = {
    phase: 'implementing', profile: 'FAST', revision: 1, workspaceIds: ['ws'],
    requirements: [{ id: 'task:1', text: criterion }],
    sources: [{ kind: 'sa', path: 'requirements.md', digest: 'c'.repeat(64) }],
    coverage: { requirements: [{ id: 'fiscal', criterion, sourceRefs: [{ digest: 'a'.repeat(64) }] }] },
  };
  db.nativeWorkflows[owner.id] = structuredClone(record);
  db.nativeWorkflows[caller.id] = structuredClone(record);
  const node = { id: 'billing', goal: 'Apply the credit rule', acceptance: [criterion], requirementIds: ['fiscal'],
    workspaceId: 'ws', access: 'write', state: 'cancelled', unknown: true };
  db.orchestrationPlans.plan = { id: 'plan', owner: owner.id, revision: 1, nodes: [node] };
  const start = () => orchestration.call('worker_start', { workspace: 'ws', spec: 'Preserve fiscal identifiers' }, caller.id);
  for (let retry = 0; retry < 2; retry++) await assert.rejects(start(), { status: 409, message: /managed.*billing/ });
  assert.equal(records.length, 3);
  assert.equal(node.unknown, true);
  node.acceptance = ['Use a separate sequence for refunds'];
  sessions.resolveAgent = () => { throw new Error('entered independent launch'); };
  await assert.rejects(start(), /entered independent launch/);
});
