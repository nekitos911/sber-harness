import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CODE_ROOT, loadConfig } from '../server/config.js';
import { createSessions } from '../server/sessions.js';
import { createOrchestration } from '../server/orchestration.js';
import { createStore } from '../server/store.js';
import { tmpDir, rmrf, waitFor } from './helpers.js';

function fixture(t, maxActiveWorkers) {
  const dataDir = tmpDir();
  const configFile = path.join(dataDir, 'harness.config.json');
  fs.copyFileSync(path.join(CODE_ROOT, 'harness.config.json'), configFile);
  const config = loadConfig({ dataDir, configFile, overrides: {
    defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false },
    orchestration: { maxActiveWorkers },
    agents: { mock: { modelsDiscovery: null, maxStarting: 1, spawnGapMs: 0, userHooks: false,
      env: { MOCK_AGENT_STATE_DIR: dataDir } } },
  } });
  const store = createStore(dataDir);
  const bus = { send() {} };
  const sessions = createSessions({ config, store, bus, getUrl: () => '', issueAgentToken: () => '' });
  t.after(async () => {
    for (const s of store.db.sessions) if (sessions.isRunning(s.id)) sessions.stop(s.id);
    await waitFor(() => store.db.sessions.every(s => !sessions.isRunning(s.id)));
    await sessions.close();
    store.close();
    rmrf(dataDir);
  });
  return { sessions, config, store, bus,
    create: (prompt, options) => sessions.create({ agent: 'mock', role: 'worker', cwd: dataDir, prompt, ...options }) };
}

test('worker visibility starts once after success, keeps history and reopens for follow-up', async t => {
  const { sessions, store, create } = fixture(t, 1);
  const lead = await create(undefined, { role: 'solo' });
  const s = await create(undefined, { parentId: lead.id });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  assert.equal(sessions.view(lead).workerKeepOpen, undefined);
  assert.equal(sessions.view(s).workerKeepOpen, false);
  assert.throws(() => sessions.patch(lead.id, { workerKeepOpen: true }), { status: 400 });
  assert.throws(() => sessions.patch(s.id, { workerKeepOpen: 1 }), { status: 400 });
  const report = { status: 'done', turn: 1, at: Date.now(), summary: 'OK' };
  sessions.update(s.id, { status: 'done', turnCount: 1, report, turnClosing: true });
  assert.ok(!s.workerClosesAt);
  sessions.update(s.id, { turnClosing: false });
  const end = Date.now() + 120000;
  assert.equal(s.workerClosesAt, end);
  t.mock.timers.tick(119999);
  sessions.update(s.id, { report: { ...report } });
  assert.equal(s.workerClosesAt, end);
  assert.ok(!s.sidebarHidden);
  t.mock.timers.tick(1);
  assert.equal(s.workerAutoClosed, true);
  assert.equal(s.sidebarHidden, true);
  assert.ok(!s.workerClosesAt && !s.archived);
  assert.equal(sessions.find(s.id), s);
  assert.deepEqual(s.report, report);
  assert.equal(store.db.sessions.length, 2);
  sessions.update(s.id, { report: null, status: 'running', turnCount: 2 });
  assert.ok(!s.workerAutoClosed && !s.sidebarHidden);
  sessions.update(s.id, { status: 'idle', report: { ...report, turn: 2, at: Date.now() } });
  assert.equal(s.workerClosesAt, Date.now() + 120000);
});

