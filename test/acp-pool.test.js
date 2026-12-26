import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ChildProcess, spawn } from 'node:child_process';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createAcp } from '../server/acp.js';
import { deliveryKey, deliveryReceipt, detachRetiredReceipts, holdsAcpReceipt } from '../server/delivery.js';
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

// Delay the OS notification for just this mock child. No real process is left running.
function holdExit(t, pid, closeOnly = false) {
  const held = [];
  const emit = ChildProcess.prototype.emit;
  const hook = t.mock.method(ChildProcess.prototype, 'emit', function (event, ...args) {
    if (this.pid === pid && (event === 'close' || event === 'exit' && !closeOnly)) {
      held.push(() => emit.call(this, event, ...args));
      return true;
    }
    return emit.call(this, event, ...args);
  });
  const release = () => {
    hook.mock.restore();
    for (const deliver of held.splice(0)) deliver();
  };
  t.after(release);
  return release;
}

for (const mode of ['close', 'late', 'stop']) test('ACP retirement before prompt: ' + mode, async t => {
  const overrides = { approvalModes: ['default', 'auto'] };
  if (mode === 'late') {
    // The GigaCode launcher waits before writing settings, the mock launcher inside ensure().
    const root = tmpDir();
    t.after(() => rmrf(root));
    const command = path.join(root, 'fixture.cmd');
    fs.writeFileSync(command, 'set GIGACODE_PACKAGE_IDENTITY=' + 'a'.repeat(64) + '\n');
    Object.assign(overrides, { launcher: 'gigacode', command, node: process.execPath, cliEntry: profile.command[1],
      isolatedHome: true, userHooks: false, modelsDiscovery: null, userSettingsPath: path.join(root, 'settings.json') });
  }
  const x = await setup(t, overrides);
  const id = await x.create('already-delivered-1');
  const initial = await x.idle(id);
  const prompts = () => JSON.parse(fs.readFileSync(path.join(process.env.MOCK_AGENT_STATE_DIR,
    'acp-' + initial.externalSessionId + '.json'), 'utf8')).history;
  const release = holdExit(t, initial.acpConnection.pid, mode === 'close');
  const route = 'sessions/' + id;
  await x.api('PATCH', route, { approvalMode: 'auto' });
  const send = key => x.api('POST', route + '/messages', { text: key, clientMessageId: key, deliveryMode: 'queue' });
  await send('waiting-one');
  if (mode !== 'close') {
    await waitFor(async () => (await x.session(id)).acpConnection.state === 'retiring');
    await send('waiting-two');
    const waiting = await waitFor(async () => {
      const s = await x.session(id);
      return (s.startBlocked || s.startRetryAt || s.acpConnection.waiting) && s;
    }, { timeout: 12500, what: 'retirement timeout' });
    assert.ok(!waiting.startBlocked, waiting.startBlocked);
    assert.deepEqual(waiting.queue.map(q => q.clientMessageId), ['waiting-one', 'waiting-two']);
    x.h.srv.flush();
    const disk = JSON.parse(fs.readFileSync(path.join(x.h.dataDir, 'db.json'), 'utf8'));
    assert.equal(disk.acpRetiring[id], initial.acpConnection.pid);
    for (const q of waiting.queue) assert.equal((await x.api('GET', route + '/delivery/' + q.clientMessageId)).receipt.id, q.id);
    if (mode === 'stop') await x.api('POST', route + '/stop', {});
    await sleep(300);
    assert.equal((await x.session(id)).turnCount, 2);
    assert.equal(prompts().length, 1);
    release();
    if (mode === 'stop') {
      await sleep(300);
      assert.equal((await x.session(id)).status, 'stopped');
      assert.equal((await x.session(id)).turnCount, 2);
      assert.equal(prompts().length, 1);
      return;
    }
  }
  await waitFor(async () => {
    const s = await x.session(id);
    return s.warm && s.status === 'idle' && !s.queued && s.turnCount >= 2;
  }, { timeout: 4500, what: 'replacement after proven exit' });
  const final = await x.session(id);
  assert.equal(final.externalSessionId, initial.externalSessionId);
  assert.notEqual(final.acpConnection.pid, initial.acpConnection.pid);
  const history = await x.api('GET', route + '/messages');
  const expected = mode === 'close' ? ['waiting-one'] : ['waiting-one', 'waiting-two'];
  assert.deepEqual(history.filter(m => m.kind === 'user').map(m => m.text), ['already-delivered-1', ...expected]);
  assert.deepEqual(prompts().flatMap(text => text.match(/already-delivered-1|waiting-one|waiting-two/g) ?? []),
    ['already-delivered-1', ...expected]);
  for (const key of expected) {
    const receipt = (await x.api('GET', route + '/delivery/' + key)).receipt;
    assert.equal(receipt.state, 'completed');
    assert.equal(receipt.id, history.find(m => m.clientMessageId === key).queueId);
  }
});

