import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createSessions } from '../server/sessions.js';
import { createStore } from '../server/store.js';
import { loadConfig } from '../server/config.js';
import { createWorkRouting } from '../server/work-routing.js';
import { registerSessionRoutes } from '../server/session-routes.js';
import { tmpDir, rmrf, waitFor } from './helpers.js';

const peer = fileURLToPath(new URL('./fixtures/stop-receipt-peer.mjs', import.meta.url));
const original = { text: 'ORIGINAL-STOP-FIXTURE', clientMessageId: 'original-stop', deliveryMode: 'queue' };
const next = { text: 'NEXT-STOP-FIXTURE', clientMessageId: 'queued-stop', deliveryMode: 'queue' };

async function fixture(t, transport, mode) {
  const root = tmpDir('stop-receipt-');
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(cwd);
  const log = path.join(root, 'calls');
  const marker = path.join(cwd, 'marker.txt');
  const dataDir = path.join(root, 'data');
  const configFile = path.join(root, 'harness.config.json');
  const command = path.join(root, 'fixture.cmd');
  fs.writeFileSync(configFile, '{}');
  fs.writeFileSync(command, 'set GIGACODE_PACKAGE_IDENTITY=' + 'a'.repeat(64) + '\n');
  const config = loadConfig({ root, configFile, dataDir, overrides: {
    defaultAgent: 'fixture', mcpServersFrom: null, history: { adopt: false }, recovery: { autoResume: true },
    agents: { fixture: { launcher: 'gigacode', transport, command, node: process.execPath, cliEntry: peer,
      modelsDiscovery: null, userHooks: false, isolatedHome: true,
      env: { STOP_FIXTURE_MODE: mode, STOP_FIXTURE_LOG: log, STOP_FIXTURE_MARKER: marker },
    } },
  } });
  const workspace = { id: 'fixture-root', kind: 'root', name: 'fixture', path: cwd };
  const bus = { send() {} };
  let store, sessions, routing, handlers, target;
  function open() {
    store = createStore(dataDir);
    if (!store.db.workspaces.length) store.db.workspaces.push(workspace);
    sessions = createSessions({ store, config, bus, getUrl: () => '', issueAgentToken: () => 'fixture' });
    routing = createWorkRouting({ store, sessions, config });
    handlers = new Map();
    registerSessionRoutes({ route: (verb, url, fn) => handlers.set(verb + ' ' + url, fn),
      config, db: store.db, sessions, routing, bus, intake: {} });
  }
  open();
  t.after(async () => {
    if (target && sessions.isRunning(target.id)) {
      sessions.stop(target.id);
      await waitFor(() => !sessions.isRunning(target.id), { what: 'fixture stopped' });
    }
    await sessions.close();
    store.close();
    rmrf(root);
  });
  const source = await sessions.create({ cwd, workspaceId: workspace.id });
  const admitted = await routing.open(workspace, original.text, { startTask: async ({ send }) => {
    store.db.tasks.push({ id: 'fixture-task', title: 'Synthetic task', status: 'todo' });
    target = await sessions.create({ cwd, workspaceId: workspace.id, taskId: 'fixture-task' });
    send(target);
    return { session: target };
  } }, {}, source, { sourceId: source.id, clientMessageId: original.clientMessageId, requestText: original.text });
  assert.equal(admitted.session.id, target.id);
  const request = (route, id, clientMessageId = original.clientMessageId, query = {}) =>
    handlers.get(route)({ params: { id, clientMessageId }, query });
  const history = () => request('GET /api/sessions/:id/messages', target.id);
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  return {
    target, marker, calls, history,
    get sessions() { return sessions; },
    get store() { return store; },
    state: () => sessions.get(target.id),
    tool: id => history().findLast(m => m.tool?.id === id)?.tool,
    stop: () => sessions.stop(target.id, { byUser: true }),
    read: (id = target.id, inputId) => request('GET /api/sessions/:id/delivery/:clientMessageId', id, inputId),
    source: source.id,
    async restart() {
      await sessions.close();
      store.close();
      open();
      await sessions.resumeRuns();
    },
  };
}