test('worker visibility preserves the original deadline and a keep-open decision on restart', async t => {
  const dir = tmpDir();
  const config = { agents: { fixture: {} }, git: {}, orchestration: {} };
  let sessions, store;
  const open = () => {
    store = createStore(dir);
    sessions = createSessions({ store, config, bus: { send() {} } });
  };
  const close = async () => { await sessions.close(); store.close(); };
  open();
  t.after(async () => { await close(); rmrf(dir); });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const parent = { id: 'parent', kind: 'chat', agent: 'fixture', role: 'solo', cwd: dir, queue: [], status: 'idle' };
  const child = { ...parent, parentId: parent.id, role: 'worker', status: 'done', turnCount: 1, queue: [],
    report: { status: 'done', turn: 1, at: Date.now(), summary: 'OK' } };
  store.db.sessions.push(parent, { ...child, id: 'child' }, { ...child, id: 'kept' });
  sessions.update('child', {});
  sessions.patch('kept', { workerKeepOpen: true });
  const due = Date.now() + 120000;
  store.commitDb();
  await close();
  t.mock.timers.tick(85000);
  open();
  assert.equal(sessions.get('child').workerClosesAt, due);
  t.mock.timers.tick(35000);
  assert.equal(sessions.get('child').workerAutoClosed, true);
  assert.equal(sessions.get('kept').workerKeepOpen, true);
  assert.ok(!sessions.get('kept').workerClosesAt && !sessions.get('kept').sidebarHidden);
  sessions.update('child', { sidebarHidden: false });
  assert.ok(!sessions.get('child').workerAutoClosed);
  assert.equal(sessions.get('child').workerKeepOpen, true);
  t.mock.timers.tick(120001);
  assert.ok(!sessions.get('child').sidebarHidden);
});

test('a taskless plan reader sharing its owner checkout closes after acceptance, including saved readers', async t => {
  const dir = tmpDir();
  const config = { agents: { fixture: {} }, git: {}, orchestration: { subagentRetention: 'archive' } };
  let store = createStore(dir);
  let sessions = createSessions({ store, config, bus: { send() {} } });
  t.after(async () => { await sessions.close(); store.close(); rmrf(dir); });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const lead = { id: 'lead', kind: 'chat', agent: 'fixture', role: 'solo', cwd: dir, queue: [], status: 'idle' };
  const nodes = [];
  store.db.sessions.push(lead);
  store.db.orchestrationPlans = { p: { owner: lead.id, nodes } };
  const add = (id, patch = {}) => {
    const node = { id, sessionId: id, attemptId: id, state: 'accepted', access: 'read' };
    nodes.push(node);
    const s = { ...lead, id, parentId: lead.id, role: 'worker', placement: 'current', persistent: true,
      plan: { planId: 'p', nodeId: id, attemptId: id, access: 'read' }, status: 'done', turnCount: 1,
      report: { status: 'done', at: Date.now() }, workerLiveness: { state: 'settled' }, ...patch };
    store.db.sessions.push(s);
    return s;
  };
  const reader = add('reader');
  add('old');
  add('keep', { workerKeepOpen: true });
  add('separate', { worktreePath: path.join(dir, 'separate') });
  add('service', { workspaceId: 'other' });
  add('pinned', { pinnedAt: 123 });
  add('standalone', { plan: null });
  nodes[0].state = 'running';
  sessions.update(reader.id, {});
  assert.equal(sessions.view(reader).workerKeepOpen, false);
  assert.ok(!reader.workerClosesAt);
  nodes[0].state = 'accepted';
  sessions.update(reader.id, {});
  const due = Date.now() + 120000;
  assert.equal(reader.workerClosesAt, due);
  store.commitDb();
  await sessions.close();
  store.close();
  t.mock.timers.tick(1000);
  store = createStore(dir);
  sessions = createSessions({ store, config, bus: { send() {} } });
  assert.equal(sessions.get('reader').workerClosesAt, due);
  assert.equal(sessions.get('old').workerClosesAt, due + 1000);
  t.mock.timers.tick(120000);
  for (const id of ['reader', 'old']) {
    assert.equal(sessions.get(id).sidebarHidden, true);
    assert.equal(sessions.get(id).report.status, 'done');
    assert.ok(!sessions.get(id).archived);
  }
  for (const id of ['keep', 'separate', 'service', 'pinned', 'standalone']) {
    const s = sessions.get(id);
    assert.ok(!s.sidebarHidden && !s.workerClosesAt, id);
  }
});

