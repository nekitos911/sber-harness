import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runMutation } from '../server/integrations/mutations.js';
import { startServer } from '../server/index.js';
import { createRuntimeControl } from '../server/runtime-control.js';
import { createStore } from '../server/store.js';
import { startTestServer, tmpDir, rmrf, waitFor } from './helpers.js';

function fixture(t, { probes = true } = {}) {
  const dataDir = tmpDir();
  const db = { sessions: [], notifications: [], orchestrationPlans: {} };
  const effects = [];
  const active = [];
  const execution = { activeOperations: 0, executionQueued: 0 };
  const activity = { dirty: false, background: false };
  const store = { db, checkpoint: () => effects.push('checkpoint') };
  if (probes) store.hasPendingWrites = () => activity.dirty;
  const runtime = createRuntimeControl({
    store, config: { dataDir },
    sessions: { activeRuntimeSessions: () => active, executionStats: () => execution,
      pauseExecution: paused => effects.push(['pause', paused]) },
    hasUpdateActivity: probes ? () => activity.background : undefined,
    getUrl: () => 'http://127.0.0.1:4777', shutdown: async () => { effects.push('shutdown'); },
  });
  const handlers = new Map();
  runtime.register((method, path, handler) => handlers.set(method + ' ' + path, handler));
  const req = { socket: { remoteAddress: '127.0.0.1' }, headers: {} };
  const call = (action, body, request = req) => handlers.get('POST /api/runtime/' + action)({
    req: request, body: { instanceId: runtime.identity().instanceId, ...body },
  });
  const status = () => handlers.get('GET /api/runtime/status')({ req, query: {} });
  t.after(() => { runtime.close(); rmrf(dataDir); });
  return { db, effects, active, execution, activity, call, status, runtime, req };
}

test('an update identifies the open terminals, never closes them and succeeds after their exit', t => {
  const f = fixture(t);
  f.db.sessions.push({ id: 'one', kind: 'terminal', status: 'idle', pid: 33, command: 'secret' },
    { id: 'two', kind: 'terminal', status: 'running', pid: 45 },
    { id: 'past', kind: 'terminal', status: 'exited' });
  f.active.push('one', 'two');
  const update = () => f.call('shutdown', { forUpdate: true });
  assert.deepEqual(f.status().activeTerminals, [{ id: 'one', pid: 33 }, { id: 'two', pid: 45 }]);
  assert.throws(update, { status: 409, message: /2.*Ресурсы.*Терминалы/ });
  assert.deepEqual(f.effects, []);
  f.active.length = 0;
  f.db.sessions[1].status = 'exited';
  assert.deepEqual(f.status().activeTerminals, []);
  assert.equal(update().mode, 'shutting_down');
});

