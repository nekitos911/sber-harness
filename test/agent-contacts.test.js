import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../server/store.js';
import { createSessions } from '../server/sessions.js';
import { createOrchestration } from '../server/orchestration.js';
import { tmpDir, rmrf } from './helpers.js';

// Real scoped tool authorization, queue and durable receipts. No provider starts.
function fixture(t) {
  const root = tmpDir('mail-contacts-');
  const store = createStore(root);
  const config = { root, defaultAgent: 'mock', agents: { mock: { launcher: 'mock',
    settings: { agents: { modelGrades: { review: 'Writer-Demo', strong: 'Alternate-Demo' } } } } },
    git: {}, orchestration: {} };
  const bus = { send() {} };
  const sessions = createSessions({ store, config, bus });
  sessions.pauseExecution(true);
  const api = createOrchestration({ config, store, sessions, bus, tasks: { find() {} } });
  t.after(async () => { api.closeWaits(); await sessions.close(); store.close(); rmrf(root); });
  const add = (id, parentId, patch = {}) => {
    const s = { id, parentId, kind: 'chat', agent: 'mock', title: 'private-title', preview: 'private-result',
      role: parentId ? 'worker' : 'coordinator', status: 'idle', turnCount: 1, queue: [], cwd: root, ...patch };
    store.db.sessions.push(s);
    return s;
  };
  const lead = add('lead');
  const left = add('left', lead.id);
  const right = add('right', lead.id);
  const reader = add('reader', left.id, { readOnly: true, profile: 'Explore' });
  const writer = add('writer', right.id, { cwd: root + '/other', workspaceId: 'other' });
  const call = (actor, name, args) => api.call(name, args, actor.id, true);
  const contacts = (actor, offset) => call(actor, 'worker_list', { scope: 'contacts', ...(offset != null && { offset }) });
  const send = (actor, to, extra) => call(actor, 'send_message', { to: to.id, body: 'Check the shared field', ...extra });
  return { store, sessions, add, lead, left, right, reader, writer, call, contacts, send };
}

test('live branches can exchange short messages in both directions without sharing their chat history', async t => {
  const { lead, left, right, reader, writer, call, contacts, send } = fixture(t);
  const team = [lead, left, right, reader, writer];
  for (const sender of team) {
    const page = await contacts(sender);
    const others = team.filter(s => s !== sender);
    assert.deepEqual(page.contacts.map(row => row.sessionId).sort(), others.map(s => s.id).sort());
    assert.equal(page.nextOffset, null);
    assert.doesNotMatch(JSON.stringify(page), /private-title|private-result|cwd|branch|report|preview|queue/);
    for (const target of others) assert.equal((await send(sender, target)).accepted, true);
  }
  for (const target of team) {
    assert.equal(target.queue.length, team.length - 1);
    for (const item of target.queue) {
      assert.equal(item.agentMessage.priority, 'normal');
      assert.equal(item.agentMessage.senderSessionId, item.from);
      assert.notEqual(item.from, 'user');
      assert.equal(item.text, 'Check the shared field');
      assert.equal(item.cut, undefined);
    }
  }
  assert.deepEqual((await call(lead, 'worker_list', {})).map(child => child.id), ['left', 'right']);
  await assert.rejects(call(reader, 'worker_inspect', { session_id: writer.id }), { status: 403 });
  await assert.rejects(send(reader, writer, { senderSessionId: lead.id }), { status: 400 });
  await assert.rejects(send(reader, writer, { subtype: 'requirements_clarification', expected_turn: 1 }), { status: 403 });
  await assert.rejects(send(writer, reader, { subtype: 'blocking_finding' }), { status: 403 });
  await assert.rejects(send(reader, reader), { status: 400 });
});

