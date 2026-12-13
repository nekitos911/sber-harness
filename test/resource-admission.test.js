import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { createExecutionAdmission, createMemoryPressure } from '../server/execution-admission.js';
import { createScheduler, validatePlan } from '../server/orchestration-plan.js';

const goals = count => Array.from({ length: count }, (_, i) => ({
  id: 'n' + i, goal: 'Build service ' + i, workspaceId: 'ws' + i, acceptance: ['compiled'], access: 'write',
}));

test('all goals are checkpointed before dispatch; restart recovers the pending window without recreating prior attempts', async () => {
  for (const count of [1, 3, 10, 20, 50]) {
    let disk;
    const records = {};
    const starts = [];
    const opts = { globalLimit: 3, runLimit: 3, save() {}, allowedWorkspace: () => true };
    const scheduler = createScheduler({ ...opts, records, checkpoint() { disk = structuredClone(records); },
      launch(_, node) { assert.equal(Object.values(disk)[0].nodes.length, count); starts.push(node.id); return node.id; } });
    const plan = scheduler.submit('owner', goals(count));
    assert.equal(disk[plan.id].nodes.filter(n => n.state === 'pending' && !n.sessionId && !n.taskId).length, count);
    await scheduler.drain();
    assert.equal(starts.length, Math.min(3, count));
    const restored = structuredClone(records);
    const service = createScheduler({ ...opts, records: restored, startPaused: true, launch(_, n) { starts.push(n.id); return n.id; } });
    await service.recover(() => null);
    const saved = restored[plan.id];
    while (!saved.settledAt) {
      await service.drain();
      const active = saved.nodes.filter(n => n.state === 'running');
      assert.ok(active.length >= 1 && active.length <= 3);
      for (const n of active) service.settle({ planId: plan.id, nodeId: n.id, sessionId: n.id, attemptId: n.attemptId,
        outcome: n.id === 'n2' ? 'failed' : 'accepted' });
      await service.drain();
    }
    assert.equal(starts.length, count);
    assert.equal(new Set(starts).size, count);
    assert.equal(saved.nodes.filter(n => n.state === 'accepted').length, count - Number(count >= 3));
  }
  assert.throws(() => validatePlan(goals(51), () => true), { status: 400 });
});

test('a slow launch leaves other slots available to other plans on settlement', async () => {
  const starts = [];
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const scheduler = createScheduler({ records: {}, save() {}, allowedWorkspace: () => true, globalLimit: 2, runLimit: 2,
    async launch(owner, n) { starts.push(owner + n.id); if (owner === 'a' && n.id === 'n0') await slow; return n.id; } });
  scheduler.submit('a', goals(2).map(n => ({ ...n, access: 'read' })));
  const b = scheduler.submit('b', goals(2).map(n => ({ ...n, access: 'read' })));
  try {
    await turn();
    assert.deepEqual(starts, ['an0', 'bn0']);
    scheduler.settle({ planId: b.id, nodeId: 'n0', sessionId: 'n0', attemptId: b.nodes[0].attemptId, outcome: 'accepted' });
    await turn();
    assert.equal(starts.length, 3);
  } finally { release(); await scheduler.drain(); }
});

test('check cap changes wake queued builds; a cancelled command never starts and other scopes progress', async () => {
  const policy = { maxActiveWorkers: 3, maxWorkersPerTask: 3, maxConcurrentChecks: 1 };
  const gate = createExecutionAdmission({ config: { orchestration: policy }, running: () => [], taskKey: s => s.id });
  const started = [], release = {};
  const run = (id, heavy = true) => gate.runCheck('scope', id, () => true, () => {
    started.push(id); return new Promise(resolve => { release[id] = resolve; });
  }, heavy);
  const builds = [run('a'), run('b'), run('c')], light = run('git', false);
  await turn();
  assert.deepEqual(started, ['a', 'git']);
  assert.equal(gate.stats().waitingForBuild, 2);
  policy.maxConcurrentChecks = 2;
  gate.wake();
  await turn();
  assert.deepEqual(started, ['a', 'git', 'b']);
  assert.equal(gate.stats().activeBuilds, 2);
  policy.maxConcurrentChecks = 1;
  gate.cancelQueuedOperations();
  await assert.rejects(builds[2], { status: 409 });
  assert.equal(gate.stats().activeBuilds, 2);
  Object.values(release).forEach(done => done());
  await Promise.all([builds[0], builds[1], light]);
  assert.equal(gate.activeChecks(), 0);
});

