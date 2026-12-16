import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createScheduler } from '../server/orchestration-plan.js';
import { createTaskDelivery } from '../server/task-delivery.js';
import { createTaskPorts } from '../server/orchestration-ports.js';

test('scheduler tracks admission and launch until their promises settle', async () => {
  const admission = Promise.withResolvers();
  const checking = Promise.withResolvers();
  const launch = Promise.withResolvers();
  const launching = Promise.withResolvers();
  const scheduler = createScheduler({
    records: {}, save() {}, allowedWorkspace: () => true,
    canLaunch() { checking.resolve(); return admission.promise; },
    launch() { launching.resolve(); return launch.promise; },
  });
  scheduler.wake();
  assert.equal(scheduler.hasUpdateActivity?.(), false);
  const plan = scheduler.submit('owner', [{
    id: 'step', dependencies: [], goal: 'inspect', acceptance: ['checked'], workspaceId: 'ws', access: 'read',
  }]);
  assert.equal(scheduler.hasUpdateActivity(), true);
  await checking.promise;
  assert.equal(scheduler.hasUpdateActivity(), true);
  admission.resolve(true);
  await launching.promise;
  assert.equal(scheduler.hasUpdateActivity(), true);
  launch.reject(new Error('synthetic launch failure'));
  await scheduler.drain();
  assert.equal(plan.nodes[0].state, 'blocked');
  assert.equal(scheduler.hasUpdateActivity(), false);
});

test('scheduler tracks live recovery and ignores historical attempts and receipts', async () => {
  const pending = Promise.withResolvers();
  const records = { old: { nodes: [{ state: 'recovering' }, { state: 'cancelled', unknown: true }] } };
  const scheduler = createScheduler({ records, save() {} });
  scheduler.wake();
  assert.equal(scheduler.hasUpdateActivity?.(), false);
  const recovery = scheduler.recover(() => pending.promise);
  assert.equal(scheduler.hasUpdateActivity(), true);
  pending.reject(new Error('synthetic recovery failure'));
  await assert.rejects(recovery, /synthetic recovery failure/);
  assert.equal(scheduler.hasUpdateActivity(), false);
});

test('delivery tracks outstanding source work after a parallel source fails', async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const delivery = createTaskDelivery({
    store: { db: { targetDeliveries: { old: { completed: false } } } },
    capture: (_, { cwd }) => cwd === 'first' ? first.promise : second.promise,
  });
  assert.equal(delivery.hasUpdateActivity?.(), false);
  const start = delivery.start({ id: 'task' }, {}, [{ cwd: 'first' }, { cwd: 'second' }], {});
  assert.equal(delivery.hasUpdateActivity(), true);
  first.reject(new Error('synthetic first source failure'));
  await assert.rejects(start, /synthetic first source failure/);
  assert.equal(delivery.hasUpdateActivity(), true);
  second.reject(new Error('synthetic second source failure'));
  await assert.rejects(second.promise, /synthetic second source failure/);
  assert.equal(delivery.hasUpdateActivity(), false);
});

test('ports track queued manifest work and verification but ignore a saved uncertain transfer', async () => {
  const task = { id: 'task', targets: ['main', 'second'], ports: [{ status: 'applying', pending: { expectedTree: 'tree' } }] };
  const activity = [];
  const ports = createTaskPorts({
    store: { db: { tasks: [task] } }, tasks: { get: () => task }, findWs: () => {
      activity.push(ports.hasUpdateActivity());
      return null;
    },
  });
  assert.equal(ports.hasUpdateActivity?.(), false);
  const resume = ports.resumePorts();
  assert.equal(ports.hasUpdateActivity(), false);
  await resume;
  const capture = ports.capturePortManifest(task);
  const queued = ports.port(task, 'second');
  const verify = ports.verifyPortResult(task, { target: 'another' });
  assert.equal(ports.hasUpdateActivity(), true);
  const results = await Promise.allSettled([capture, queued, verify]);
  assert.deepEqual(results.map(result => result.reason.status), [409, 409, 409]);
  assert.deepEqual(activity, [true, true]);
  assert.equal(ports.hasUpdateActivity(), false);
  await assert.rejects(ports.port(task, 'unselected'), { status: 400 });
  assert.equal(ports.hasUpdateActivity(), false);
});
