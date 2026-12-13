import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { loadConfig } from '../server/config.js';
import { createExecutionAdmission, executionLimits } from '../server/execution-admission.js';
import { rmrf, startTestServer, tmpDir } from './helpers.js';

const GiB = 1024 ** 3;
const limits = ({ orchestration: o, agents: { gigacode: a } }) =>
  [o.maxActiveWorkers, o.maxWorkersPerTask, o.maxConcurrentChecks, a.acpMaxWarm, a.acpMaxLoaded, a.maxStarting];

test('resource defaults use the weaker of available CPUs and constrained or physical memory', t => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  let cpu, ram, cap;
  t.mock.method(os, 'availableParallelism', () => cpu);
  t.mock.method(os, 'totalmem', () => ram * GiB);
  t.mock.method(process, 'constrainedMemory', () => cap * GiB);
  const low = [1, 1, 1, 1, 2, 1], medium = [2, 2, 1, 1, 4, 1], high = [4, 3, 1, 2, 8, 2];
  for (const [cores, host, constrained, expected] of [
    [1, 64, 0, low], [2, 16, 0, low], [16, 4, 0, low], [16, 64, 2, low],
    [4, 32, 0, medium], [8, 32, 8, medium], [8, 8, 64, medium], [8, 16, 0, high], [128, 512, 0, high],
  ]) {
    [cpu, ram, cap] = [cores, host, constrained];
    const config = loadConfig({ configFile: path.join(dir, 'config.json'), overrides: {
      agents: { gigacode: { launcher: 'gigacode' }, mock: { launcher: 'mock' } },
    } });
    assert.deepEqual(limits(config), expected);
    assert.deepEqual(executionLimits(config.orchestration), executionLimits());
    assert.equal(config.agents.mock.maxStarting, undefined);
  }
});

test('settings expose actual startup limits and preserve explicit overrides including zero', async t => {
  t.mock.method(process, 'constrainedMemory', () => 2 * GiB);
  const h = await startTestServer();
  t.after(() => h.close());
  const read = async () => (await h.api('GET', '/api/settings')).body;
  const initial = await read();
  assert.deepEqual(limits(initial), [1, 1, 1, 1, 2, 1]);
  assert.equal(initial.agents.gigacode.acpIdleMin, 30);
  const resources = (await h.api('GET', '/api/runtime/resources')).body;
  assert.equal(resources.workers.limit, initial.orchestration.maxActiveWorkers);
  assert.equal(resources.checks.limit, initial.orchestration.maxConcurrentChecks);
  assert.equal(resources.acp.find(a => a.provider === 'gigacode').limit, initial.agents.gigacode.acpMaxLoaded);
  const patch = { orchestration: { maxActiveWorkers: 7, maxWorkersPerTask: 5, maxConcurrentChecks: 3 },
    agents: { gigacode: { acpMaxWarm: 0, acpMaxLoaded: 11, maxStarting: 0 } } };
  assert.equal((await h.api('PUT', '/api/settings', patch)).status, 200);
  const expected = [7, 5, 3, 0, 11, 0];
  assert.deepEqual(limits(await read()), expected);
  assert.deepEqual(limits(h.srv.config), expected);
  assert.deepEqual(limits(loadConfig({ configFile: h.configFile })), expected);
  assert.deepEqual(executionLimits(h.srv.config.orchestration), { global: 7, task: 5, checks: 3 });
});

test('memory gate shares one unref timer and clears it after cancellation or invalidation', async t => {
  const timers = new Set();
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    assert.equal(ms, 1000);
    const timer = { unref() { timers.add(timer); } };
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => timers.delete(timer));
  const gate = createExecutionAdmission({ config: {}, running: () => [], taskKey: s => s.id, memoryPressure: () => true });
  let live = true;
  for (const id of ['one', 'two']) {
    gate.start({ id }, assert.fail, () => live);
    await turn();
    assert.equal(timers.size, 1);
  }
  gate.cancel('one');
  await turn();
  assert.equal(timers.size, 1);
  live = false;
  gate.wake();
  await turn();
  assert.equal(timers.size, 0);
  assert.equal(gate.hasPending(), false);
});
