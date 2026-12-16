import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CODE_ROOT, loadConfig } from '../server/config.js';
import { memoryBudgetBytes } from '../server/execution-admission.js';
import { createResourceMonitor } from '../server/resource-monitor.js';
import { createRuntimeControl } from '../server/runtime-control.js';
import { createSessions } from '../server/sessions.js';
import { createStore } from '../server/store.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const MiB = 1024 ** 2;
const row = (pid, parent, mib) => ({ pid, parent, startedAt: 10, bytes: mib == null ? null : mib * MiB });
const runtime = mib => [row(process.pid, 0, mib)];
const route = '/api/runtime/resources';
const reclaim = '/api/runtime/reclaim-memory';

async function setup(t, resourceOptions, memoryBudgetMiB = 0) {
  const cwd = tmpDir();
  const profile = { launcher: 'mock', userHooks: false, modelsDiscovery: null, transport: 'acp', spawnGapMs: 0,
    command: [process.execPath, path.join(CODE_ROOT, 'scripts/mock-acp-agent.js')],
    approvalMode: 'default', acpMaxLoaded: 5, acpMaxWarm: 5, acpIdleMin: 0 };
  const h = await startTestServer({ orchestration: { memoryBudgetMiB }, agents: {
    mock: { userHooks: false, spawnGapMs: 0 }, pooled: profile,
    pinned: { ...profile, env: { MOCK_ACP_NO_LOAD: '1' } },
  } }, { resourceOptions });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const read = async (endpoint, body) => {
    const r = await h.api(body ? 'POST' : 'GET', endpoint, body);
    assert.equal(r.status, 200, r.body?.error);
    return r.body;
  };
  const open = async (prompt, agent = 'mock') => (await read('/api/sessions', { kind: 'chat', agent, cwd, prompt })).id;
  const session = async id => (await read('/api/state')).sessions.find(s => s.id === id);
  const idle = id => waitFor(async () => {
    const s = await session(id);
    return s.turnCount && !s.turnClosing && s.status === 'idle' && !s.queue.length && s;
  });
  const set = value => h.api('PUT', '/api/settings', { orchestration: { memoryBudgetMiB: value } });
  return { h, read, open, session, idle, set };
}

test('auto is bounded by the constrained memory and available CPUs, overrides use MiB', t => {
  t.mock.method(os, 'totalmem', () => 64 * 1024 * MiB);
  let ram = 3, cpu = 16;
  t.mock.method(process, 'constrainedMemory', () => ram * 1024 * MiB);
  t.mock.method(os, 'availableParallelism', () => cpu);
  assert.equal(memoryBudgetBytes(0), 1024 * MiB);
  ram = 64;
  assert.equal(memoryBudgetBytes(0), 8192 * MiB);
  cpu = 2;
  assert.equal(memoryBudgetBytes(0), 2048 * MiB);
  assert.equal(memoryBudgetBytes(262144), 262144 * MiB);
});

test('budget counts owned runtime, worker and terminal subtrees once, excluding client and unrelated roots', async () => {
  const agent = { pid: 3, sid: 'a', handle: {} }, terminal = { pid: 5, sid: 't', kind: 'terminal', handle: {} };
  const monitor = createResourceMonitor(() => ({ processes: [agent, agent, terminal] }), {
    runtimePid: 2, budgetMiB: () => 512,
    table: async () => [row(1, 0, 900), row(2, 1, 100), row(3, 2, 200), row(4, 3, 100), row(5, 3, 100),
      row(6, 5, 10), row(7, 2, 2), row(8, 1, 10000)],
  });
  const sample = await monitor();
  assert.equal(sample.memoryUsedBytes, 512 * MiB);
  assert.equal(sample.memoryBudgetExceeded, true);
  assert.deepEqual(sample.accounted.map(x => x.pid), [2, 3, 4, 5, 6, 7]);
});