for (const [transport, mode, operationStatus, needsReview] of [
  ['headless', 'completed-read', 'ok', false],
  ['headless', 'mcp-write', 'running', true],
  ['headless', 'shell-write', 'running', true],
  ['headless', 'unconfirmed-write', 'ok', true],
  ['headless', 'completed-write', 'ok', false],
  ['acp', 'running-read', 'running', false],
  ['acp', 'shell-write', 'running', true],
]) test(`${transport} Stop after activity with ${mode}`, async t => {
  const f = await fixture(t, transport, mode);
  const sid = f.target.id;
  await waitFor(() => f.tool('operation')?.status === operationStatus, { what: 'tool activity' });
  const before = f.read(f.source);
  assert.equal(before.routingStatus, 'routed');
  assert.equal(before.sessionId, sid);
  assert.equal(before.receipt.state, 'cli_activity');
  assert.equal(before.receipt.turnOutcome, undefined);
  assert.equal(f.tool('search-b').status, 'ok');
  f.stop();
  // Send during cancellation, when a later turn could otherwise start as soon as Stop settles.
  if (needsReview) assert.equal(f.sessions.deliver(sid, next).receipt.state, 'queued');
  await waitFor(() => f.state().status === 'stopped' && !f.state().stopping && !f.sessions.isRunning(sid),
    { what: 'turn stopped' });
  const expected = { ...before.receipt, state: 'unknown_delivery', turnOutcome: 'stopped_by_user' };
  function assertOriginal() {
    assert.deepEqual(f.read(f.source).receipt, expected);
    assert.deepEqual(f.read().receipt, expected);
    const matches = f.history().filter(m => m.clientMessageId === original.clientMessageId);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].queueId, expected.id);
    assert.equal(matches[0].deliveryState, expected.state);
    assert.equal(matches[0].turnOutcome, expected.turnOutcome);
    assert.equal(f.history().filter(m => m.turnOutcome === expected.turnOutcome).length, 1);
    assert.equal(f.sessions.readDelivery(sid, original.clientMessageId, 'stale-route-key'), null);
  }
  assertOriginal();
  assert.equal(f.calls(), 'original\n');
  assert.equal(f.state().interrupted?.reason, needsReview ? 'unknown_result' : undefined);
  await f.restart();
  assertOriginal();
  assert.equal(f.state().status, 'stopped');
  assert.equal(f.state().interrupted?.reason, needsReview ? 'unknown_result' : undefined);
  if (needsReview) {
    assert.equal(f.read(sid, next.clientMessageId).receipt.state, 'queued');
    assert.throws(() => f.sessions.sendQueue(sid), { status: 409 });
    assert.throws(() => f.sessions.sendQueue(sid, { targetId: expected.id, expectedTurn: 1 }), { status: 409 });
    assert.deepEqual(f.sessions.recoveryResume([sid]).resumed, [sid]);
    await waitFor(() => f.tool('inspection')?.status === 'ok' && !f.sessions.isRunning(sid), { what: 'read-only inspection' });
    assert.equal(f.state().startBlocked, 'reconciliation');
    assert.equal(f.state().investigationOnly, true);
    assert.equal(f.calls(), 'original\ninspection\n');
    const revision = f.sessions.view(f.state()).reconciliationRevision;
    assert.throws(() => f.sessions.confirmReconciliation(sid, 'stale'), { status: 409 });
    f.sessions.confirmReconciliation(sid, revision);
    assert.throws(() => f.sessions.confirmReconciliation(sid, revision), { status: 409 });
    await waitFor(() => f.read(sid, next.clientMessageId).receipt.state === 'completed' && !f.sessions.isRunning(sid),
      { what: 'queued message settled' });
    assert.equal(f.read(sid, next.clientMessageId).receipt.turnOutcome, undefined);
    assert.equal(f.calls(), 'original\ninspection\nnext\n');
    assert.equal(fs.readFileSync(f.marker, 'utf8'), 'effect\n');
    await f.restart();
    assertOriginal();
    assert.equal(f.state().interrupted ?? null, null);
    assert.equal(f.state().startBlocked ?? null, null);
  }
});

test('Stop settles the same headless receipt after reattaching the running process', async t => {
  const f = await fixture(t, 'headless', 'shell-write');
  await waitFor(() => f.tool('operation')?.status === 'running');
  const pid = f.state().pid;
  assert.ok(pid);
  await f.restart();
  assert.equal(f.state().pid, pid);
  assert.equal(f.sessions.isRunning(f.target.id), true);
  f.stop();
  await waitFor(() => !f.sessions.isRunning(f.target.id));
  assert.equal(f.read(f.source).receipt.turnOutcome, 'stopped_by_user');
  assert.equal(f.history().find(m => m.clientMessageId === original.clientMessageId).turnOutcome, 'stopped_by_user');
  assert.equal(f.state().interrupted?.reason, 'unknown_result');
  assert.equal(f.calls(), 'original\n');
});

