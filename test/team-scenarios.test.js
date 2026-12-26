import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOrchestration } from '../server/orchestration.js';
import { createSessions } from '../server/sessions.js';
import { createStore } from '../server/store.js';
import { rmrf, tmpDir } from './helpers.js';

test('team stop preserves unread user and peer mail exactly once across restart', async t => {
  const root = tmpDir();
  const config = { root, agents: { mock: { launcher: 'mock' } }, git: {}, orchestration: {} };
  const bus = { send() {} };
  function open() {
    const store = createStore(root);
    const sessions = createSessions({ store, config, bus });
    sessions.pauseExecution(true);
    const team = createOrchestration({ config, store, sessions, bus, tasks: { find() {}, list: () => [] } });
    return { store, sessions, team, async close() { team.closeWaits(); await sessions.close(); store.close(); } };
  }
  let h = open();
  t.after(async () => { await h.close(); rmrf(root); });

  const chat = { kind: 'chat', agent: 'mock', cwd: root, status: 'idle', turnCount: 1 };
  const plan = { id: 'plan', owner: 'lead', revision: 1, nodes: [] };
  h.store.db.orchestrationPlans[plan.id] = plan;
  h.store.db.sessions.push({ ...chat, id: plan.owner, role: 'coordinator', queue: [], orchestrationPlan: { id: plan.id, owner: plan.owner } });
  for (const id of ['api', 'client']) {
    const attemptId = id + '-1';
    plan.nodes.push({ id, sessionId: id, goal: id, workspaceId: id, dependencies: [], access: 'read',
      state: 'running', attemptId, attemptRevision: plan.revision });
    h.store.db.sessions.push({ ...chat, id, role: 'worker', parentId: plan.owner, workspaceId: id, queue: [],
      plan: { planId: plan.id, nodeId: id, attemptId, revision: plan.revision, access: 'read' } });
  }

  // Matching text and caller IDs must not merge mail from different senders.
  const user = { text: 'Check the response', deliveryMode: 'queue', clientMessageId: 'check-response' };
  const peer = { to: 'client', body: user.text, client_op_id: user.clientMessageId, plan_revision: plan.revision };
  const target = h.sessions.get('client');
  const { receipt: userMail } = h.team.userPlanMessage(target, user);
  const { receipt: peerMail } = await h.team.call('send_message', peer, 'api', true);
  assert.equal(userMail.state, 'queued');
  assert.equal(peerMail.state, 'queued');
  assert.notEqual(userMail.id, peerMail.id);
  assert.equal(target.queue.length, 2);

  h.team.stopTeam(plan.owner, { planId: plan.id, revision: plan.revision });
  await h.close();
  h = open();
  h.team.resumeWaits();

  const restored = h.sessions.get('client');
  assert.equal(restored.status, 'stopped');
  assert.deepEqual(restored.queue, []);
  assert.deepEqual(h.store.db.orchestrationPlans.plan.nodes.map(node => node.state), ['cancelled', 'cancelled']);
  for (const mail of [userMail, peerMail]) {
    const { receipt } = h.sessions.readDelivery(restored.id, mail.clientMessageId);
    assert.equal(receipt.id, mail.id);
    assert.equal(receipt.state, 'not_received');
  }
  const replay = h.team.userPlanMessage(restored, user);
  assert.equal(replay.receipt.id, userMail.id);
  assert.equal(replay.receipt.state, 'not_received');
  const unread = h.sessions.messages(restored.id).filter(m => m.text === user.text);
  assert.deepEqual(unread.map(m => [m.from, m.queueId, m.deliveryState]), [
    ['user', userMail.id, 'not_received'], ['api', peerMail.id, 'not_received'],
  ]);
  assert.equal(restored.turnCount, 1);
  assert.deepEqual(restored.queue, []);
});