test('a shared-folder read team closes in another project after two minutes without archiving its reports', async t => {
  const { sessions, store } = fixture(t, 3);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const lead = { id: 's_lead', kind: 'chat', agent: 'mock', role: 'coordinator', atRoot: true, cwd: store.dataDir,
    workspaceId: 'ws-root', queue: [], status: 'idle' };
  store.db.sessions.push(lead);
  const nodes = [];
  store.db.orchestrationPlans = { p: { owner: lead.id, nodes } };
  for (const id of ['server', 'client', 'review']) {
    nodes.push({ id, state: 'accepted', access: 'read', sessionId: id, attemptId: id });
    store.db.sessions.push({ id, parentId: lead.id, agent: 'mock', kind: 'chat', role: 'worker',
      workspaceId: 'project', cwd: path.join(store.dataDir, 'project'), placement: 'current', persistent: true,
      plan: { planId: 'p', nodeId: id, attemptId: id, access: 'read' }, status: 'done', turnCount: 1,
      report: { status: 'done', at: Date.now() }, queue: [] });
    sessions.update(id, {});
    assert.equal(sessions.get(id).workerClosesAt, Date.now() + 120000);
  }
  sessions.patch('client', { workerKeepOpen: true });
  t.mock.timers.tick(120000);
  for (const id of ['server', 'review']) {
    const child = sessions.get(id);
    assert.equal(child.sidebarHidden, true);
    assert.equal(child.report.status, 'done');
    assert.ok(!child.archived);
  }
  assert.ok(!sessions.get('client').sidebarHidden);
});

test('isolated plan workers close after acceptance or settled failure without losing reports or closing a live chat', async t => {
  const { sessions, store, create } = fixture(t, 1);
  const lead = await create(undefined, { role: 'coordinator' });
  const nodes = [];
  const plan = { id: 'group', owner: lead.id, nodes };
  store.db.orchestrationPlans = { group: plan };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  for (const id of ['accepted', 'failed', 'blocked', 'question', 'kept', 'later']) {
    const taskId = 'assignment_' + id;
    store.db.tasks.push({ id: taskId, planAssignment: { branchKey: id } });
    const state = id === 'accepted' ? id : id === 'failed' ? id : 'blocked';
    nodes.push({ id, state, sessionId: id, attemptId: id });
    store.db.sessions.push({ id, kind: 'chat', agent: 'mock', parentId: lead.id, role: 'worker',
      taskId, placement: 'new-top-level', inWorktree: true, persistent: true, queue: [], turnCount: 1,
      finishedAt: Date.now(), status: id === 'failed' ? 'failed' : 'idle',
      report: { status: id === 'failed' ? 'failed' : 'done', turn: 1, at: Date.now() },
      plan: { planId: plan.id, access: 'write', nodeId: id, attemptId: id },
      ...(id === 'question' && { openQuestionCount: 1 }), ...(id === 'kept' && { workerKeepOpen: true }) });
    sessions.update(id, {});
  }
  assert.ok(sessions.get('accepted').workerClosesAt);
  assert.ok(!sessions.get('failed').workerClosesAt);
  plan.settledAt = Date.now();
  sessions.update(lead.id, { orchestrationPlan: { ...plan } });
  assert.equal(sessions.get('failed').workerClosesAt, Date.now() + 120000);
  sessions.update('later', { status: 'running', turnCount: 2 });
  t.mock.timers.tick(120000);
  for (const id of ['accepted', 'failed', 'blocked']) {
    assert.equal(sessions.get(id).sidebarHidden, true, id);
    assert.ok(!sessions.get(id).archived);
    assert.ok(sessions.get(id).report);
  }
  for (const id of ['kept', 'question', 'later']) assert.ok(!sessions.get(id).sidebarHidden, id);
});

