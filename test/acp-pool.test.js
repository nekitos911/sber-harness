import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createAcp } from '../server/acp.js';
import { startServer } from '../server/index.js';
import { CODE_ROOT } from '../server/config.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const profile = { launcher: 'mock', transport: 'acp', spawnGapMs: 0, approvalMode: 'default', acpMaxLoaded: 2, acpMaxWarm: 2,
  command: [process.execPath, path.join(CODE_ROOT, 'scripts/mock-acp-agent.js')] };

async function setup(t, overrides = {}) {
  const cwd = tmpDir();
  const h = await startTestServer({ agents: { pooled: { ...profile, ...overrides } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  async function api(method, route, body) {
    const res = await h.api(method, '/api/' + route, body);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }
  const state = async () => (await api('GET', 'state')).sessions;
  const session = async id => (await state()).find(s => s.id === id);
  const create = async prompt => (await api('POST', 'sessions', { kind: 'chat', agent: 'pooled', cwd, prompt })).id;
  const idle = id => waitFor(async () => { const s = await session(id); return s.turnCount && s.status === 'idle' && !s.turnClosing && !s.queued && s; }, { what: 'idle ' + id });
  const put = patch => api('PUT', 'settings', { agents: { pooled: patch } });
  return { h, cwd, api, state, session, create, idle, put };
}

test('loaded cap retires LRU, exact session/load survives lowering warm limit', async t => {
  const x = await setup(t);
  const first = await x.create('one');
  const firstId = (await x.idle(first)).externalSessionId;
  const second = await x.create('two');
  await x.idle(second);
  await x.api('POST', 'sessions/' + first + '/messages', { text: 'recent' });
  await x.idle(first);
  const third = await x.create('three');
  await x.idle(third);
  assert.equal((await x.session(second)).warm, false);
  assert.ok((await x.session(first)).warm);
  await x.put({ acpMaxLoaded: 1, acpMaxWarm: 0 });
  await waitFor(async () => (await x.state()).every(s => s.acpConnection?.state === 'cold'));
  await x.api('POST', 'sessions/' + first + '/messages', { text: 'exact reload' });
  assert.equal((await x.idle(first)).externalSessionId, firstId);
  const history = await x.api('GET', 'sessions/' + first + '/messages');
  assert.ok(history.some(m => m.kind === 'assistant' && m.text.includes('loaded, ACP mock, turn 3')));
  for (const patch of [{ acpMaxLoaded: 0 }, { acpMaxWarm: -1 }, { acpMaxLoaded: 1.1 }, { acpMaxWarm: 51 }]) {
    assert.equal((await x.h.api('PUT', '/api/settings', { agents: { pooled: patch } })).status, 400);
  }
});

test('permission pins actual child; cold requests remain durable, cancellable, FIFO and outside execution slots', async t => {
  const x = await setup(t, { acpMaxLoaded: 1 });
  const first = await x.create('#perm');
  const held = await waitFor(async () => { const s = await x.session(first); return s.waitingFor === 'permission' && s; });
  const second = await x.create('#slow');
  const cancelled = await x.create('cancel me');
  const third = await x.create('last');
  await x.put({ acpMaxWarm: 0 });
  for (const id of [second, cancelled, third]) {
    const s = await x.session(id);
    assert.ok(s.acpConnection.waiting);
    assert.equal(s.status, 'idle');
    assert.ok(s.queue.length);
    assert.ok(!s.pid);
  }
  const disk = JSON.parse(fs.readFileSync(path.join(x.h.dataDir, 'db.json'), 'utf8'));
  assert.ok(disk.sessions.find(s => s.id === second).queue.length);
  assert.equal((await x.session(first)).acpConnection.pid, held.acpConnection.pid);
  await x.api('POST', 'sessions/' + cancelled + '/stop');
  const perm = (await x.api('GET', 'sessions/' + first + '/messages')).find(m => m.kind === 'permission').permission;
  await x.api('POST', 'sessions/' + first + '/permission', { permissionId: perm.id, optionId: 'reject' });
  await waitFor(async () => (await x.session(second)).acpConnection.pid);
  assert.ok((await x.session(third)).acpConnection.waiting);
  await x.idle(third);
  assert.equal((await x.session(cancelled)).turnCount, 0);
});

test('provider without loadSession stays resident even under a lowered warm limit', async t => {
  const x = await setup(t, { acpMaxLoaded: 1, acpMaxWarm: 0, env: { MOCK_ACP_NO_LOAD: '1' } });
  const a = await x.create('preserve');
  const original = await x.idle(a);
  assert.equal(original.acpConnection.held, 'no_session_load');
  const b = await x.create('queued');
  assert.ok((await x.session(b)).acpConnection.waiting);
  await x.put({ acpMaxLoaded: 2 });
  await x.idle(b);
  assert.equal((await x.session(a)).acpConnection.pid, original.acpConnection.pid);
});

test('uncertain external receipts and changed provider identity preserve the loaded process', async t => {
  const x = await setup(t);
  const a = await x.create('one');
  const pid = (await x.idle(a)).acpConnection.pid;
  const dir = path.join(x.h.dataDir, 'integration-receipts');
  fs.mkdirSync(dir, { recursive: true });
  const receipt = path.join(dir, 'a'.repeat(64) + '.pending');
  fs.writeFileSync(receipt, JSON.stringify({ operation: 'create_pull_request' }));
  await x.put({ acpMaxWarm: 0 });
  await waitFor(async () => (await x.session(a)).acpConnection.held === 'external_operation');
  assert.equal((await x.session(a)).acpConnection.pid, pid);
  x.h.srv.config.agents.pooled.env = { MOCK_TEST_ACCOUNT: 'other' };
  fs.unlinkSync(receipt);
  await x.put({ acpMaxWarm: 0 });
  await waitFor(async () => (await x.session(a)).acpConnection.held === 'provider_changed');
  assert.equal((await x.session(a)).acpConnection.pid, pid);
  delete x.h.srv.config.agents.pooled.env;
  await x.put({ acpMaxWarm: 0 });
  await waitFor(async () => (await x.session(a)).acpConnection.state === 'cold');
});

test('queued cold start survives a server restart and consumes only its original message', async t => {
  const cfg = { ...profile, acpMaxLoaded: 1, env: { MOCK_ACP_NO_LOAD: '1' } };
  const x = await setup(t, cfg);
  const first = await x.create('first');
  await x.idle(first);
  const queued = await x.create('durable queued text');
  assert.ok((await x.session(queued)).acpConnection.waiting);
  await x.h.srv.close();
  const srv = await startServer({ port: 0, dataDir: x.h.dataDir, configFile: x.h.configFile,
    configOverrides: { defaultAgent: 'pooled', agents: { pooled: cfg }, recovery: { autoResume: true }, history: { adopt: false }, mcpServersFrom: null } });
  try {
    const get = async route => (await fetch(srv.url + '/api/' + route, { headers: { 'x-harness-token': srv.token } })).json();
    await waitFor(async () => (await get('state')).sessions.some(s => s.id === queued && s.turnCount === 1 && s.warm && s.status === 'idle'));
    const messages = await get('sessions/' + queued + '/messages');
    assert.equal(messages.filter(m => m.kind === 'user' && m.text === 'durable queued text').length, 1);
    assert.equal(messages.filter(m => m.kind === 'assistant').length, 1);
  } finally { await srv.close(); }
});

test('a waiting parent hands off an ACP child when it holds the only connection', async t => {
  const x = await setup(t, { acpMaxLoaded: 1 });
  const owner = await x.create('#slow');
  await waitFor(async () => (await x.session(owner)).warm);
  const headers = { 'x-harness-session': owner };
  const child = await x.h.api('POST', '/api/agent/worker_run', { agent: 'pooled', spec: 'Read once', worktree: 'current' }, headers);
  assert.equal(child.status, 200, JSON.stringify(child.body));
  const id = child.body.sessionId;
  const poll = () => x.h.api('GET', '/api/agent/worker_wait?sessionId=' + id + '&timeoutMs=25000', undefined, headers);
  const start = performance.now();
  const answer = await poll();
  assert.equal(answer.body.status, 'background', JSON.stringify(answer));
  assert.deepEqual((await poll()).body, answer.body);
  assert.ok(performance.now() - start < 3000);
  await waitFor(async () => (await x.session(id)).turnCount >= 1);
});

test('memory pressure evicts only settled reloadable processes; failed reload never sends the prompt on a fresh context', async t => {
  const cwd = tmpDir();
  let pressure = false, background = false, eviction, native;
  const acp = createAcp({ memoryPressure: () => pressure, beforeEvict: (_, record) => { eviction = record; } });
  t.after(async () => { acp.close(); await acp.waitForRetired('a'); rmrf(cwd); });
  const o = { sid: 'a', agent: 'pooled', launcher: { id: 'mock', acpArgs: () => ['--acp'] },
    ctx: { harnessMcp: { url: 'http://127.0.0.1:9/mcp' } }, command: { file: process.execPath, args: [profile.command[1]] },
    cwd, env: { ...process.env, MOCK_AGENT_STATE_DIR: cwd }, logFile: path.join(cwd, 'log'), roots: [cwd],
    keepAlive: () => background,
    onEvent: e => { if (e.type === 'session') native = e.id; }, idleMs: 0, prompt: '#slow' };
  const turn = acp.turn(o);
  await waitFor(() => native && acp.pid('a'));
  const pid = acp.pid('a');
  pressure = true; acp.changed();
  await sleep(100);
  assert.equal(acp.pid('a'), pid);
  pressure = false; acp.changed();
  assert.ok((await turn.done).sawResult);
  await sleep(100);
  assert.equal(acp.pid('a'), pid);
  background = true;
  pressure = true; acp.changed();
  await sleep(100);
  assert.equal(acp.state('a').held, 'background');
  assert.equal(acp.pid('a'), pid);
  background = false;
  acp.changed();
  await waitFor(() => eviction);
  assert.equal(eviction.reason, 'memory');
  await acp.waitForRetired('a');
  pressure = false;
  const reload = { ...o, expectedReload: eviction, externalSessionId: native, prompt: 'new input' };
  const foreign = await acp.turn({ ...reload, agent: 'another' }).done;
  assert.ok(foreign.error && !foreign.promptSent);
  fs.unlinkSync(path.join(cwd, 'acp-' + native + '.json'));
  const failed = await acp.turn(reload).done;
  assert.ok(failed.error && !failed.promptSent);
  assert.equal(fs.readdirSync(cwd).filter(f => f.startsWith('acp-') && f.endsWith('.json')).length, 0);

  assert.ok((await acp.turn({ ...o, prompt: 'fresh fixture' }).done).sawResult);
  const helper = acp.helperPrompt('pooled', '#slow', 350);
  const rejected = assert.rejects(helper, { rpcTimedOut: true });
  pressure = true;
  acp.changed();
  await sleep(100);
  assert.equal(acp.state('a').held, 'rpc');
  await rejected;
  acp.changed();
  await sleep(50);
  assert.equal(acp.state('a').held, 'unknown_result', 'a client timeout cannot certify the provider stopped');
  acp.drop('a');
  assert.equal(acp.canStart('a', 'pooled'), false, 'same chat waits for actual OS exit outside execution admission');
});

test('a late release cannot surrender a newer reservation for the same chat', () => {
  const acp = createAcp({ settings: () => ({ acpMaxLoaded: 1 }) });
  try {
    const old = acp.reserve('same', 'provider');
    const current = acp.reserve('same', 'provider');
    old();
    assert.equal(acp.canStart('other', 'provider'), false);
    current();
    assert.equal(acp.canStart('other', 'provider'), true);
  } finally { acp.close(); }
});

test('a cold start blocked by transient memory pressure wakes without any other connection or chat event', async () => {
  let pressure = true, started = false;
  const acp = createAcp({ hasWaiters: () => !started, memoryPressure: () => pressure,
    onCapacity: () => { if (!started) started = acp.canStart('new', 'profile'); } });
  try {
    assert.equal(acp.canStart('new', 'profile'), false);
    await sleep(20);
    assert.equal(acp.waitingReason(), 'memory');
    pressure = false;
    await waitFor(() => started, { timeout: 8000, what: 'pool memory monitor' });
  } finally { acp.close(); }
});

test('2 GiB profile with zero extra reserve: preserve held PID, reclaim warm PID and resume the original queued inputs', async t => {
  const MiB = 1024 ** 2;
  let free = 900;
  t.mock.method(process, 'constrainedMemory', () => 2048 * MiB);
  t.mock.method(process, 'availableMemory', () => free * MiB);
  const x = await setup(t, { acpMaxLoaded: 4, acpMaxWarm: 4, acpIdleMin: 0 });
  assert.equal(x.h.srv.config.orchestration.minFreeMemoryMiB, 0);
  const warm = await x.create('first turn');
  const first = await x.idle(warm);
  const protectedId = await x.create('#perm');
  const pinned = await waitFor(async () => { const s = await x.session(protectedId); return s.acpConnection.held === 'permission' && s; });

  free = 120;
  const cold = await x.create('queued ACP');
  const headless = (await x.api('POST', 'sessions', { kind: 'chat', agent: 'mock', cwd: x.cwd, prompt: 'queued headless' })).id;
  await waitFor(async () => (await x.api('GET', 'runtime/status')).waitingForMemory === 2);
  assert.equal((await x.session(cold)).acpConnection.waitReason, 'memory');
  await waitFor(async () => (await x.session(warm)).acpConnection.state === 'cold');
  assert.equal((await x.session(warm)).acpConnection.lastEviction, 'memory');
  assert.throws(() => process.kill(first.acpConnection.pid, 0), { code: 'ESRCH' });
  assert.equal((await x.session(protectedId)).acpConnection.pid, pinned.acpConnection.pid);
  assert.equal((await x.session(protectedId)).acpConnection.held, 'permission');
  assert.equal((await x.session(headless)).turnCount, 0);
  const saved = JSON.parse(fs.readFileSync(path.join(x.h.dataDir, 'db.json')));
  for (const id of [cold, headless]) assert.equal(saved.sessions.find(s => s.id === id).queue.length, 1);

  free = 230; // above the 8% entry threshold, below the recovery threshold
  await sleep(1150);
  assert.equal((await x.api('GET', 'runtime/status')).waitingForMemory, 2);
  free = 310;
  for (const id of [cold, headless]) {
    const s = await x.idle(id);
    assert.equal(s.turnCount, 1);
    assert.equal(s.queue.length, 0);
    assert.equal((await x.api('GET', 'sessions/' + id + '/messages')).filter(m => m.kind === 'user').length, 1);
  }
  await x.api('POST', 'sessions/' + warm + '/messages', { text: 'continue original' });
  assert.equal((await x.idle(warm)).externalSessionId, first.externalSessionId);
  assert.equal((await x.session(protectedId)).acpConnection.pid, pinned.acpConnection.pid);
});

test('a full pool reports capacity as soon as the cold request observes recovered memory', () => {
  let low = true;
  const pool = createAcp({ settings: () => ({ acpMaxLoaded: 1 }), memoryPressure: () => low });
  const release = pool.reserve('busy', 'profile');
  try {
    assert.equal(pool.canStart('queued', 'profile'), false);
    assert.equal(pool.waitingReason('queued'), 'memory');
    low = false;
    assert.equal(pool.canStart('queued', 'profile'), false);
    assert.equal(pool.waitingReason('queued'), 'capacity');
  } finally { release(); pool.close(); }
});
