import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createWorkRouting } from '../server/work-routing.js';
import { makeRepo, rmrf, tmpDir } from './helpers.js';

const config = { defaultAgent: 'mock', agents: { mock: { launcher: 'mock' } } };
const chat = (id, fields = {}) => ({ id, agent: 'mock', kind: 'chat', turnCount: 1, ...fields });
const run = (id, owner, requests = [], fields = {}) => ({
  id, owner, rootId: 'root', state: 'ready', strategy: 'inspect', revision: 1, workspaceIds: [], requests, ...fields,
});
const request = (sourceId, clientMessageId, key = clientMessageId) => ({
  key, kind: 'inspect', revision: 1, message: { sourceId, clientMessageId },
});

function fixture(db) {
  const aliases = new Map();
  const deliveries = new Map();
  const find = id => db.sessions.find(s => s.id === id);
  let writeError;
  let sends = 0;
  const commitDb = () => {
    if (!writeError) return;
    const error = writeError;
    writeError = null;
    throw error;
  };
  const sessions = {
    continuityId: id => aliases.get(id) ?? id,
    find, get: find, cliLive: () => false, attachmentsDir: () => null,
    readDelivery: (sid, id, key) => {
      const delivery = deliveries.get(sid)?.get(id);
      return delivery && (key === undefined || key === delivery.key) ? { receipt: delivery.receipt } : null;
    },
    deliver: (sid, { clientMessageId, routeKey }) => {
      const receipt = { id: 'delivery-' + ++sends, clientMessageId, state: 'queued' };
      if (!deliveries.has(sid)) deliveries.set(sid, new Map());
      deliveries.get(sid).set(clientMessageId, { key: routeKey, receipt });
      return { receipt };
    },
    cancelDelivery: (sid, id, key) => {
      const { receipt } = sessions.readDelivery(sid, id, key);
      receipt.state = 'cancelled';
    },
    messages: () => [{ id: 'question', question: { answered: false } }],
    openQuestion: () => ({ id: 'question', turn: 1 }),
    expireQuestion() {},
    completeRouteQuestion() {},
    update: (id, fields) => Object.assign(find(id), fields),
  };
  const create = (primary = db) => createWorkRouting({ store: { db: primary, commitDb }, sessions, config });
  return { create, aliases, sessions, sends: () => sends, failWrite: error => { writeError = error; } };
}

test('a dismissed release question settles only its own no-delivery route after reload', () => {
  const owner = chat('s_self', { releaseIntake: { questionId: 'q1' } });
  const r = { ...request(owner.id, 'stale-release'), kind: 'reuse', targetId: owner.id, bound: true, deliveryExpected: false };
  const db = { sessions: [owner], workRuns: { original: run('original', owner.id, [r], { strategy: 'reuse' }) } };
  const h = fixture(db);
  assert.equal(h.create().readMessage(owner.id, 'stale-release').resolvedIntakeId, undefined);
  owner.releaseIntake = null;
  assert.equal(h.create().readMessage(owner.id, 'stale-release').resolvedIntakeId, 'stale-release');
  r.deliveryExpected = true;
  assert.equal(h.create().readMessage(owner.id, 'stale-release').routingStatus, 'unknown_delivery');
  assert.equal(h.create().readMessage(owner.id, 'stale-release').resolvedIntakeId, undefined);
  assert.equal(h.sends(), 0);
});

test('receipt reads use the original address, including live continuation and historical collisions', () => {
  const id = 'shared-message';
  const first = request('s_old', id, 'first-key');
  const second = request('s_origin', id, 'second-key');
  Object.assign(first, { targetId: 's_old_target', deliveryExpected: true, bound: true });
  const workRuns = { first: run('first', 's_old_target', [first]), second: run('second', 's_other_target', [second]) };
  let scanning = true;
  const db = { workRuns: new Proxy(workRuns, {
    ownKeys(target) {
      assert.ok(scanning, 'a receipt lookup scanned all routes');
      return Reflect.ownKeys(target);
    },
  }), sessions: [] };
  const f = fixture(db);
  f.sessions.deliver('s_old_target', { clientMessageId: id, routeKey: first.key });
  const router = f.create();
  scanning = false;
  assert.equal(router.readMessage('s_old', id).routing.id, 'first');
  assert.equal(router.readMessage('s_origin', id).routing.id, 'second');
  assert.equal(router.readMessage('s_unrelated', id), null);
  assert.equal(router.cancelMessage('s_unrelated', id), null);
  assert.equal(router.readMessage('s_origin', 'absent-message'), null);
  assert.throws(() => router.readMessage('s_origin', 'short'), { status: 400 });

  f.aliases.set('s_old', 's_origin');
  f.aliases.set('s_old_target', 's_new_target');
  const { receipt } = f.sessions.deliver('s_new_target', { clientMessageId: id, routeKey: first.key });
  assert.equal(router.readMessage('s_origin', id).receipt.id, receipt.id);
  assert.equal(router.readMessage('s_old', id).sessionId, 's_new_target');
  assert.equal(router.readMessage('s_new_target', id), null);
  const restarted = f.create({ ...db, workRuns: structuredClone(workRuns) });
  assert.deepEqual(restarted.readMessage('s_origin', id), router.readMessage('s_origin', id));
});

