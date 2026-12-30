import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSessions, promptOf } from '../server/sessions.js';
import { registerSessionRoutes } from '../server/session-routes.js';
import { createStore } from '../server/store.js';

const item = (id, patch) => ({ id, from: 'user', text: id, clientMessageId: 'client-' + id, at: 1, ...patch });
const ids = s => s.queue.map(q => q.id);
function setup(t, queue) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-reorder-'));
  const store = createStore(dataDir);
  const events = [];
  const bus = { send: event => events.push(structuredClone(event)) };
  const config = { agents: { mock: { launcher: 'mock' } } };
  const sessions = createSessions({ store, config, bus });
  const s = { id: 's', kind: 'chat', agent: 'mock', cwd: dataDir, status: 'idle', turnCount: 7, queue, queued: queue.length };
  store.db.sessions.push(s);
  store.commitDb();
  let post;
  registerSessionRoutes({ sessions, config, bus, db: store.db, intake: {}, route(method, url, fn) {
    if (method === 'POST' && url === '/api/sessions/:id/queue/reorder') post = fn;
  } });
  const request = (id, targetId) => ({ id, targetId, expectedTurn: s.turnCount, expectedIds: ids(s) });
  const move = body => post({ params: { id: s.id }, body });
  const close = async () => { await sessions.close(); store.close(); };
  t.after(async () => { await close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return { s, sessions, events, store, move, request, close, dataDir };
}

test('reorder commits before response, keeps payloads, survives restart and never starts a turn', async t => {
  const urgent = item('c', { displayText: 'short', executionText: 'full', requestText: 'original' });
  const { s, move, request, events, dataDir, close } = setup(t, [item('a'), item('b'), urgent]);
  const result = move(request('c', 'a'));
  assert.deepEqual(ids(result), ['c', 'a', 'b']);
  assert.equal(s.queue[0], urgent);
  assert.deepEqual([s.turnCount, s.status, s.queued], [7, 'idle', 3]);
  assert.deepEqual(events.map(e => e.t), ['session']);
  assert.deepEqual(ids(events[0].session), ids(s));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8')).sessions[0].queue, s.queue);
  await close();
  const reopened = createStore(dataDir);
  try { assert.deepEqual(reopened.db.sessions[0].queue, s.queue); }
  finally { reopened.close(); }
});

test('stale drag after another move, append, dequeue or turn change cannot restore old items', t => {
  const { s, request, move } = setup(t, [item('a'), item('b'), item('c')]);
  const stale = request('c', 'a');
  move(request('a', 'b'));
  assert.throws(() => move(stale), { status: 409 });
  for (const change of [() => s.queue.push(item('d')), () => s.queue.shift(), () => s.turnCount++]) {
    const body = request('a', 'c');
    change();
    const before = structuredClone(s.queue);
    assert.throws(() => move(body), { status: 409 });
    assert.deepEqual(s.queue, before);
  }
  assert.throws(() => move({ ...stale, expectedIds: ['a', 'a', 'c'] }), { status: 400 });
});

test('storage error rolls back order and publishes nothing', t => {
  const { s, request, move, events, store } = setup(t, [item('a'), item('b')]);
  const original = s.queue;
  t.mock.method(store, 'commitDb', () => { throw new Error('disk full'); });
  assert.throws(() => move(request('a', 'b')), { status: 503 });
  assert.equal(s.queue, original);
  assert.equal(events.length, 0);
});

test('выбор отдельного сообщения не обходит восстановление и откатывается при ошибке записи', t => {
  const { s, sessions, events, store } = setup(t, [item('a'), item('b'), item('c')]);
  const send = () => sessions.sendQueue(s.id, { targetId: 'b', expectedTurn: 7 });
  const before = structuredClone(s.queue);
  for (const [field, value] of [['acpRecovery', { state: 'required' }], ['interrupted', { reason: 'unknown_result' }],
    ['startBlocked', 'reconciliation'], ['waitingFor', 'permission'], ['waitingFor', 'answer']]) {
    s[field] = value;
    assert.throws(send, { status: 409 });
    delete s[field];
    assert.deepEqual(s.queue, before);
  }
  t.mock.method(store, 'commitDb', () => { throw new Error('disk full'); });
  assert.throws(send, { status: 503 });
  assert.deepEqual(s.queue, before);
  assert.equal(events.length, 0);
});

test('no move through system, agent, recovery, command or reserved input', t => {
  const barrier = item('fixed');
  const { s, move, request } = setup(t, [item('a'), barrier, item('b')]);
  for (const patch of [{ from: 'harness' }, { from: 'worker' }, { cut: true }, { answerTo: 'q' },
    { steer: { checkpoint: true } }, { interruptTurn: 7 }, { recoveryReadOnly: true },
    { recorded: true }, { text: ' /compress' }, { planUserInput: 'info' }, { verificationRetry: 'attempt' }]) {
    s.queue[1] = item('fixed', patch);
    for (const id of ['a', 'fixed']) assert.throws(() => move(request(id, 'b')), { status: 409 });
    assert.deepEqual(ids(s), ['a', 'fixed', 'b']);
  }
});

test('mixed steer + queue retains delivery boundaries while sorting each group', t => {
  const steer = { deliveryMode: 'steer', inBandTurn: 7 };
  const { s, request, move } = setup(t, [item('a', steer), item('b', steer), item('c'), item('d')]);
  s.status = 'running';
  move(request('b', 'a'));
  move(request('d', 'c'));
  assert.deepEqual(ids(s), ['b', 'a', 'd', 'c']);
  assert.equal(s.status, 'running');
  assert.equal(promptOf(s.queue.slice(2)), 'd\n\nc');
  assert.throws(() => move(request('c', 'b')), { status: 409 });
  delete s.queue[1].inBandTurn;
  assert.throws(() => move(request('a', 'b')), { status: 409 });
  s.compression = { state: 'running', turn: 7, queuedBefore: ['c'] };
  assert.throws(() => move(request('d', 'c')), { status: 409 });
});

test('real delivery receipts survive reorder, duplicate client submission and cancellation', t => {
  const { sessions, s, move, request } = setup(t, []);
  s.waitingFor = 'answer';
  const send = (text, deliveryMode) => sessions.deliver(s.id, {
    text, deliveryMode, from: 'user', humanSteer: true, clientMessageId: 'message-' + text,
  }).receipt;
  const a = send('A', 'queue');
  const b = send('B', 'steer');
  const c = send('C', 'queue');
  const d = send('D', 'steer');
  assert.deepEqual(ids(s), [b.id, d.id, a.id, c.id]);
  move(request(c.id, a.id));
  move(request(d.id, b.id));
  assert.deepEqual(send('D', 'steer'), d);
  assert.deepEqual(ids(s), [d.id, b.id, c.id, a.id]);
  const pending = request(a.id, c.id);
  sessions.unqueue(s.id, b.id);
  assert.throws(() => move(pending), { status: 409 });
  assert.deepEqual(ids(s), [d.id, c.id, a.id]);
  assert.equal(sessions.deliveryStatus(s.id, b.clientMessageId).receipt.state, 'cancelled');
  assert.equal(s.waitingFor, 'answer');
});
