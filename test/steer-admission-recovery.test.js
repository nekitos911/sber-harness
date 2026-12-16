import assert from 'node:assert/strict';
import test from 'node:test';
import { registerSessionRoutes } from '../server/session-routes.js';
import { startTestServer, waitFor } from './helpers.js';

test('guarded steer admits once and returns receipts ahead of stale state checks', async t => {
  const h = await startTestServer();
  t.after(() => h.close());
  const { body: { id } } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: h.dataDir });
  const path = '/api/sessions/' + id;
  const view = async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === id);
  const key = name => 'message-' + name;
  const body = name => ({ clientMessageId: key(name), text: 'Продолжай работу', deliveryMode: 'steer', manualSend: true });
  const recover = (message, version) => h.api('POST', path + '/messages/recover', message,
    { 'x-steer-admission-version': version });
  const status = name => h.api('GET', path + '/delivery/' + key(name));
  assert.equal((await view()).steerAdmissionVersion, undefined);
  assert.equal((await h.api('POST', path + '/messages', body('first'))).status, 200);
  const originalVersion = await waitFor(async () => (await view()).steerAdmissionVersion, { what: 'idle admission version' });
  assert.equal((await recover(body('foreign'), 'old-runtime:0')).status, 409);
  assert.equal((await recover({ ...body('command'), text: '/compact' }, originalVersion)).status, 409);
  assert.equal((await status('foreign')).status, 404);
  const cancelled = await h.api('DELETE', path + '/delivery/' + key('cancelled'));
  assert.equal(cancelled.body.receipt.state, 'cancelled');
  assert.deepEqual((await recover(body('cancelled'), originalVersion)).body.receipt, cancelled.body.receipt);
  const version = (await view()).steerAdmissionVersion;
  const both = await Promise.all([recover(body('retry'), version), recover(body('retry'), version)]);
  assert.equal(both[0].status, 200, JSON.stringify(both[0]));
  assert.equal(both[1].status, 200, JSON.stringify(both[1]));
  assert.equal(both[0].body.receipt.id, both[1].body.receipt.id);
  const nextVersion = await waitFor(async () => (await view()).steerAdmissionVersion);
  assert.notEqual(nextVersion, version);
  assert.equal((await recover(body('stale'), version)).status, 409);
  assert.equal((await h.api('POST', path + '/stop')).status, 200);
  assert.equal((await recover(body('after-stop'), nextVersion)).status, 409);
  const done = await status('retry');
  assert.equal(done.body.receipt.state, 'completed');
  assert.deepEqual((await recover(body('retry'), nextVersion)).body.receipt, done.body.receipt);
  const history = (await h.api('GET', path + '/messages')).body;
  assert.equal(history.filter(message => message.clientMessageId === key('retry')).length, 1);
});

test('guarded admission cannot overtake an in-place composer delivery', async () => {
  const handlers = new Map();
  const session = { id: 'chat', kind: 'chat', status: 'done', turnCount: 2, cwd: '/fixture' };
  const { promise, resolve } = Promise.withResolvers();
  const { promise: entered, resolve: enter } = Promise.withResolvers();
  const receipts = new Map();
  let newDeliveries = 0;
  registerSessionRoutes({
    route: (method, path, handler) => handlers.set(method + ' ' + path, handler),
    config: { integrations: { tasks: {} } },
    intake: { workScope: () => ({}), taskEntryWorkspace: () => null },
    sessions: {
      get: () => session, userInputRestriction: () => null, cliLive: () => false,
      readDelivery: (_id, key) => receipts.get(key), isRunning: () => false, executionQueued: () => false,
      attachmentsDir: () => null, steerAdmissionVersion: () => session.version,
      deliver: () => { newDeliveries++; enter(); return promise; },
    },
    routing: {
      rootFor: () => null, readMessage: () => null, replayMessage: () => null,
      choose: () => assert.fail('a composer send does not answer a routing card'),
    },
  });
  session.version = 'before-stop';
  const body = { clientMessageId: 'original-message', text: 'Уточни формат вывода', manualSend: true, deliveryMode: 'steer' };
  const req = { headers: { 'x-steer-admission-version': session.version } };
  const params = { id: session.id };
  const messages = 'POST /api/sessions/:id/messages';
  const submit = handlers.get(messages)({ params, body, req });
  await entered;
  const recover = () => handlers.get(messages + '/recover')({ params, body, req });
  assert.throws(recover, { status: 409 });
  session.version = undefined;
  resolve({ routingStatus: 'cancelled' });
  await submit;
  assert.throws(recover, { status: 409 });
  const unknown = { receipt: { clientMessageId: body.clientMessageId, state: 'unknown_delivery' } };
  receipts.set(body.clientMessageId, unknown);
  assert.deepEqual(recover(), unknown);
  assert.equal(newDeliveries, 1);
});