test('a dedicated service worker stays open by default while a helper can be kept for later', async t => {
  const { sessions, create } = fixture(t, 1);
  const lead = await create(undefined, { role: 'solo' });
  const service = await create(undefined, { parentId: lead.id, persistent: true });
  const helper = await create(undefined, { parentId: service.id, ephemeral: true });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const done = { status: 'done', report: { status: 'done', at: Date.now() } };
  sessions.update(service.id, done);
  sessions.update(helper.id, done);
  assert.equal(sessions.view(service).workerKeepOpen, true);
  assert.equal(sessions.view(helper).workerKeepOpen, false);
  t.mock.timers.tick(120000);
  assert.ok(!service.sidebarHidden && !service.workerClosesAt);
  assert.equal(helper.workerAutoClosed, true);
  sessions.patch(service.id, { workerKeepOpen: false });
  sessions.patch(helper.id, { workerKeepOpen: true });
  t.mock.timers.tick(120000);
  assert.equal(service.workerAutoClosed, true);
  assert.ok(!helper.sidebarHidden && !helper.workerClosesAt);
  assert.equal(service.persistent, true);
});

test('worker keep-open wins just before expiry and survives subsequent turns', async t => {
  const { sessions, create } = fixture(t, 1);
  const lead = await create(undefined, { role: 'coordinator' });
  const s = await create(undefined, { role: 'reviewer', parentId: lead.id });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const done = { status: 'done', report: { status: 'done', verdict: 'APPROVED', at: Date.now() } };
  sessions.update(s.id, done);
  t.mock.timers.tick(119999);
  sessions.patch(s.id, { workerKeepOpen: true });
  t.mock.timers.tick(300000);
  sessions.update(s.id, { status: 'running', report: null });
  sessions.update(s.id, done);
  t.mock.timers.tick(300000);
  assert.ok(s.workerKeepOpen && !s.sidebarHidden && !s.workerClosesAt);
  sessions.patch(s.id, { workerKeepOpen: false });
  assert.equal(s.workerClosesAt, Date.now() + 120000);
  t.mock.timers.tick(120000);
  assert.equal(s.sidebarHidden, true);
  sessions.patch(s.id, { workerKeepOpen: true });
  assert.ok(s.workerKeepOpen && !s.workerAutoClosed && !s.sidebarHidden);
});

test('worker visibility rechecks outstanding work, permissions and the same plan attempt at close', async t => {
  const { sessions, store, config, create } = fixture(t, 1);
  const lead = await create(undefined, { role: 'solo' });
  const s = await create(undefined, { parentId: lead.id });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const done = { status: 'done', report: { status: 'done', at: Date.now() } };
  for (const patch of [{ status: 'failed' }, { status: 'stopped' }, { status: 'running' }, { pinnedAt: 1 },
    { askedParent: true }, { waitingFor: 'permission' }, { queue: [{}] }, { openQuestionCount: 1 },
    { acpRecovery: { state: 'required' } }, { interrupted: { reason: 'unknown_result' } }, { bgShells: [{}] },
    { workerLiveness: { state: 'unverifiable' } }, { startBlocked: 'reconciliation' }, { workerMcpRequest: {} },
    { report: { status: 'failed' } }, { report: { status: 'done', verdict: 'INCONCLUSIVE' } }]) {
    sessions.update(s.id, done);
    assert.ok(s.workerClosesAt);
    const saved = { ...s };
    Object.assign(s, patch);
    t.mock.timers.tick(120000);
    assert.ok(!s.workerClosesAt && !s.sidebarHidden, JSON.stringify(patch));
    for (const key of Object.keys(patch)) s[key] = saved[key];
  }
  config.orchestration.showFinishedSubagents = true;
  sessions.update(s.id, done);
  assert.ok(!s.workerClosesAt);
  config.orchestration.showFinishedSubagents = false;
  const node = { id: 'step', sessionId: s.id, state: 'running', attemptId: 'v1' };
  store.db.orchestrationPlans = { plan: { owner: lead.id, nodes: [node] } };
  sessions.update(s.id, { ...done, plan: { planId: 'plan', nodeId: 'step', attemptId: 'v1' } });
  assert.ok(!s.workerClosesAt);
  node.state = 'accepted';
  sessions.update(s.id, {});
  assert.equal(s.workerClosesAt, Date.now() + 120000);
  node.attemptId = 'v2';
  t.mock.timers.tick(120000);
  assert.ok(!s.workerAutoClosed && !s.sidebarHidden);
});