test('update handoff refuses work and invalid options without changing runtime state', async t => {
  const f = fixture(t);
  const update = body => f.call('shutdown', { forUpdate: true, ...body });
  assert.throws(() => update({ instanceId: 'stale' }), { status: 409 });
  for (const body of [{ stopActive: true }, { stopActive: false }, { confirmed: true }, { confirmed: false }]) {
    assert.throws(() => update(body), { status: 400 });
  }
  assert.throws(() => f.call('shutdown', { forUpdate: 'true' }), { status: 400 });
  assert.throws(() => f.call('drain', { forUpdate: true }), { status: 400 });
  assert.throws(() => f.call('shutdown', { forUpdate: true }, { ...f.req, harnessActor: 'agent' }), { status: 403 });
  assert.throws(() => f.call('shutdown', { forUpdate: true }, { socket: { remoteAddress: '192.0.2.1' } }), { status: 403 });
  for (const fields of [
    { status: 'running' }, { kind: 'terminal', status: 'running' }, { waitingFor: 'permission' },
    { pendingQuestion: {} }, { openQuestionCount: 1 }, { queue: [{}] }, { bgShells: [{}] },
    { startRetryAt: 1 }, { revive: { due: 1 } }, { interrupted: { reason: 'crash' } },
    { acpRecovery: { state: 'running', reason: 'unknown_delivery' } },
    { acpRecovery: { state: 'required', reason: 'unknown_delivery', resumePreparing: true } },
  ]) {
    f.db.sessions = [{ id: 's1', ...fields }];
    assert.throws(() => update(), { status: 409 }, JSON.stringify(fields));
  }
  f.db.sessions = [];
  f.db.headlessInFlight = { s1: { stage: 'dispatching' } };
  assert.throws(() => update(), { status: 409 });
  delete f.db.headlessInFlight;
  f.db.sessions = [{ id: 's1', status: 'idle' }];
  f.db.sddCycles = { s1: { cycle: 'pending', phase: 'author', notice: { stage: 'review', text: 'Continue' } } };
  assert.throws(() => update(), { status: 409 });
  delete f.db.sddCycles;
  f.db.sessions = [];
  f.db.sessions = [{ id: 'owner', status: 'idle' }];
  f.db.orchestrationPlans.pending = { owner: 'owner', nodes: [{ id: 'ready', state: 'pending', dependencies: [] }] };
  assert.throws(() => update(), { status: 409 });
  f.db.orchestrationPlans.pending.nodes[0].state = 'dispatching';
  assert.throws(() => update(), { status: 409 });
  delete f.db.orchestrationPlans.pending;
  f.db.sessions = [];
  for (const key of ['activeOperations', 'executionQueued']) {
    f.execution[key] = 1;
    assert.throws(() => update(), { status: 409 });
    f.execution[key] = 0;
  }
  for (const key of ['dirty', 'background']) {
    f.activity[key] = true;
    assert.throws(() => update(), { status: 409 });
    f.activity[key] = false;
  }
  await setImmediate();
  assert.deepEqual(f.effects, []);
  assert.equal(f.status().mode, 'running');
});

test('update handoff keeps old unknown delivery and rejects a new upload after acceptance', async t => {
  const f = fixture(t);
  f.db.sessions.push({ id: 's1', status: 'idle', startBlocked: 'reconciliation',
    interrupted: { reason: 'unknown_result' }, queue: [{ id: 'waiting-for-reconciliation' }],
    acpRecovery: { state: 'required', reason: 'unknown_delivery', idleTimeout: true } });
  f.db.deliveryBySession = { s1: { prior: { state: 'unknown_delivery' } } };
  f.db.orchestrationPlans.history = { settledAt: 1, nodes: [] };
  f.db.orchestrationPlans.blocked = { owner: 's1', nodes: [
    { id: 'unknown', state: 'blocked', unknown: true },
    ...Array.from({ length: 16 }, (_, id) => ({ id, state: 'pending', dependencies: ['unknown'] })),
  ] };
  f.db.sddCycles = { s1: { phase: 'author' } };
  f.db.nativeWorkflows = { s1: { phase: 'blocked' } };
  const config = { dataDir: f.status().dataDir };
  const submitted = Promise.withResolvers();
  const mutation = runMutation(config, ['synthetic'], () => submitted.promise);
  assert.equal(f.status().active, 1);
  assert.throws(() => f.call('shutdown', { forUpdate: true }), { status: 409 });
  submitted.reject(new Error('unknown outcome'));
  await assert.rejects(mutation, /unknown outcome/);
  const receipts = path.join(config.dataDir, 'integration-receipts');
  const [receipt] = fs.readdirSync(receipts);
  const priorReceipt = fs.readFileSync(path.join(receipts, receipt), 'utf8');
  const saved = structuredClone(f.db);
  const upload = call => f.runtime.run('/api/sessions/s1/attachments', 'POST', f.req, undefined, call);
  const pending = Promise.withResolvers();
  const uploading = upload(() => pending.promise);
  assert.equal(f.status().active, 1);
  assert.throws(() => f.call('shutdown', { forUpdate: true }), { status: 409 });
  assert.throws(() => f.call('shutdown'), { status: 409 });
  pending.reject(new Error('aborted upload'));
  await assert.rejects(uploading, /aborted upload/);
  assert.equal(f.status().active, 0);
  assert.equal(f.status().unknown, 2);
  assert.equal(f.status().waitingTasks, 16);
  assert.equal(f.status().updateHandoff, true);
  assert.equal(f.call('shutdown', { forUpdate: true }).mode, 'shutting_down');
  await assert.rejects(upload(() => assert.fail('upload began during handoff')), { status: 409 });
  await setImmediate();
  assert.deepEqual(f.db, saved);
  assert.equal(fs.readFileSync(path.join(receipts, receipt), 'utf8'), priorReceipt);
  assert.deepEqual(f.effects, ['checkpoint', ['pause', true], 'shutdown']);
});