test('a retirement saved before restart holds the queued prompt until the old PID is gone', async t => {
  const x = await setup(t);
  const id = await x.create('completed');
  const first = await x.idle(id);
  await x.h.srv.close();
  const old = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { windowsHide: true });
  t.after(() => old.stdin.end());
  const file = path.join(x.h.dataDir, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  db.acpRetiring = { [id]: old.pid };
  const saved = db.sessions.find(s => s.id === id);
  saved.queue = [{ id: 'q_pending', from: 'user', text: 'only pending', at: Date.now() }];
  saved.queued = 1;
  saved.startRetryAt = Date.now();
  fs.writeFileSync(file, JSON.stringify(db));
  const srv = await startServer({ port: 0, dataDir: x.h.dataDir, configFile: x.h.configFile,
    configOverrides: { defaultAgent: 'pooled', agents: { pooled: profile }, recovery: { autoResume: true }, history: { adopt: false }, mcpServersFrom: null } });
  try {
    const get = async route => (await fetch(srv.url + '/api/' + route, { headers: { 'x-harness-token': srv.token } })).json();
    const current = async () => (await get('state')).sessions.find(s => s.id === id);
    await sleep(600);
    assert.equal((await current()).turnCount, 1);
    assert.equal((await current()).acpConnection.state, 'retiring');
    old.stdin.end();
    await waitFor(async () => { const s = await current(); return s.turnCount === 2 && s.status === 'idle' && !s.queued; });
    assert.equal((await current()).externalSessionId, first.externalSessionId);
    const history = await get('sessions/' + id + '/messages');
    assert.deepEqual(history.filter(m => m.kind === 'user').map(m => m.text), ['completed', 'only pending']);
  } finally { await srv.close(); }
});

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
  const reclaim = await x.api('POST', 'runtime/reclaim-memory', {});
  assert.equal(reclaim.releasedConnections, 0);
  const resources = await x.api('GET', 'runtime/resources');
  assert.equal(resources.workers.used, 0);
  assert.equal(resources.executionQueued, 1);
  assert.deepEqual(resources.acp.find(p => p.provider === 'pooled'), {
    provider: 'pooled', loaded: 1, limit: 1, warm: 1, waiting: 1, occupied: 1, held: { no_session_load: 1 },
  });
  await x.put({ acpMaxLoaded: 2 });
  await x.idle(b);
  assert.equal((await x.session(a)).acpConnection.pid, original.acpConnection.pid);
  assert.equal((await x.api('GET', 'sessions/' + b + '/messages')).filter(m => m.kind === 'user' && m.text === 'queued').length, 1);
  // The process sample can still be cached. Capacity must already be live.
  const current = await x.api('GET', 'runtime/resources');
  const updated = current.acp.find(p => p.provider === 'pooled');
  assert.equal(updated.waiting, undefined);
  assert.equal(updated.limit, 2);
  assert.equal(current.executionQueued, 0);
});