for (const mode of ['resolve', 'headless', 'acp']) {
  test('missing executable emits one error per explicit attempt, keeps input and never schedules a retry: ' + mode, async t => {
    const { sessions, store, config, bus, create } = fixture(t, 1);
    const s = await create(undefined, { role: 'solo' });
    const missing = path.join(store.dataDir, 'absent-agent.exe');
    config.agents.mock.command = mode === 'resolve' ? missing : [missing];
    if (mode === 'acp') config.agents.mock.transport = 'acp';
    const events = [];
    bus.send = frame => { if (frame.t === 'msg' && frame.msg.kind === 'error') events.push(frame.msg); };
    sessions.deliver(s.id, { text: '#slow' });
    for (const turn of [1, 2]) {
      if (turn === 2) sessions.revive(s.id);
      await waitFor(() => s.status === 'error' && !sessions.isRunning(s.id), { timeout: 3500 });
      assert.equal(s.transport, mode === 'acp' ? 'acp' : 'headless');
      assert.equal(s.turnCount, turn);
      assert.equal(events.length, turn);
      assert.equal(store.messages(s.id).filter(m => m.kind === 'error').length, turn);
      assert.deepEqual(s.queue.map(item => item.text), ['#slow']);
      assert.equal(s.startBlocked, 'manual');
      assert.ok(!s.startRetryAt && !s.revive);
      assert.equal(events.at(-1).errorCode, 'AGENT_EXECUTABLE_NOT_FOUND');
      assert.equal(events.at(-1).attemptId, s.id + ':' + turn);
    }
  });
}

test('active launch keeps its permissions and sandbox when next mode and autonomy change', async t => {
  const { sessions, config, store, create } = fixture(t, 1);
  config.agents.mock.autoSandbox = 'workspace';
  const s = await create('#hang 900', { role: 'solo', approvalMode: 'plan' });
  await waitFor(() => s.pid);
  const launches = () => store.messages(s.id).filter(m => m.runInfo).map(m => m.runInfo);
  const original = structuredClone(launches()[0]);
  assert.equal(original.cliMode, 'plan');
  assert.equal(original.sandbox, 'workspace');
  sessions.patch(s.id, { autonomy: 'no_questions' });
  assert.equal(sessions.view(s).approvalPolicy.mode, 'plan');
  sessions.patch(s.id, { approvalMode: 'auto' });
  const view = sessions.view(s);
  assert.equal(view.autonomy, 'no_questions');
  assert.equal(view.effectiveApprovalMode, 'plan');
  assert.equal(view.approvalPolicy.mode, 'auto');
  assert.deepEqual(launches()[0], original);
  sessions.deliver(s.id, { text: 'next', deliveryMode: 'queue' });
  await waitFor(() => s.turnCount === 2 && s.status === 'idle');
  assert.deepEqual(launches().map(r => [r.cliMode, r.sandbox]), [['plan', 'workspace'], ['auto', 'workspace']]);
});