test('ordinary drain waits for a started upload and continues to reject new writes', async t => {
  const f = fixture(t);
  const upload = call => f.runtime.run('/api/sessions/s1/attachments', 'POST', f.req, undefined, call);
  const pending = Promise.withResolvers();
  const uploading = upload(() => pending.promise);
  assert.equal(f.call('drain').mode, 'draining');
  await assert.rejects(upload(() => assert.fail('upload began during drain')), { status: 409 });
  assert.throws(() => f.call('shutdown', { forUpdate: true }), { status: 409 });
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.equal(f.status().mode, 'draining');
  assert.equal(f.status().active, 1);
  assert.equal(f.call('cancel-drain').mode, 'running');
  pending.resolve('saved');
  assert.equal(await uploading, 'saved');
  assert.equal(f.call('shutdown').mode, 'shutting_down');
  await setImmediate();
  assert.deepEqual(f.effects, [['pause', false], ['pause', false], 'checkpoint', ['pause', true], 'shutdown']);
});

test('update handoff waits for asynchronous handlers and requires idle probes', async t => {
  const f = fixture(t);
  const pending = Promise.withResolvers();
  const read = f.runtime.run('/api/prs', 'GET', f.req, {}, () => pending.promise);
  assert.equal(f.status().active, 0);
  assert.throws(() => f.call('shutdown', { forUpdate: true }), { status: 409 });
  pending.resolve();
  await read;
  const input = Promise.withResolvers();
  const write = f.runtime.run('/api/sessions/s1/messages', 'POST', f.req, {}, () => input.promise);
  assert.equal(f.status().active, 1);
  assert.throws(() => f.call('shutdown', { forUpdate: true }), { status: 409 });
  input.resolve();
  await write;
  assert.deepEqual(f.effects, []);
  const unavailable = fixture(t, { probes: false });
  assert.equal(unavailable.status().updateHandoff, false);
  assert.throws(() => unavailable.call('shutdown', { forUpdate: true }), { status: 409 });
  assert.deepEqual(unavailable.effects, []);
  assert.equal(unavailable.call('shutdown').mode, 'shutting_down');
});

test('mock Runtime waits for partial JSON and uploads and releases aborted requests', async t => {
  const stopped = Promise.withResolvers();
  const h = await startTestServer({}, { onRuntimeShutdown: stopped.resolve });
  t.after(() => h.close());
  const status = async () => (await h.api('GET', '/api/runtime/status')).body;
  const { instanceId, updateHandoff } = await status();
  assert.equal(updateHandoff, true);
  const update = () => h.api('POST', '/api/runtime/shutdown', { instanceId, forUpdate: true });
  const chat = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: h.dataDir });
  assert.equal(chat.status, 200);

  for (const [route, type, part] of [
    ['/api/runtime/pause', 'application/json', '{'],
    [`/api/sessions/${chat.body.id}/attachments?name=example.txt`, 'application/octet-stream', 'partial'],
  ]) {
    const started = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const req = http.request(h.srv.url + route, { method: 'POST', headers: {
      'x-harness-token': h.srv.token, 'content-type': type, 'expect': '100-continue',
    } });
    t.after(() => req.destroy());
    req.once('continue', started.resolve);
    req.once('response', res => { res.resume(); started.reject(new Error(`Unexpected HTTP ${res.statusCode}`)); });
    req.once('error', started.reject);
    req.once('close', closed.resolve);
    req.write(part);
    await started.promise;
    const refusal = await update();
    assert.equal(refusal.status, 409);
    assert.match(refusal.body.error, /активные операции/);
    req.destroy();
    await closed.promise;
  }
  const response = await waitFor(async () => {
    const result = await update();
    if (result.status === 409 && /сохранение данных|активные операции/.test(result.body.error)) return false;
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result;
  }, { timeout: 5000, what: 'mock Runtime update handoff' });
  assert.equal(response.body.mode, 'shutting_down');
  await Promise.race([stopped.promise, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('Mock Runtime did not shut down')), 5000);
    timer.unref();
  })]);
  assert.equal(fs.existsSync(path.join(h.dataDir, 'server.json')), false);
});

