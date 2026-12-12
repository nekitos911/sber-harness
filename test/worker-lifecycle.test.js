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