test('common work requires intact live ancestry; task, directory or sender knowledge alone is insufficient', async t => {
  const { add, lead, left, right, reader, writer, contacts, send } = fixture(t);
  lead.taskId = 'same';
  const foreign = add('foreign', null, { taskId: 'same' });
  const orphan = add('orphan', 'missing');
  const bad = add('cycle', 'cycle');
  for (const target of [foreign, orphan, bad, add('other-task', right.id, { taskId: 'other' })]) {
    assert.ok(!(await contacts(reader)).contacts.some(row => row.sessionId === target.id));
    await assert.rejects(send(reader, target), { status: 403 });
    assert.equal(target.queue.length, 0);
  }
  for (const patch of [{ archived: true }, { virtual: true }, { system: true }, { status: 'stopped' },
    { stopping: true }, { interrupted: { reason: 'unknown_result' } }, { acpRecovery: {} }, { report: { status: 'done' } },
    { role: 'reviewer' }, { blindReview: true }, { workflowVerifier: true }, { independentReview: true },
    { sddParticipant: {} }, { targetRepair: true }, { investigationOnly: true }, { plan: {} }, { orchestrationPlan: {} },
    { parentId: 'writer' }, { parentId: 'missing' }, { taskId: 'another-task' }]) {
    const original = { ...right };
    Object.assign(right, patch);
    assert.ok(!(await contacts(reader)).contacts.some(row => row.sessionId === writer.id), JSON.stringify(patch));
    await assert.rejects(send(reader, writer), { status: 403 });
    await assert.rejects(send(writer, reader), { status: 403 });
    for (const key of Object.keys(patch)) delete right[key];
    Object.assign(right, original);
  }
  left.parentId = reader.id;
  await assert.rejects(send(reader, writer), { status: 403 });
  assert.equal(writer.queue.length, 0);
  assert.equal(reader.queue.length, 0);
});

test('contact pages and repeated mail stay passive for discovery and idempotent on a busy recipient', async t => {
  const { contacts, send, left, reader, writer, add, sessions } = fixture(t);
  for (let i = 0; i < 17; i++) add('member-' + i, left.id);
  const first = await contacts(reader);
  assert.equal(first.contacts.length, 12);
  assert.equal(first.nextOffset, 12);
  const second = await contacts(reader, first.nextOffset);
  assert.equal(second.nextOffset, null);
  assert.equal(new Set([...first.contacts, ...second.contacts].map(x => x.sessionId)).size, 21);
  assert.equal(reader.queue.length + writer.queue.length, 0);
  await assert.rejects(contacts(reader, -1), { status: 400 });
  writer.status = 'running';
  writer.awaitedBy = 'right';
  const message = { client_op_id: 'edge-01' };
  const sent = await send(reader, writer, message);
  assert.equal((await send(reader, writer, message)).receipt.id, sent.receipt.id);
  await assert.rejects(send(reader, writer, { ...message, body: 'changed' }), { status: 409 });
  assert.equal(writer.queue.length, 1);
  assert.equal(writer.awaitedBy, 'right');
  assert.equal(writer.status, 'running');
  assert.equal(sessions.messages(reader.id).filter(m => m.outgoingMessage).length, 1);
});

test('a live plan supersedes ancestry and requires the actual node attempts', async t => {
  const { contacts, send, left, right, reader, writer, lead, store } = fixture(t);
  const plan = { id: 'plan', owner: lead.id, revision: 2, nodes: [] };
  store.db.orchestrationPlans.plan = plan;
  lead.orchestrationPlan = { id: plan.id, owner: lead.id };
  for (const actor of [left, right]) {
    const node = { id: actor.id, sessionId: actor.id, attemptId: actor.id + '-try', attemptRevision: 1,
      state: 'running', dependencies: actor === right ? [left.id] : [], access: 'read', goal: 'private-goal' };
    plan.nodes.push(node);
    actor.plan = { planId: plan.id, nodeId: node.id, revision: 1, attemptId: node.attemptId, access: 'read' };
  }
  const peers = await contacts(left);
  assert.deepEqual(peers.contacts.map(row => row.sessionId).sort(), ['lead', 'right']);
  assert.deepEqual(peers.contacts.filter(row => row.canAskPeer).map(row => row.sessionId), ['right']);
  await assert.rejects(send(left, lead, { expect_reply: true }), e => e.status === 400 && /worker_list/.test(e.message));
  assert.equal(lead.queue.length, 0);
  assert.doesNotMatch(JSON.stringify(peers), /private-goal|private-result|private-title/);
  assert.equal((await send(left, right, { subtype: 'read_request', plan_revision: 2 })).accepted, true);
  await assert.rejects(send(left, right, { subtype: 'blocking_finding' }), { status: 403 });
  await assert.rejects(send(left, right, { plan_revision: 1 }), { status: 409 });
  await assert.rejects(send(right, writer), { status: 403 });
  await assert.rejects(send(reader, writer), { status: 403 });
  assert.deepEqual((await contacts(reader)).contacts, []);
  plan.nodes[1].attemptId = 'new-try';
  await assert.rejects(send(left, right), { status: 403 });
  assert.ok(!(await contacts(left)).contacts.some(row => row.sessionId === right.id));
  assert.equal(right.queue.length, 1);
});