test('settings validate boundaries, persist and recalculate against a cached measurement', async t => {
  let calls = 0;
  const { h, read, set } = await setup(t, { table: async () => { calls++; return runtime(600); } });
  assert.equal((await read('/api/settings')).orchestration.memoryBudgetMiB, 0);
  assert.ok((await read('/api/state')).features.includes('memory-reclaim'));
  for (const bad of [null, -1, 511, 512.5, '512', 262145]) assert.equal((await set(bad)).status, 400);
  for (const value of [512, 262144, 0]) {
    assert.equal((await set(value)).status, 200);
    assert.equal(loadConfig({ configFile: h.configFile }).orchestration.memoryBudgetMiB, value);
    const r = await read(route);
    assert.equal(r.memoryBudgetBytes, memoryBudgetBytes(value));
    assert.equal(r.memoryUsedBytes, 600 * MiB);
    assert.equal(r.memoryBudgetExceeded, r.memoryBudgetBytes <= r.memoryUsedBytes);
  }
  assert.equal(calls, 1);
});

test('without any resource GET, budget delays starts, preserves the queue and resumes once after a fresh sample', async t => {
  let calls = 0, time = 0;
  const { h, read, open, session, idle } = await setup(t, {
    now: () => time, table: async () => { calls++; return runtime(time ? 100 : 600); },
  }, 512);
  assert.equal(calls, 0);
  const id = await open('kept');
  const other = await open('cancel', 'pooled');
  await waitFor(async () => (await read('/api/runtime/status')).waitingForMemory === 2);
  assert.equal((await session(other)).acpConnection.waitReason, 'memory');
  assert.equal((await session(id)).turnCount, 0);
  const disk = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8'));
  assert.equal(disk.sessions.find(s => s.id === id).queue[0].text, 'kept');
  await read('/api/sessions/' + other + '/stop', {});
  await sleep(1100);
  assert.equal(calls, 1);
  time = 4001;
  assert.equal((await idle(id)).turnCount, 1);
  assert.equal(calls, 2);
  assert.equal((await session(other)).status, 'stopped');
  assert.equal((await read('/api/sessions/' + id + '/messages')).filter(m => m.kind === 'user').length, 1);
});

test('missing or stalled counters clear stale pressure and never invent a zero', async t => {
  let time = 0;
  const { open, read, idle } = await setup(t, { timeoutMs: 100, now: () => time, table: async () => {
    if (!time) return runtime(700);
    if (time === 4000) return new Promise(() => {});
    throw new Error('unavailable');
  } }, 512);
  const id = await open('waiting');
  await waitFor(async () => (await read('/api/runtime/status')).waitingForMemory === 1);
  time = 4000;
  await idle(id);
  assert.equal((await read(route)).memoryUsedBytes, null);
  time = 8000;
  const missing = await read(route);
  assert.equal(missing.memoryUsedBytes, null);
  assert.equal(missing.memoryBudgetExceeded, false);
});

test('a cold measurement keeps a follow-up out of the first ACP prompt and does not acknowledge a false idle', async t => {
  const scan = Promise.withResolvers();
  const { open, read, session } = await setup(t, { table: () => scan.promise }, 512);
  let acknowledged = false;
  const created = open('#permread', 'pooled').then(id => { acknowledged = true; return id; });
  const queued = await waitFor(async () => (await read('/api/state')).sessions.find(s => s.executionQueued));
  const second = read('/api/sessions/' + queued.id + '/messages', { text: 'next turn' });
  try {
    await sleep(50);
    assert.equal(acknowledged, false);
    assert.equal((await session(queued.id)).turnCount, 0);
  } finally { scan.resolve(runtime(100)); }
  const id = await created;
  await second;
  await waitFor(async () => (await session(id)).waitingFor === 'permission');
  const pending = await session(id);
  assert.equal(pending.turnCount, 1);
  assert.deepEqual(pending.queue.map(item => item.text), ['next turn']);
});

test('manual reclaim requires local ownership, including when a worker knows the route', () => {
  let request;
  createRuntimeControl({ store: { db: {} }, config: {}, sessions: { reclaimMemory: assert.fail } })
    .register((method, url, fn) => { if (url === reclaim && method === 'POST') request = fn; });
  for (const [remoteAddress, harnessActor] of [['192.0.2.1', null], ['127.0.0.1', 'agent']]) {
    assert.throws(() => request({ req: { socket: { remoteAddress }, harnessActor } }), { status: 403 });
  }
});