test('mock Runtime updates and restarts with historical unknown outcomes and blocked plan nodes', { timeout: 15000 }, async t => {
  const dataDir = tmpDir();
  let runtime;
  t.after(async () => { await runtime?.close(); rmrf(dataDir); });
  const configFile = path.join(dataDir, 'mock-config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    defaultAgent: 'mock', agents: { mock: { launcher: 'mock', modelsDiscovery: null } },
    history: { adopt: false }, recovery: { autoResume: false },
  }));
  const store = createStore(dataDir);
  const receipts = {};
  const message = { id: 'message', kind: 'user', text: 'Synthetic historical input', deliveryState: 'unknown_delivery', turn: 1 };
  const nodes = [
    { id: 'unknown', state: 'blocked', unknown: true, dependencies: [] },
    ...Array.from({ length: 16 }, (_, index) => ({ id: `waiting-${index}`, state: 'pending', dependencies: ['unknown'] })),
  ];
  try {
    for (let i = 0; i < 16; i++) {
      const id = `s_history${i}`;
      store.db.sessions.push({ id, kind: 'chat', agent: 'mock', cwd: dataDir,
        status: 'error', turnCount: 1, queue: [], interrupted: { at: 1, reason: 'unknown_result' } });
      receipts[id] = { prior: { state: 'unknown_delivery' } };
      store.putMessage(id, message);
    }
    store.db.deliveryBySession = receipts;
    store.db.orchestrationPlans = { history: { id: 'history', owner: 'absent', revision: 1, nodes } };
    store.db.sddCycles = { s_history0: { phase: 'author', cycle: 'manual' } };
    store.commitDb();
  } finally { store.close(); }
  await assert.rejects(runMutation({ dataDir }, ['synthetic'], () => { throw new Error('unknown outcome'); }), /unknown outcome/);
  const dir = path.join(dataDir, 'integration-receipts');
  const receipt = path.join(dir, fs.readdirSync(dir)[0]);
  const savedReceipt = fs.readFileSync(receipt, 'utf8');
  const transcript = path.join(dataDir, 'transcripts', 's_history0.json');
  const savedTranscript = fs.readFileSync(transcript, 'utf8');

  const stopped = Promise.withResolvers();
  runtime = await startServer({ dataDir, configFile, port: 0, onRuntimeShutdown: stopped.resolve });
  const api = async (route, body) => {
    const res = await fetch(runtime.url + '/api/runtime/' + route, {
      headers: { 'x-harness-token': runtime.token, 'content-type': 'application/json' },
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), signal: AbortSignal.timeout(3000),
    });
    return { status: res.status, data: await res.json() };
  };
  const idle = (await api('status')).data;
  assert.equal(idle.updateHandoff, true);
  assert.equal(idle.active, 0);
  assert.equal(idle.unknown, 17);
  assert.equal(idle.waitingTasks, 16);
  const result = await waitFor(async () => {
    const response = await api('shutdown', { instanceId: idle.instanceId, forUpdate: true });
    if (response.status === 409 && /сохранение данных/.test(response.data.error)) return false;
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return response.data;
  }, { timeout: 5000 });
  assert.equal(result.mode, 'shutting_down');
  await stopped.promise;
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
  assert.deepEqual(saved.deliveryBySession, receipts);
  assert.deepEqual(saved.orchestrationPlans.history.nodes.map(({ state }) => state), nodes.map(({ state }) => state));
  assert.deepEqual(saved.sddCycles.s_history0, { phase: 'author', cycle: 'manual' });
  assert.equal(fs.readFileSync(receipt, 'utf8'), savedReceipt);
  assert.equal(fs.readFileSync(transcript, 'utf8'), savedTranscript);

  runtime = await startServer({ dataDir, configFile, port: 0 });
  const restarted = (await api('status')).data;
  assert.equal(restarted.active, 0);
  assert.equal(restarted.unknown, 17);
  assert.equal(restarted.waitingTasks, 16);
});