test('an independent helper can still report to its parent, never to a sibling or another branch', async t => {
  const { add, left, reader, writer, contacts, send, call } = fixture(t);
  const review = add('review', left.id, { readOnly: true, independentReview: true });
  assert.equal((await send(review, left, { subtype: 'dependency_result' })).accepted, true);
  assert.equal((await send(left, review)).accepted, true);
  for (const peer of [reader, writer]) {
    await assert.rejects(send(peer, review), { status: 403 });
    await assert.rejects(send(review, peer), { status: 403 });
    assert.ok(!(await contacts(peer)).contacts.some(row => row.sessionId === review.id));
  }
  assert.deepEqual((await contacts(review)).contacts, []);
  await assert.rejects(call(reader, 'send_message', { to: '@all', body: 'broadcast' }), { status: 403 });
  assert.equal(review.queue.length, 1);
});

test('a stopped, archived or finished peer cannot be woken from another branch', async t => {
  const { contacts, send, reader, writer } = fixture(t);
  for (const state of ['stopped', 'done', 'error', 'failed']) {
    writer.status = state;
    assert.ok(!(await contacts(reader)).contacts.some(row => row.sessionId === writer.id));
    await assert.rejects(send(reader, writer), { status: 403 });
    assert.equal(writer.status, state);
  }
  writer.status = 'idle';
  writer.report = { status: 'done' };
  await assert.rejects(send(reader, writer), { status: 403 });
  assert.equal(writer.report.status, 'done');
  assert.equal(writer.queue.length, 0);
});

test('a recovered cycle cannot be used even through the direct parent alias', async t => {
  const { left, reader, call, contacts, send } = fixture(t);
  left.parentId = reader.id;
  assert.deepEqual((await contacts(left)).contacts, []);
  await assert.rejects(send(reader, left), { status: 403 });
  await assert.rejects(call(left, 'send_message', { to: 'parent', body: 'loop' }), { status: 403 });
  assert.equal(left.queue.length + reader.queue.length, 0);
});

test('recheck both branches at delivery and keep broadcasts limited to eligible descendants', async t => {
  const { add, lead, left, right, reader, writer, call, contacts, send, sessions } = fixture(t);
  const review = add('independent', left.id, { independentReview: true, readOnly: true });
  const unrelated = add('unrelated', right.id, { taskId: 'other' });
  assert.ok((await contacts(writer)).contacts.some(row => row.sessionId === reader.id));
  const read = sessions.readPendingOutput;
  sessions.readPendingOutput = () => { left.archived = true; };
  await assert.rejects(send(writer, reader), { status: 403 });
  sessions.readPendingOutput = read;
  left.archived = false;
  const group = await call(lead, 'send_message', { to: '@all', body: 'status' });
  assert.deepEqual(group.targets.map(row => row.target).sort(), [left.id, right.id, reader.id, writer.id].sort());
  assert.equal(review.queue.length + unrelated.queue.length, 0);
  const reply = await call(writer, 'send_message', { to: '@all', body: 'not a direct message' });
  assert.equal(reply.targets.length, 0);
  assert.equal(lead.queue.length, 0);
});

test('worker_run keeps review isolation even when the requested model falls back', async t => {
  const { lead, left, call, contacts, send, sessions } = fixture(t);
  lead.model = 'Writer-Demo';
  const { sessionId } = await call(lead, 'worker_run', {
    spec: 'Check the result independently', model: 'review', approvalMode: 'plan', background: true, worktree: 'current',
  });
  const reviewer = sessions.get(sessionId);
  assert.equal(reviewer.model, 'Alternate-Demo');
  assert.equal(reviewer.independentReview, true);
  assert.ok(!(await contacts(left)).contacts.some(row => row.sessionId === reviewer.id));
  await assert.rejects(send(reviewer, left), { status: 403 });
  await assert.rejects(send(left, reviewer), { status: 403 });
  assert.equal((await send(reviewer, lead)).accepted, true);
});