test('a late sample started before reclaim cannot repopulate the cache or race a second collector', async () => {
  const first = Promise.withResolvers();
  let calls = 0;
  const sample = createResourceMonitor(() => ({ processes: [] }), { budgetMiB: () => 512,
    table: () => ++calls === 1 ? first.promise : runtime(200) });
  const pending = sample(true);
  sample.invalidate();
  const fresh = Promise.all([sample(), sample()]);
  assert.equal(calls, 1);
  first.resolve(runtime(900));
  assert.equal((await pending).memoryBudgetExceeded, true);
  const [a, b] = await fresh;
  assert.equal(a, b);
  assert.equal(a.memoryUsedBytes, 200 * MiB);
  assert.equal(sample.current().memoryBudgetExceeded, false);
  assert.equal(calls, 2);
});

test('an unfinished manual-budget scan cannot hold a new request until the OS timeout', async t => {
  const scan = Promise.withResolvers();
  let calls = 0;
  const { open, read, idle, session } = await setup(t, {
    table: () => { calls++; return scan.promise; },
  }, 512);
  try {
    const id = await open('still queued');
    const status = await waitFor(async () => {
      const current = await read('/api/runtime/status');
      return current.memorySampleWaits?.includes(id) && current;
    });
    assert.equal(status.waitingForMemory, 0);
    assert.equal(status.waitReasons[id], undefined);
    assert.equal((await session(id)).turnCount, 0);
    assert.deepEqual(await read(reclaim, {}), { releasedConnections: 0, releasedTranscripts: 0 });
    assert.equal((await session(id)).queue[0].text, 'still queued');
    const s = await waitFor(async () => (await session(id)).turnCount, { timeout: 5000 });
    assert.equal(s, 1);
    assert.equal(calls, 1);
    assert.equal((await idle(id)).turnCount, 1);
  } finally { scan.resolve(runtime(100)); }
});

test('a budget scan before dispatch does not hide a new agent from the resource view', async t => {
  const { open, read, session, idle } = await setup(t);
  const warm = await open('kept', 'pooled');
  const first = await idle(warm);
  const id = await open('#permread', 'pooled');
  const active = await waitFor(async () => { const s = await session(id); return s.waitingFor === 'permission' && s; });
  const usage = await read(route);
  if (usage.harness.bytes == null) {
    assert.equal(usage.memoryUsedBytes, null);
    t.diagnostic('OS process table unavailable');
    return;
  }
  assert.ok(usage.accounted.some(p => p.pid === first.acpConnection.pid));
  assert.ok(usage.accounted.some(p => p.pid === active.acpConnection.pid));
  assert.equal(usage.memoryUsedBytes, usage.harness.bytes + usage.agents.bytes + usage.terminals.bytes);
  t.diagnostic('Runtime + two owned mock ACPs: ' + usage.memoryUsedBytes + ' bytes');
});

test('pressure automatically reclaims a warm ACP while preserving the actor waiting for a permission', async t => {
  let time = 0, samples = 0;
  const children = [];
  const { open, session, idle, set } = await setup(t, {
    now: () => time, table: async () => { samples++; return [...runtime(80), ...children]; },
  }, 512);
  const warm = await open('idle', 'pooled');
  const first = await idle(warm);
  const held = await open('#permread', 'pooled');
  const active = await waitFor(async () => { const s = await session(held); return s.waitingFor === 'permission' && s; });
  children.push(row(first.acpConnection.pid, process.pid, 300), row(active.acpConnection.pid, process.pid, 160));
  time = 4500;
  const waiting = await open('queued turn');
  await waitFor(async () => (await session(warm)).acpConnection.state === 'cold');
  assert.equal((await session(held)).acpConnection.pid, active.acpConnection.pid);
  assert.equal((await session(waiting)).turnCount, 0);
  assert.equal((await set(1024)).status, 200);
  assert.equal((await idle(waiting)).turnCount, 1);
  assert.equal(samples, 2);
});

test('manual cache release skips dirty, active and protected entries and reloads saved history', t => {
  const root = tmpDir(), store = createStore(root);
  t.after(() => { store.close(); rmrf(root); });
  for (const id of ['saved', 'running', 'waiting', 'dirty']) {
    store.putMessage(id, { id, kind: 'user', text: id });
    if (id !== 'dirty') store.commitTranscript(id);
  }
  store.keepLoaded = id => id === 'running';
  assert.equal(store.reclaimTranscripts(new Set(['waiting'])), 1);
  assert.equal(store.loadedTranscripts(), 3);
  assert.equal(store.messages('saved')[0].text, 'saved');
  assert.equal(store.messages('dirty')[0].text, 'dirty');
});