test('a provider wait distinguishes unresolved external work from a free warm process', async t => {
  const x = await setup(t, { acpMaxLoaded: 1 });
  const a = await x.create('one');
  const original = await x.idle(a);
  const dir = path.join(x.h.dataDir, 'integration-receipts');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'b'.repeat(64) + '.pending');
  fs.writeFileSync(file, JSON.stringify({ operation: 'create_pull_request', target: 'fixture-private-target' }));
  const b = await x.create('two');
  await waitFor(async () => (await x.session(b)).acpConnection.waiting);
  assert.equal((await x.api('POST', 'runtime/reclaim-memory', {})).releasedConnections, 0);
  const { acp } = await x.api('GET', 'runtime/resources');
  assert.deepEqual(acp.find(p => p.provider === 'pooled').held, { external_operation: 1 });
  assert.ok(!JSON.stringify(acp).includes('fixture-private-target'));
  assert.equal((await x.session(a)).acpConnection.pid, original.acpConnection.pid);
  fs.unlinkSync(file);
  await x.put({ acpMaxWarm: 0 });
  await x.idle(b);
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

test('a verified replacement can idle out without acknowledging or replaying an older lost receipt', async t => {
  const x = await setup(t, { acpMaxLoaded: 1, acpMaxWarm: 1 });
  const a = await x.create();
  const base = 'sessions/' + a;
  const lost = { text: '#terminated-short', clientMessageId: 'earlier-unknown', deliveryMode: 'steer' };
  const followup = { text: 'next start', clientMessageId: 'verified-followup', deliveryMode: 'steer' };
  const receipt = async input => (await x.api('GET', base + '/delivery/' + input.clientMessageId)).receipt;
  await x.api('POST', base + '/messages', lost);
  await waitFor(async () => (await x.session(a)).acpRecovery?.state === 'required');
  const before = await receipt(lost);
  assert.equal(before.state, 'unknown_delivery');
  await x.api('POST', base + '/messages', followup);
  await x.api('POST', base + '/revive', {});
  await waitFor(async () => (await receipt(followup)).state === 'completed');
  const recovered = await x.idle(a);
  assert.ok(recovered.lastRecovery?.verifiedAt);
  assert.ok(recovered.warm);
  assert.equal(recovered.acpConnection.supportsLoad, true);
  assert.equal((await x.api('POST', 'runtime/reclaim-memory', {})).releasedConnections, 1,
    'an old unconfirmed receipt must not pin the verified, reloadable replacement process');
  await waitFor(async () => (await x.session(a)).acpConnection.state === 'cold');
  const b = await x.create('second workspace');
  await x.idle(b);
  assert.deepEqual(await receipt(lost), before);
  const old = await x.api('POST', base + '/messages', lost);
  assert.deepEqual(old.receipt, before);
  assert.equal((await x.session(a)).turnCount, recovered.turnCount);
  await x.api('POST', base + '/messages', { text: 'after reload', clientMessageId: 'new-after-eviction' });
  await waitFor(async () => (await x.session(a)).turnCount === recovered.turnCount + 1);
  assert.equal((await x.idle(a)).externalSessionId, recovered.externalSessionId);
  const messages = await x.api('GET', base + '/messages');
  for (const item of [lost, followup]) {
    assert.equal(messages.filter(m => m.clientMessageId === item.clientMessageId).length, 1);
  }
  assert.deepEqual(await receipt(lost), before);
});

test('only an exact local receipt of the retired ACP turn can stop holding another process', () => {
  const prior = { id: 'old-provider', turn: 7 };
  const chat = { id: 'chat', externalSessionId: 'new-provider', providerAliases: [prior],
    acpRecovery: { turn: 7, attemptId: 'check' }, lastRecovery: { attemptId: 'check', turn: 8, providerId: 'new-provider', verifiedAt: 555 } };
  const receipt = { clientMessageId: 'direct-message', id: 'old-queue', state: 'unknown_delivery', at: 123 };
  const msg = { kind: 'user', from: 'user', clientMessageId: receipt.clientMessageId, queueId: receipt.id, turn: 7, deliveryState: receipt.state };
  const run = (s = {}, m = {}, r = {}) => {
    const item = { ...receipt, ...r };
    const records = { [deliveryKey(receipt.clientMessageId)]: item };
    detachRetiredReceipts({ ...chat, ...s }, records, [{ ...msg, ...m }]);
    return item;
  };
  const item = run();
  assert.equal(holdsAcpReceipt(item, 'chat', 'new-provider'), false);
  assert.equal(holdsAcpReceipt(item, 'chat', 'old-provider'), true);
  assert.equal(holdsAcpReceipt(item, 'other-chat', 'new-provider'), true);
  assert.deepEqual(deliveryReceipt(item), receipt);
  for (const bad of [
    { lastRecovery: null }, { lastRecovery: { ...chat.lastRecovery, verifiedAt: null } },
    { lastRecovery: { ...chat.lastRecovery, attemptId: 'other' } },
    { lastRecovery: { ...chat.lastRecovery, providerId: 'other' } },
    { lastRecovery: { ...chat.lastRecovery, turn: 7 } }, { providerAliases: [] },
    { providerAliases: [prior, { ...prior, id: 'duplicate' }] },
    { providerAliases: [{ ...prior, id: 'new-provider' }] }, { providerAliases: [{ ...prior, turn: 6 }] },
  ]) assert.deepEqual(run(bad), receipt);
  for (const bad of [
    { clientMessageId: 'bad' }, { queueId: 'another' }, { kind: 'assistant' }, { from: 'harness' },
    { imported: true }, { agentMessage: {} }, { answerTo: 'question' }, { provenance: { sessionId: 'other' } },
    { turn: 6 }, { turn: 8 }, { deliveryState: 'completed' },
  ]) assert.deepEqual(run({}, bad), receipt);
  for (const bad of [{ via: 'mcp' }, { clientMessageId: 'another-message' }, { state: 'cancelled' }, { state: 'completed' }])
    assert.deepEqual(run({}, {}, bad), { ...receipt, ...bad });
  assert.equal(holdsAcpReceipt(receipt, 'chat', 'new-provider'), true);
  assert.equal(holdsAcpReceipt({ ...receipt, retiredAcp: { owner: 'chat' } }, 'chat', 'new-provider'), true);
  const stored = { acpRecovery: null, acpRecoveryCheckpoint: { turn: 7 }, providerAliases: [{ ...prior, retiredAt: 200 }],
    lastRecovery: { ...chat.lastRecovery, startedAt: 300 } };
  assert.deepEqual(run(stored), item);
  for (const bad of [
    { acpRecoveryCheckpoint: undefined }, { providerAliases: [prior] }, { providerAliases: [null] },
    { acpRecovery: { attemptId: 'check' } }, { lastRecovery: { ...stored.lastRecovery, verifiedAt: 'bad' } },
    { providerAliases: [{ ...prior, retiredAt: 400 }] }, { lastRecovery: { ...stored.lastRecovery, startedAt: 600 } },
    { lastRecovery: { ...stored.lastRecovery, turn: 9 } }, { lastRecovery: { ...stored.lastRecovery, attemptId: null } },
  ]) assert.deepEqual(run({ ...stored, ...bad }), receipt);
});

test('a verified replacement can give the only slot to another chat without a manual reclaim', async t => {
  const x = await setup(t, { acpMaxLoaded: 1, acpMaxWarm: 1 });
  const a = await x.create();
  const base = 'sessions/' + a;
  const lost = { text: '#terminated-short', clientMessageId: 'historical-unknown' };
  await x.api('POST', base + '/messages', lost);
  await waitFor(async () => (await x.session(a)).acpRecovery?.state === 'required');
  await x.api('POST', base + '/revive', {});
  const verified = await x.idle(a);
  assert.ok(verified.lastRecovery?.verifiedAt);
  const b = await x.create('second workspace');
  assert.equal((await x.idle(b)).turnCount, 1);
  assert.equal((await x.session(a)).acpConnection.state, 'cold');
  assert.equal((await x.api('GET', base + '/delivery/' + lost.clientMessageId)).receipt.state, 'unknown_delivery');
  assert.equal((await x.session(a)).turnCount, verified.turnCount);
});

test('a failed replacement keeps the blocked queue and an unaltered uncertain receipt', async t => {
  const x = await setup(t, { acpMaxLoaded: 1 });
  const base = 'sessions/' + await x.create();
  const lost = { text: '#terminated #recoveryfail', clientMessageId: 'failed-replacement' };
  await x.api('POST', base + '/messages', lost);
  const state = async () => (await x.state()).find(s => base === 'sessions/' + s.id);
  await waitFor(async () => (await state()).acpRecovery?.state === 'required');
  await x.api('POST', base + '/messages', { text: 'must stay queued', clientMessageId: 'pending-recovery' });
  await x.api('POST', base + '/revive', {});
  await waitFor(async () => (await state()).acpRecovery?.state === 'exhausted');
  x.h.srv.flush();
  const disk = JSON.parse(fs.readFileSync(path.join(x.h.dataDir, 'db.json'), 'utf8'));
  const session = await state();
  const records = disk.deliveryBySession[session.id];
  assert.equal(session.queue.length, 1);
  assert.equal(records[deliveryKey(lost.clientMessageId)].state, 'unknown_delivery');
  assert.equal(records[deliveryKey(lost.clientMessageId)].retiredAcp, undefined);
  assert.equal(records[deliveryKey('pending-recovery')].state, 'queued');
});

test('a chat verified before the upgrade releases the exact loaded replacement after a restart', async t => {
  const cfg = { ...profile, acpMaxLoaded: 1, acpMaxWarm: 1 };
  const x = await setup(t, cfg);
  const a = await x.create();
  const base = 'sessions/' + a;
  const lost = { text: '#terminated-short', clientMessageId: 'earlier-runtime-receipt' };
  const endpoint = base + '/delivery/' + lost.clientMessageId;
  await x.api('POST', base + '/messages', lost);
  await waitFor(async () => (await x.session(a)).acpRecovery?.state === 'required');
  await x.api('POST', base + '/revive', {});
  const verified = await x.idle(a);
  const original = (await x.api('GET', endpoint)).receipt;
  assert.equal(original.state, 'unknown_delivery');
  await x.h.srv.close();
  // Older runtimes persisted the retired session, checkpoint, and verification,
  // but no association between the receipt and the retired process.
  const file = path.join(x.h.dataDir, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete db.deliveryBySession[a][deliveryKey(lost.clientMessageId)].retiredAcp;
  fs.writeFileSync(file, JSON.stringify(db));
  const srv = await startServer({ port: 0, dataDir: x.h.dataDir, configFile: x.h.configFile,
    configOverrides: { defaultAgent: 'pooled', agents: { pooled: cfg }, history: { adopt: false }, mcpServersFrom: null } });
  try {
    async function api(route, input) {
      const res = await fetch(srv.url + '/api/' + route, {
        method: input ? 'POST' : 'GET', headers: { 'x-harness-token': srv.token, 'content-type': 'application/json' },
        body: JSON.stringify(input), signal: AbortSignal.timeout(10000),
      });
      assert.equal(res.status, 200);
      return res.json();
    }
    await api(base + '/messages', { text: 'continue after upgrade', clientMessageId: 'new-after-upgrade' });
    const updated = await waitFor(async () => {
      const s = (await api('state')).sessions.find(row => row.id === a);
      return s.turnCount === verified.turnCount + 1 && s.warm && s.status === 'idle' && !s.turnClosing && s;
    });
    assert.equal(updated.externalSessionId, verified.externalSessionId);
    assert.equal((await api('runtime/reclaim-memory', {})).releasedConnections, 1);
    assert.deepEqual((await api(endpoint)).receipt, original);
    assert.equal((await api(base + '/messages')).filter(m => m.clientMessageId === lost.clientMessageId).length, 1);
  } finally { await srv.close(); }
});