test('admission, binding and cancellation keep receipts consistent through write failures and replay', async () => {
  const source = chat('s_source');
  const target = chat('s_target');
  const targetRun = run('target', target.id);
  const db = { sessions: [source, target], tasks: [], workspaces: [], workRuns: { target: targetRun } };
  const f = fixture(db);
  const router = f.create();
  const open = delivery => router.open({ id: 'root' }, 'Review contract', {
    selectedCandidate: { owner: target, run: targetRun, ids: [] },
  }, {}, source, delivery);
  const delivery = { sourceId: source.id, clientMessageId: 'retry-message' };
  const read = () => router.readMessage(source.id, delivery.clientMessageId);
  const error = new Error('test checkpoint failure');
  assert.equal(read(), null);
  f.failWrite(error);
  assert.throws(() => open(delivery), error);
  assert.equal(read(), null);

  const opening = open(delivery);
  assert.equal(open(delivery), opening);
  assert.equal(read().routingStatus, 'pending');
  assert.equal(f.create(structuredClone(db)).readMessage(source.id, delivery.clientMessageId).routingStatus, 'interrupted');
  f.failWrite(error);
  assert.throws(() => router.cancelMessage(source.id, delivery.clientMessageId), error);
  assert.equal(read().routingStatus, 'pending');
  await opening;
  assert.equal(read().routing.id, targetRun.id);
  assert.equal(read().receipt.id, 'delivery-1');
  assert.equal(router.replayMessage('Review contract', {}, delivery).receipt.id, read().receipt.id);
  assert.throws(() => router.replayMessage('Different content', {}, delivery), { status: 409 });
  assert.equal(router.cancelMessage(source.id, delivery.clientMessageId).routingStatus, 'cancelled');
  assert.equal(f.create(structuredClone(db)).readMessage(source.id, delivery.clientMessageId).routingStatus, 'cancelled');

  const failed = { ...delivery, clientMessageId: 'failed-binding' };
  const binding = open(failed);
  const admitted = router.readMessage(source.id, failed.clientMessageId).routing.id;
  f.failWrite(error);
  await assert.rejects(binding, error);
  const rejected = router.readMessage(source.id, failed.clientMessageId);
  assert.equal(rejected.routing.id, admitted);
  assert.equal(rejected.routingStatus, 'rejected');
  assert.equal(targetRun.requests.some(item => item.message?.clientMessageId === failed.clientMessageId), false);
  assert.equal(f.sends(), 1);
});

test('selection indexes answer aliases after commit and routes cancellation to the selected recipient', async t => {
  const folder = tmpDir();
  t.after(() => rmrf(folder));
  const repo = makeRepo(path.join(folder, 'repo'));
  const root = { id: 'root', kind: 'root', path: folder };
  const workspace = { id: 'repo', name: 'Repo', isGit: true, path: repo };
  const source = chat('s_source', { routingId: 'selection', workspaceId: root.id, cwd: folder });
  const target = chat('s_target', { routingId: 'target', workspaceId: workspace.id, cwd: repo });
  const original = 'original-message';
  const targetRun = run('target', target.id, [], { workspaceIds: [workspace.id] });
  const selection = run('selection', source.id, [request(source.id, original)], {
    state: 'selection_required',
    selection: { questionId: 'question', turn: 1, input: 'Review contract', scope: {}, clientMessageId: original,
      choices: [{ sessionId: target.id, runId: targetRun.id, label: 'Repo', workspaces: [workspace] }] },
  });
  const db = { sessions: [source, target], tasks: [], workspaces: [root, workspace], workRuns: { selection, target: targetRun } };
  const f = fixture(db);
  const router = f.create();
  const choice = { questionId: 'question', expectedTurn: 1, answer: target.id };
  const delivery = { sourceId: source.id, clientMessageId: 'selection-answer' };
  const choose = id => router.choose(source, choice, {}, { ...delivery, clientMessageId: id });
  const error = new Error('test selection checkpoint failure');
  f.failWrite(error);
  await assert.rejects(choose(delivery.clientMessageId), error);
  assert.equal(router.readMessage(source.id, delivery.clientMessageId), null);
  assert.equal(router.readMessage(source.id, original).sessionId, source.id);
  assert.equal(router.readMessage(source.id, original).routingStatus, 'selection_required');

  const status = await choose(delivery.clientMessageId);
  assert.equal(status.sessionId, target.id);
  assert.equal(status.routingStatus, 'routed');
  assert.equal(router.replayMessage(choice.answer, {}, delivery).receipt.id, status.receipt.id);
  const retryId = 'selection-repeat';
  f.failWrite(error);
  assert.throws(() => choose(retryId), error);
  assert.equal(router.readMessage(source.id, retryId), null);
  await choose(retryId);
  assert.equal(f.sends(), 1);
  const restarted = f.create(structuredClone(db));
  assert.equal(restarted.readMessage(source.id, retryId).receipt.id, status.receipt.id);
  assert.equal(restarted.readMessage(target.id, retryId), null);
  assert.equal(restarted.cancelMessage(source.id, retryId).routingStatus, 'cancelled');
  assert.equal(restarted.readMessage(source.id, original).routingStatus, 'cancelled');
});

test('an unkeyed route indexes the message ID generated for its selection question', async () => {
  const source = chat('s_source', { turnCount: 0 });
  const db = { sessions: [source], tasks: [], workspaces: [], workRuns: {} };
  const f = fixture(db);
  const router = f.create();
  const opened = await router.open({ id: 'root' }, 'Продолжи', {}, {}, source);
  const route = db.workRuns[opened.routing.id];
  const { clientMessageId } = route.selection;
  assert.equal(router.readMessage(source.id, clientMessageId).routingStatus, 'selection_required');
  assert.equal(router.cancelMessage(source.id, clientMessageId).routingStatus, 'cancelled');
});