test('managed checks wait for the same budget, and raising it cannot bypass the independent host reserve', async t => {
  const root = tmpDir();
  const store = createStore(root);
  const config = { agents: {}, orchestration: { memoryBudgetMiB: 512, minFreeMemoryMiB: 1024 } };
  let free = 2000, scans = 0, runs = 0;
  const sample = Promise.withResolvers();
  t.mock.method(process, 'availableMemory', () => free * MiB);
  const sessions = createSessions({ config, store, bus: { send() {} } });
  const control = createRuntimeControl({ store, config, sessions, resourceOptions: {
    table: () => { scans++; return sample.promise; },
  } });
  t.after(async () => { control.close(); sample.resolve([]); await sessions.close(); store.close(); rmrf(root); });
  const operation = sessions.integrationExecution({ kind: 'chat', id: 'check' }, 'check-test', () => true, () => ++runs);
  await waitFor(() => sessions.executionStats().memorySampleWaits?.includes('check'));
  assert.equal(sessions.executionStats().waitingForMemory, 0);
  assert.equal(sessions.executionStats().waitReasons.check, undefined);
  sample.resolve(runtime(600));
  await waitFor(() => sessions.executionStats().waitingForMemory === 1);
  assert.equal(sessions.executionStats().waitReasons.check, 'memory');
  assert.equal(sessions.executionStats().memorySampleWaits, undefined);
  assert.equal(scans, 1);
  assert.equal(runs, 0);
  free = 800;
  config.orchestration.memoryBudgetMiB = 1024;
  sessions.wakeExecution();
  await sleep(10);
  assert.equal(runs, 0);
  free = 2000;
  sessions.wakeExecution();
  assert.equal(await operation, 1);
  assert.equal(scans, 1);
});

test('reclaim protects a paused queue and the same ACP resumes with the original input', async t => {
  const { open, read, session, idle } = await setup(t, { table: async () => runtime(80) });
  const id = await open('initial', 'pooled');
  const initial = await idle(id);
  const { instanceId } = await read('/api/runtime/status');
  await read('/api/runtime/pause', { instanceId });
  await read('/api/sessions/' + id + '/messages', { text: 'held input' });
  assert.equal((await read(reclaim, {})).releasedConnections, 0);
  assert.equal((await session(id)).queue[0].text, 'held input');
  await read('/api/runtime/resume', { instanceId });
  assert.equal((await idle(id)).acpConnection.pid, initial.acpConnection.pid);
});

test('manual reclaim unloads only resumable idle ACP, invalidates the sample and preserves chat history', async t => {
  let calls = 0;
  const { open, read, session, idle } = await setup(t, { table: async () => { calls++; return runtime(100); } });
  const warm = await open('first', 'pooled');
  const original = await idle(warm);
  const pinned = await open('no load', 'pinned');
  const held = await idle(pinned);
  const busy = await open('#permread', 'pooled');
  const active = await waitFor(async () => { const s = await session(busy); return s.waitingFor === 'permission' && s; });
  await read(route);
  const count = calls;
  const result = await read(reclaim, {});
  assert.equal(result.releasedConnections, 1);
  assert.ok(result.releasedTranscripts >= 1);
  await read(route);
  assert.equal(calls, count + 1);
  assert.equal((await session(pinned)).acpConnection.pid, held.acpConnection.pid);
  assert.equal((await session(busy)).acpConnection.pid, active.acpConnection.pid);
  assert.equal((await session(busy)).waitingFor, 'permission');
  assert.equal((await read(reclaim, {})).releasedConnections, 0);
  await read('/api/sessions/' + warm + '/messages', { text: 'second' });
  assert.equal((await idle(warm)).externalSessionId, original.externalSessionId);
  assert.deepEqual((await read('/api/sessions/' + warm + '/messages')).filter(m => m.kind === 'user').map(m => m.text), ['first', 'second']);
});