test('withdrawing the only input sent during ACP Stop does not wake earlier queued work', async t => {
  const f = await fixture(t, 'acp', 'running-read');
  const sid = f.target.id;
  await waitFor(() => f.tool('operation')?.status === 'running');
  const pending = f.sessions.deliver(sid, next).receipt;
  f.stop();
  const late = { text: 'Withdraw this correction', clientMessageId: 'late-during-stop', deliveryMode: 'steer' };
  const sent = f.sessions.deliver(sid, late);
  assert.equal(sent.wait, 'stop');
  f.sessions.unqueue(sid, sent.receipt.id);
  assert.equal(f.sessions.deliver(sid, late).receipt.state, 'cancelled');
  await waitFor(() => !f.sessions.isRunning(sid));
  assert.equal(f.sessions.executionQueued(sid), false);
  assert.equal(f.calls(), 'original\n');
  assert.equal(f.state().status, 'stopped');
  assert.deepEqual(f.read(sid, next.clientMessageId).receipt, pending);
  await f.restart();
  assert.equal(f.state().status, 'stopped');
  assert.deepEqual(f.read(sid, next.clientMessageId).receipt, pending);
  assert.equal(f.read(sid, late.clientMessageId).receipt.state, 'cancelled');
});

test('a remaining input sent during ACP Stop still starts once after cancellation', async t => {
  const f = await fixture(t, 'acp', 'running-read');
  const sid = f.target.id;
  await waitFor(() => f.tool('operation')?.status === 'running');
  f.stop();
  const keep = { ...next, deliveryMode: 'steer' };
  const pending = f.sessions.deliver(sid, keep);
  assert.equal(pending.wait, 'stop');
  const remove = f.sessions.deliver(sid, { text: 'Withdraw this one', clientMessageId: 'other-during-stop' });
  f.sessions.cancelDelivery(sid, remove.receipt.clientMessageId);
  await waitFor(() => !f.sessions.isRunning(sid) && f.read(sid, keep.clientMessageId).receipt.state === 'completed',
    { what: 'the remaining correction to finish' });
  const done = f.sessions.deliver(sid, keep).receipt;
  assert.equal(done.id, pending.receipt.id);
  assert.equal(done.state, 'completed');
  assert.equal(f.calls(), 'original\nnext\n');
  assert.equal(f.history().filter(m => m.clientMessageId === keep.clientMessageId).length, 1);
});

test('Stop before ACP dispatch keeps the same input queued across a cold restart', async t => {
  const f = await fixture(t, 'acp', 'before-send');
  await waitFor(() => f.calls() === 'initializing\n');
  const before = f.read();
  f.stop();
  await waitFor(() => !f.sessions.isRunning(f.target.id));
  const queued = f.read();
  assert.equal(queued.receipt.id, before.receipt.id);
  assert.equal(queued.receipt.state, 'queued');
  assert.equal(queued.receipt.turnOutcome, undefined);
  await f.restart();
  assert.equal(f.state().status, 'stopped');
  assert.equal(f.state().queue.length, 1);
  assert.deepEqual(f.read().receipt, queued.receipt);
  assert.equal(f.history().some(m => m.turnOutcome !== undefined), false);
  assert.equal(f.calls(), 'initializing\n');
});

for (const [transport, mode, reason] of [
  ['acp', 'silent', 'no CLI activity'],
  ['headless', 'completed-read', 'shutdown'],
  ['headless', 'completed-read', 'internal stop'],
]) test(`${transport} leaves stop outcome absent for ${reason}`, async t => {
    const f = await fixture(t, transport, mode);
    await waitFor(() => f.calls() === 'original\n' && (mode === 'silent' || f.tool('operation')?.status === 'ok'));
    if (mode === 'silent') f.stop();
    else f.sessions.stop(f.target.id, { shutdown: reason === 'shutdown' });
    await waitFor(() => !f.sessions.isRunning(f.target.id));
    assert.equal(f.read(f.source).receipt.state, 'unknown_delivery');
    assert.equal(f.read().receipt.turnOutcome, undefined);
    assert.equal(f.history().some(m => m.turnOutcome !== undefined), false);
  });