test('no_questions does not grant reviewer access to automatic edits or commands', async t => {
  const { sessions, store, create } = fixture(t, 1);
  const s = await create(undefined, { role: 'reviewer', approvalMode: 'default' });
  const before = sessions.view(s).approvalPolicy;
  assert.equal(before.scope, 'restricted');
  sessions.patch(s.id, { autonomy: 'no_questions' });
  assert.deepEqual(sessions.view(s).approvalPolicy, before);
  assert.throws(() => sessions.patch(s.id, { approvalMode: 'auto' }), { status: 409 });
  sessions.deliver(s.id, { text: 'review' });
  await waitFor(() => s.turnCount === 1 && s.status === 'idle');
  const { cliMode, sandbox } = store.messages(s.id).find(m => m.runInfo).runInfo;
  assert.equal(cliMode, 'default');
  assert.equal(sandbox, null);
});

test('Stop before dispatch settles a synchronous worker wait including repeat polls', async t => {
  const h = fixture(t, 1);
  const { sessions } = h;
  sessions.pauseExecution(true);
  const orch = createOrchestration({ ...h, tasks: { find() {} } });
  try {
    const owner = await h.create();
    const worker = await h.create();
    sessions.update(worker.id, { parentId: owner.id, ephemeral: true, awaitedBy: owner.id });
    sessions.deliver(worker.id, { from: owner.id, text: 'queued' });
    assert.ok(sessions.executionQueued(worker.id));
    const poll = ms => orch.waitRun(worker.id, ms, { caller: owner.id, release: true });
    const pending = poll(500);
    sessions.stop(worker.id);
    const result = await pending;
    assert.equal(result.done, true);
    assert.equal(result.status, 'stopped');
    assert.deepEqual(await poll(0), result);
    assert.equal(worker.turnCount, 0);
  } finally { orch.closeWaits(); }
});

test('removing a worker cancels its question in the parent and releases ask_wait', async t => {
  const h = fixture(t, 1);
  const { sessions, store } = h;
  sessions.pauseExecution(true);
  const orch = createOrchestration({ ...h, tasks: { find() {} } });
  try {
    const owner = await h.create();
    const worker = await h.create();
    sessions.update(worker.id, { parentId: owner.id, ephemeral: true, awaitedBy: owner.id });
    const sent = await orch.call('ask', { question: 'Continue?' }, worker.id, true);
    const mirror = store.messages(owner.id).find(m => m.question?.originQuestionId === sent.questionId);
    assert.ok(mirror);
    const pending = orch.askWait(worker.id, 500, sent.questionId);
    sessions.remove(worker.id);
    assert.equal(mirror.question.resolved, 'cancelled');
    assert.deepEqual(await pending, { done: true, answer: null, resolution: 'cancelled' });
  } finally { orch.closeWaits(); }
});

test('parallel waits cannot return to a worker while a check owns its only slot', async t => {
  const { sessions, create } = fixture(t, 1);
  const s = await create('#silent 10000');
  await waitFor(() => s.pid);
  const hold = Promise.withResolvers();
  const check = sessions.integrationExecution(s, 'check', () => true, () => hold.promise);
  let replies = 0;
  const wait = () => sessions.withWorkerWait(s.id, async () => {}).then(() => replies++);
  const repliesReady = Promise.all([wait(), wait()]);
  try {
    await waitFor(() => sessions.activeChecks() && sessions.executionQueued(s.id));
    assert.equal(replies, 0);
  } finally { hold.resolve(); }
  await Promise.all([check, repliesReady]);
  assert.equal(replies, 2);
  assert.equal(sessions.executionStats().usedSlots, 1);
});

test('removing a worker waiting for cold start cancels its launch and releases execution capacity', async t => {
  const { sessions, create } = fixture(t, 2);
  const first = await create('#silent 10000');
  await waitFor(() => first.pid);
  const removed = await create('cancel me');
  await waitFor(() => removed.startWait);
  const next = await create('next');
  await waitFor(() => sessions.executionQueued(next.id));
  sessions.remove(removed.id, { force: true });
  await waitFor(() => next.startWait, { timeout: 2000, what: 'released execution slot' });
  assert.equal(next.startWait, 1);
  sessions.stop(first.id);
  await waitFor(() => next.status === 'idle');
  assert.equal(removed.pid, null);
});