test('host memory reserve has hysteresis; provider gate follows capacity for scoped and foreground turns', async () => {
  const policy = { maxActiveWorkers: 1, minFreeMemoryMiB: 512 };
  let free = 500, permit = false;
  const active = ['other'], queried = [], started = [];
  const gate = createExecutionAdmission({ config: { orchestration: policy }, running: () => active, taskKey: s => s.scope,
    canStart: s => { queried.push(s.id); return permit; }, freeBytes: () => free * 1024 ** 2 });
  const admit = (id, scope) => gate.start({ id, scope }, () => started.push(id), () => true);
  assert.equal(admit('worker', 'work'), false);
  assert.equal(admit('foreground', null), false);
  await turn();
  assert.equal(gate.stats().waitingForMemory, 1);
  active.pop();
  free = 550;
  gate.wake();
  await turn();
  assert.equal(gate.stats().waitingForMemory, 2);
  assert.deepEqual(queried, []);
  free = 640;
  gate.wake();
  await turn();
  assert.deepEqual(queried, ['worker', 'foreground']);
  assert.deepEqual(started, []);
  permit = true;
  gate.wake();
  await turn();
  assert.deepEqual(started, ['worker', 'foreground']);
});

test('a manual send while paused still observes slot, memory, provider and cancellation gates', async () => {
  const active = ['busy'], started = [];
  let low = true, available = false, manual = true;
  const gate = createExecutionAdmission({
    config: { orchestration: { maxActiveWorkers: 1 } }, taskKey: s => s.id, running: () => active,
    manualInput: s => manual && s.id === 'current', memoryPressure: () => low, canStart: () => available,
  });
  gate.setPaused(true);
  for (const id of ['other', 'current']) assert.equal(gate.start({ id }, () => started.push(id), () => true), false);
  const check = async reason => {
    gate.wake();
    await turn();
    assert.equal(gate.waitReason('other'), 'paused');
    assert.equal(gate.waitReason('current'), reason);
    assert.deepEqual(started, []);
  };
  await check('slot');
  active.pop();
  await check('memory');
  low = false;
  await check('provider');
  manual = false;
  available = true;
  await check('paused');
  manual = true;
  gate.wake();
  await turn();
  assert.deepEqual(started, ['current']);
  assert.equal(gate.isPaused(), true);
});

test('a managed operation without a task scope still needs a global execution slot', async () => {
  const active = ['worker'];
  const gate = createExecutionAdmission({ config: { orchestration: { maxActiveWorkers: 1 } }, running: () => active, taskKey: s => s.id });
  let started = false;
  const check = gate.runCheck(null, 'manual', () => true, () => { started = true; });
  await turn();
  assert.equal(gate.stats().usedSlots, 1);
  assert.equal(started, false);
  active.pop();
  gate.wake();
  await check;
  assert.equal(started, true);
});

test('2 GiB zero-reserve emergency gate defers a build until recovery without another wake event', async () => {
  const MiB = 1024 ** 2;
  let free = 120;
  const memoryPressure = createMemoryPressure(() => 0, () => free * MiB, () => 2048 * MiB);
  const gate = createExecutionAdmission({ config: { orchestration: {} }, running: () => [], taskKey: s => s.id, memoryPressure });
  let launches = 0;
  const check = gate.runCheck('scope', 'build', () => true, () => { launches++; }, true, 'owner');
  await turn();
  assert.equal(gate.stats().waitingForMemory, 1);
  assert.equal(gate.stats().waitReasons.owner, 'memory');
  assert.equal(gate.stats().usedSlots, 0);
  free = 230;
  assert.equal(memoryPressure(), true);
  free = 310;
  const timeout = setTimeout(() => gate.cancel('build'), 5000);
  try { await check; } finally { clearTimeout(timeout); }
  assert.equal(launches, 1);
  assert.equal(gate.stats().waitingForMemory, 0);
});
