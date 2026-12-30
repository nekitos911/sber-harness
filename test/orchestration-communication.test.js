import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createOrchestration } from '../server/orchestration.js';
import { createSessions } from '../server/sessions.js';
import { createStore } from '../server/store.js';
import { steerInput, steerReply } from '../server/steer.js';
import { candidateEvidence } from '../server/orchestration-evidence.js';
import { plainFolderEvidence, plainFolderIdentity } from '../server/plain-folder-evidence.js';
import { makeRepo, rmrf, tmpDir, waitFor } from './helpers.js';

// Real queue and durable receipts, with execution paused throughout. No provider process.
function fixture(t, { plain = false } = {}) {
  const root = tmpDir();
  const cwd = path.join(root, 'repo');
  if (plain) fs.mkdirSync(cwd);
  else makeRepo(cwd);
  const config = { root, agents: { mock: { launcher: 'mock' } }, git: {}, orchestration: { askWaitMin: 0 } };
  const bus = { send() {} };
  let store, sessions, api;
  const open = () => {
    store = createStore(path.join(root, 'data'));
    sessions = createSessions({ store, config, bus });
    sessions.pauseExecution(true);
    api = createOrchestration({ config, store, sessions, bus, tasks: { find: id => store.db.tasks.find(task => task.id === id), list: () => [] } });
  };
  const close = async () => { api.closeWaits(); await sessions.close(); store.close(); };
  t.after(async () => { await close(); rmrf(root); });
  open();
  const add = (id, parentId, fields = {}) => {
    const s = { id, parentId, cwd, kind: 'chat', agent: 'mock', title: id, workspaceId: 'ws',
      role: parentId ? 'worker' : 'coordinator', status: 'idle', turnCount: 1, queue: [], ...fields };
    store.db.sessions.push(s);
    return s;
  };
  const owner = add('lead');
  const plan = { id: 'plan', owner: owner.id, revision: 1, nodes: [] };
  const member = (id, fields = {}) => {
    store.db.orchestrationPlans.plan = plan;
    owner.orchestrationPlan = { id: plan.id, owner: owner.id };
    plan.nodes.push({ id, sessionId: id, goal: id, workspaceId: 'ws', dependencies: [], access: 'read',
      state: 'running', attemptId: id, attemptRevision: 1 });
    return add(id, owner.id, { plan: { planId: plan.id, nodeId: id, attemptId: id, revision: 1, access: 'read' }, ...fields });
  };
  return { add, member, plan, owner, cwd, config, get: id => sessions.get(id),
    get sessions() { return sessions; }, get store() { return store; },
    call: (id, tool, args = {}, authorized) => api.call(tool, args, id, true, authorized),
    tools: id => api.toolsFor(id, true).map(tool => tool.name),
    async restart() { store.commitDb(); await close(); open(); api.resumeWaits(); } };
}

test('a settled plan returns only the current accepted reports to the coordinator, bounded and redacted', async t => {
  const h = fixture(t);
  for (const id of ['left', 'right', 'failed']) h.member(id);
  const [left, right, failed] = h.plan.nodes;
  Object.assign(left, { state: 'accepted', evidence: { summary: 'ALFA ORANGE\nDEMO_TOKEN=hidden-value' } });
  Object.assign(right, { state: 'accepted', evidence: { summary: 'BRAVO ТЕСТ ' + 'ы'.repeat(10000) } });
  Object.assign(failed, { state: 'failed', evidence: { summary: 'superseded finding' } });
  h.plan.settledAt = Date.now();
  await h.sessions.hooks.reconcilePlanRecovery();
  const delivery = h.owner.queue.find(m => m.clientMessageId === 'plan-summary-plan-1');
  assert.ok(delivery);
  assert.match(delivery.executionText, /ALFA ORANGE/);
  assert.match(delivery.executionText, /BRAVO ТЕСТ/);
  assert.doesNotMatch(JSON.stringify(delivery), /hidden-value|superseded finding/);
  assert.doesNotMatch(delivery.text, /ALFA|BRAVO/);
  assert.ok(Buffer.byteLength(delivery.executionText) < 5000);
  assert.match(delivery.planTasks[1].summary, /…$/);
  assert.ok(!delivery.planTasks[2].summary);
  assert.equal(right.evidence.summary.length, 10011);
  await h.restart();
  assert.deepEqual(h.get('lead').queue.filter(m => m.clientMessageId === delivery.clientMessageId), [JSON.parse(JSON.stringify(delivery))]);
});

test('supervision wakes the direct lead on progress or a warning, with bounded traffic and no raw data', async t => {
  const h = fixture(t);
  const worker = h.add('worker', 'lead', { status: 'running', turnStartedAt: Date.now(), preview: 'sensitive' });
  const step = event => h.sessions.hooks.workerProgress(worker, event);
  for (let i = 0; i < 11; i++) step('step');
  assert.equal(h.owner.queue.length, 0);
  for (let i = 0; i < 100; i++) step('step');
  assert.equal(h.owner.queue.length, 1);
  const note = h.owner.queue[0];
  assert.equal(note.agentMessage.subtype, 'worker_checkpoint');
  assert.equal(note.agentMessage.expectedTurn, 1);
  assert.doesNotMatch(note.text, /sensitive/);
  h.owner.queue = [];
  step('repeat');
  step('stall');
  assert.equal(h.owner.queue.length, 1);
  assert.match(h.owner.queue[0].text, /Повторяются/);
  assert.equal(worker.status, 'running');
  assert.equal(h.store.db.notifications.length, 0);
});

test('plan progress is visible without a new coordinator turn, a real warning still wakes it once', t => {
  const h = fixture(t);
  const workers = ['one', 'two', 'three'].map(id => h.member(id, { status: 'running', turnStartedAt: Date.now() - 60000 }));
  for (const w of workers) for (let i = 0; i < 16; i++) h.sessions.hooks.workerProgress(w, 'step');
  assert.equal(h.owner.queue.length, 0);
  h.sessions.hooks.workerProgress(workers[0], 'stall');
  h.sessions.hooks.workerProgress(workers[0], 'repeat');
  assert.equal(h.owner.queue.length, 1);
  assert.equal(h.owner.queue[0].agentMessage.planRevision, 1);
  assert.equal(h.owner.queue[0].agentMessage.status, 'stall');
});

test('a current writer can reuse shared grants and exact operations, never a validation bound to an artifact', t => {
  const h = fixture(t);
  const worker = h.member('writer', { status: 'running' });
  const node = h.plan.nodes[0];
  const access = () => h.sessions.hooks.planMcpPermission(worker, 'fixture', 'mcp__fixture__validate');
  assert.equal(access(), null);
  node.access = worker.plan.access = 'write';
  assert.equal(access(), 'inherit');
  node.requiredMcp = worker.plan.requiredMcp = [{ server: 'fixture' }];
  assert.equal(access(), 'ask');
  node.requiredMcp = worker.plan.requiredMcp = [{ server: 'fixture', tool: 'validate' }];
  assert.equal(access(), 'auto');
  assert.equal(h.sessions.hooks.planMcpPermission(worker, 'fixture', 'mcp__fixture__publish'), 'ask');
  node.requiredMcp[0].artifactPath = 'file.json';
  assert.equal(access(), null);
  delete node.requiredMcp[0].artifactPath;
  node.attemptId = 'replacement';
  assert.equal(access(), null);
  node.attemptId = worker.plan.attemptId;
  h.owner.status = 'stopped';
  assert.equal(access(), null);
  h.owner.status = 'idle';
  node.state = 'failed';
  assert.equal(access(), null);
});

test('ending an assignment cancels only its stale coordination reply and preserves the answer in history', async t => {
  const h = fixture(t);
  const worker = h.member('writer');
  const q = await h.call(worker.id, 'ask', { question: 'Which report?', answer_authority: 'coordination' });
  assert.equal(q.waitMs, 0);
  const reply = { question_id: q.questionId, expected_turn: q.expectedTurn, plan_revision: 1, answer: 'First report' };
  assert.equal((await h.call('lead', 'answer_question', reply)).state, 'queued');
  worker.queue.push({ id: 'human', from: 'user', text: 'keep me' });
  h.sessions.stop(worker.id);
  assert.deepEqual(worker.queue.map(item => item.id), ['human']);
  const record = h.sessions.messages(worker.id).find(m => m.id === q.questionId);
  assert.equal(record.question.answer, 'First report');
  assert.equal(record.question.answerDelivery, 'cancelled');
  assert.equal((await h.call('lead', 'answer_question', reply)).state, 'cancelled');
});

test('a crashed plan worker does not keep a running badge or release uncertain work as done', t => {
  const h = fixture(t);
  const worker = h.member('lost', { status: 'error', interrupted: { reason: 'unknown_result' } });
  h.sessions.hooks.turnEnded(worker, { queueEmpty: true, turn: 1 });
  assert.equal(h.plan.nodes[0].state, 'recovering');
  assert.equal(h.plan.nodes[0].recovery.kind, 'unknown');
  assert.equal(h.plan.nodes[0].sessionId, worker.id);
  assert.equal(worker.queue.length, 0);
  assert.equal(h.plan.settledAt, undefined);
});

test('a plan worker can recover only its own exact criteria, attempt and assigned directory', async t => {
  const h = fixture(t);
  const w = h.member('impl', { status: 'running' });
  const criteria = ['Exact criterion A', 'Exact criterion B'];
  h.plan.nodes[0].acceptance = criteria;
  h.member('another-private-node');
  const mine = await h.call(w.id, 'plan_status');
  assert.equal(mine.hasPlan, true);
  assert.deepEqual(mine.assignment.criteria, criteria);
  assert.equal(mine.assignment.cwd, w.cwd);
  assert.equal(mine.assignment.attemptId, w.plan.attemptId);
  assert.doesNotMatch(JSON.stringify(mine), /another-private-node/);
  const inspect = await h.call(w.id, 'inspect_context', { include_work: true, plan_revision: 1 });
  assert.deepEqual(inspect.assignment, mine.assignment);
  assert.equal(inspect.workAssessment, undefined);
  const control = await h.call('lead', 'inspect_context', { include_work: true, plan_revision: 1 });
  assert.equal(control.hasPlan, true);
  assert.deepEqual(control.nodes[0].clarification, { to: w.id, expected_turn: 1, plan_revision: 1, subtype: 'requirements_clarification' });
  await assert.rejects(h.call(w.id, 'worker_done', { status: 'done', summary: 'incomplete', attemptId: w.plan.attemptId,
    criteria: [criteria[0]] }), e => e.status === 409 && e.message.includes('plan_status'));
  assert.equal(h.plan.nodes[0].state, 'running');
  w.plan.attemptId = 'outdated';
  await assert.rejects(h.call(w.id, 'plan_status'), { status: 409 });
});

async function reportFixture(t, access = 'read') {
  const h = fixture(t, { plain: true });
  const ws = { id: 'ws', path: h.cwd, isGit: false };
  h.store.db.workspaces.push(ws);
  const worker = h.member('worker');
  const node = h.plan.nodes[0];
  node.access = worker.plan.access = access;
  node.acceptance = ['checked'];
  worker.plan.baseline = await plainFolderEvidence(ws, h.cwd, [], { files: true });
  const report = (summary, status = 'done', authorized) => h.call(worker.id, 'worker_done', {
    status, summary, attemptId: 'worker', criteria: ['checked'],
  }, authorized);
  return { ...h, worker, node, report };
}

test('only a current Harness shell veto prevents retrying a failed read assignment', async t => {
  const h = fixture(t, { plain: true });
  h.store.db.workspaces.push({ id: 'ws', path: h.cwd, isGit: false });
  const worker = h.member('reader', { launcherId: 'gigacode', transport: 'acp', status: 'failed', readOnly: true });
  const node = h.plan.nodes[0];
  node.state = 'failed';
  const view = async () => (await h.call('lead', 'plan_status')).nodes[0];
  const tool = { name: 'run_shell_command', status: 'error', mcpAttempt: node.attemptId };
  const record = (id, fields) => h.store.putMessage(worker.id, { id, turn: 1, kind: 'tool', tool: { ...tool, ...fields } });
  assert.equal((await view()).retryable, true);
  record('bad-data', { output: 'Harness не подтвердил разрешение на вызов инструмента.' });
  assert.equal((await view()).retryable, true);
  record('other', { workspaceDenied: true, mcpAttempt: 'stale' });
  assert.equal((await view()).retryable, true);
  record('denied', { workspaceDenied: true });
  record('check-grant', { name: 'mcp__harness__workspace_ops', input: { action: 'areas' }, status: 'ok' });
  record('report', { name: 'mcp__harness__worker_done', status: 'ok' });
  assert.equal((await view()).retryable, false);
  record('different-failure', { name: 'read_file' });
  assert.equal((await view()).retryable, true);
});

test('direct plan mail holds worker_done until the queued or in-flight message is received', async t => {
  const h = await reportFixture(t);
  const request = { to: 'worker', body: 'Check the source again', client_op_id: 'source' };
  await h.call('lead', 'send_message', request);
  t.mock.method(h.sessions, 'isRunning', id => id === h.worker.id);
  assert.equal((await h.report('too early')).state, 'input_pending');
  const items = h.worker.queue.splice(0);
  h.store.db.steerInFlight = { worker: { turn: 1, items } };
  assert.equal((await h.report('still early')).state, 'input_pending');
  assert.equal(h.node.state, 'running');
  delete h.store.db.steerInFlight.worker;
  assert.equal((await h.report('reviewed')).state, 'accepted');
});

test('peer question survives the end of the turn and matches only the addressed attempt, once', async t => {
  const h = await reportFixture(t);
  const peer = h.member('peer');
  h.member('other');
  const request = { to: peer.id, body: 'Which field?', expect_reply: true, client_op_id: 'field' };
  const sent = await h.call('worker', 'send_message', request);
  assert.equal(sent.requestId, peer.queue[0].agentMessage.requestId);
  assert.equal((await h.call('worker', 'send_message', request)).requestId, sent.requestId);
  assert.equal((await h.report('too early')).state, 'waiting_reply');
  h.sessions.hooks.turnEnded(h.worker, { turn: 1, queueEmpty: true });
  assert.equal(h.node.state, 'running');
  const reply = { to: 'worker', body: 'items', reply_to: sent.requestId, client_op_id: 'answer' };
  await assert.rejects(h.call('other', 'send_message', reply), { status: 409 });
  await assert.rejects(h.call('peer', 'send_message', { ...reply, reply_to: 'wrong' }), { status: 409 });
  await h.restart();
  const answer = await h.call('peer', 'send_message', reply);
  assert.equal((await h.call('peer', 'send_message', reply)).receipt.id, answer.receipt.id);
  const worker = h.get('worker');
  assert.equal(worker.peerWait, undefined);
  assert.equal(worker.queue.length, 1);
  assert.equal(worker.queue[0].agentMessage.replyTo, sent.requestId);
  assert.equal((await h.report('reply still queued')).state, 'input_pending');
});

test('a repeated open peer question returns the original receipt across restart without a new delivery or deadline', async t => {
  const h = fixture(t);
  const author = h.member('author', { status: 'running' });
  const peer = h.member('peer');
  h.member('other');
  const ask = extra => h.call(author.id, 'send_message', { to: peer.id, body: 'Which field?', expect_reply: true, ...extra });
  const sent = await ask({ client_op_id: 'first' });
  assert.equal(sent.state, 'awaiting_reply');
  assert.equal(sent.deadlineAt, author.peerWait.deadlineAt);
  assert.equal((await h.call('lead', 'plan_status')).nodes[0].clarification, undefined);
  const conflict = e => e.status === 409 && e.details?.execution === 'not_executed' && e.details.reason === 'peer_reply_pending';
  await assert.rejects(ask({ to: 'other' }), conflict);
  await assert.rejects(ask({ body: 'Which other field?' }), conflict);
  await assert.rejects(ask({ subtype: 'read_request', plan_revision: 1 }), conflict);
  assert.equal(h.get('other').queue.length, 0);
  author.status = 'idle';
  await h.restart();
  for (const client_op_id of ['first', 'second']) {
    const repeated = await ask({ client_op_id });
    assert.equal(repeated.duplicate, true);
    assert.equal(repeated.requestId, sent.requestId);
    assert.equal(repeated.deadlineAt, sent.deadlineAt);
    assert.deepEqual(repeated.receipt, sent.receipt);
  }
  assert.equal(h.get('peer').queue.length, 1);
  assert.equal(h.sessions.messages(author.id).filter(m => m.outgoingMessage).length, 1);
  await h.call('peer', 'send_message', { to: author.id, reply_to: sent.requestId, body: 'items' });
  assert.equal(h.get('author').peerWait, undefined);
  assert.notEqual((await ask({ client_op_id: 'third' })).requestId, sent.requestId);
});

test('a plan question provides an executable Harness reply shape on both delivery paths', async t => {
  const h = await reportFixture(t);
  const peer = h.member('peer', { launcherId: 'gigacode' });
  const sent = await h.call('worker', 'send_message', { to: peer.id, body: 'Which field?', expect_reply: true });
  const item = peer.queue[0];
  const prompt = steerInput(item);
  const inTurn = JSON.parse(steerReply('receipt', [item]).split('\n').at(-1)).messages[0];
  assert.deepEqual(inTurn, prompt);
  assert.equal(prompt.replyTool, 'mcp__harness__send_message');
  assert.deepEqual(prompt.reply, { to: 'worker', reply_to: sent.requestId, body: '' });
  await assert.rejects(h.call('peer', 'send_message', { ...prompt.reply, message: 'items' }),
    e => e.status === 400 && e.details.execution === 'not_executed' && /body.*reply_to/.test(e.details.hint));
  assert.equal(h.worker.queue.length, 0);
  const answer = { ...prompt.reply, body: 'items' };
  assert.equal((await h.call('peer', 'send_message', answer)).accepted, true);
  assert.equal(h.worker.queue.length, 1);
  assert.equal(steerInput(h.worker.queue[0]).reply, undefined);
  assert.equal(h.worker.peerWait, undefined);
});

test('a concurrent note cannot answer a question and a stopped worker cannot be woken by a late reply', async t => {
  const h = await reportFixture(t);
  h.member('peer');
  const { requestId } = await h.call('worker', 'send_message', { to: 'peer', body: 'Which field?', expect_reply: true });
  h.sessions.hooks.turnEnded(h.worker, { turn: 1, queueEmpty: true });
  const stop = { session_id: 'worker', expected_turn: 1, plan_revision: 1 };
  await assert.rejects(h.call('lead', 'worker_stop', { ...stop, expected_turn: 2 }), { status: 409 });
  await h.call('peer', 'send_message', { to: 'worker', body: 'Separate note' });
  assert.equal(h.worker.peerWait.requestId, requestId);
  assert.equal(h.worker.queue[0].agentMessage.replyTo, undefined);
  assert.equal((await h.call('lead', 'worker_stop', stop)).stopped, true);
  assert.equal(h.node.state, 'cancelled');
  await assert.rejects(h.call('peer', 'send_message', { to: 'worker', body: 'items', reply_to: requestId }), { status: 409 });
});

test('ending the recipient attempt ends a parked wait without restarting the sender', async t => {
  const h = await reportFixture(t);
  const peer = h.member('peer');
  await h.call('worker', 'send_message', { to: peer.id, body: 'Which field?', expect_reply: true });
  h.sessions.hooks.turnEnded(h.worker, { turn: 1, queueEmpty: true });
  h.sessions.stop(peer.id, { byUser: true });
  await waitFor(() => h.node.state === 'blocked');
  assert.match(h.node.reason, /без ответа/);
  assert.equal(h.worker.peerWait, undefined);
  assert.equal(h.worker.turnCount, 1);
  await h.restart();
  assert.equal(h.get('worker').peerWait, undefined);
  assert.equal(h.get('worker').queue.length, 0);
});

test('an unanswered peer request expires without restarting either worker', async t => {
  const h = await reportFixture(t);
  const peer = h.member('peer');
  await h.call('worker', 'send_message', { to: peer.id, body: 'What version?', expect_reply: true });
  h.worker.peerWait.deadlineAt = Date.now() - 1;
  const reply_to = h.worker.peerWait.requestId;
  await assert.rejects(h.call('peer', 'send_message', { to: 'worker', reply_to, body: 'too late' }), { status: 409 });
  assert.equal(h.worker.queue.length, 0);
  const live = t.mock.method(h.sessions, 'isRunning', () => true);
  h.sessions.hooks.turnEnded(h.worker, { turn: 1, queueEmpty: true });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(h.node.state, 'running');
  live.mock.restore();
  h.sessions.hooks.turnReleased(h.worker);
  await waitFor(() => h.node.state === 'blocked');
  assert.equal(h.node.state, 'blocked');
  assert.match(h.node.reason, /ответ коллеги/);
  assert.equal(h.worker.turnCount, 1);
  assert.equal(peer.queue.length, 1);
});

test('auto-resume never resubmits an assignment with a tracked background shell', async t => {
  const h = await reportFixture(t);
  const s = h.worker;
  const identity = await plainFolderIdentity(h.store.db.workspaces.find(w => w.id === 'ws'));
  h.plan.baselines = { ws: identity };
  s.plainRootId = identity.rootId;
  h.node.plainBaseline = s.plan.baseline;
  h.config.recovery = { autoResume: true };
  s.bgShells = ['command'];
  h.store.putMessage(s.id, { id: 'command', sessionId: s.id, at: Date.now(), turn: s.turnCount, kind: 'tool', text: '',
    tool: { id: 'shell', name: 'run_shell_command', status: 'ok', bgShell: { attemptId: s.plan.attemptId, state: 'running',
      statusFile: path.join(h.cwd, 'not-created'), startedAt: Date.now() } } });
  await h.sessions.resumeRuns();
  assert.equal(s.queue.length, 0);
  assert.equal(h.owner.queue.length, 0);
  assert.ok(!h.node.unknown);
  assert.equal(s.plan.attemptId, 'worker');
});

test('a completed shell reaches only its active plan attempt once, even without a wait phrase', async t => {
  for (const mode of ['current', 'replaced', 'stopped']) {
    const h = await reportFixture(t);
    const s = h.worker;
    const identity = await plainFolderIdentity(h.store.db.workspaces.find(w => w.id === 'ws'));
    h.plan.baselines = { ws: identity };
    s.plainRootId = identity.rootId;
    h.node.plainBaseline = s.plan.baseline;
    s.shellWakes = [{ text: 'recorded result', during: true, at: Date.now(),
      attemptId: mode === 'replaced' ? 'old' : s.plan.attemptId }];
    if (mode === 'stopped') s.status = 'stopped';
    await h.sessions.resumeRuns();
    await h.sessions.resumeRuns();
    assert.deepEqual(s.queue.map(m => m.text), mode === 'current' ? ['recorded result'] : [], mode);
    assert.equal(s.shellWakes.length, 0);
    if (mode === 'stopped') assert.equal(h.node.state, 'cancelled');
    else {
      assert.equal(h.node.state, 'recovering', h.node.reason);
      assert.equal(h.node.recovery.kind, mode === 'current' ? 'queued' : 'interrupted');
      assert.equal(h.owner.queue.length, 0);
    }
  }
});

test('ending a worker turn while its shell runs does not block the step or ask the lead to repeat it', async t => {
  for (const stage of ['running', 'wake', 'stop', 'no command']) {
    const h = await reportFixture(t);
    const s = h.worker;
    s.autoReport = true;
    if (stage === 'running' || stage === 'stop') s.bgShells = ['command'];
    if (stage === 'wake') s.shellWakes = [{ text: 'result', at: Date.now(), during: true, attemptId: s.plan.attemptId }];
    h.sessions.hooks.turnEnded(s, { turn: s.turnCount, queueEmpty: true, stopped: stage === 'stop' });
    if (stage === 'stop' || stage === 'no command') {
      assert.equal(h.node.state, stage === 'stop' ? 'cancelled' : 'blocked');
      continue;
    }
    assert.equal(h.node.state, 'running', stage);
    assert.equal(h.owner.queue.length, 0);
    assert.equal(s.report, undefined);
    s.bgShells = [];
    s.shellWakes = [];
    assert.equal((await h.report('result verified')).state, 'accepted');
  }
});

test('a plan report waits for a running command or an in-turn message, without settling or starting another attempt', async t => {
  for (const mode of ['shell', 'result', 'input', 'delivering', 'while reading']) {
    const h = await reportFixture(t);
    const note = { id: 'n', text: 'private correction', from: 'user', deliveryMode: 'steer', inBandTurn: h.worker.turnCount };
    if (mode === 'shell') h.worker.bgShells = ['command'];
    if (mode === 'result') h.worker.shellWakes = [{ text: 'result', at: Date.now(), during: true, attemptId: h.worker.plan.attemptId }];
    if (mode === 'input') h.worker.queue.push(note);
    if (mode === 'delivering') h.store.db.steerInFlight = { worker: { turn: h.worker.turnCount, items: [note] } };
    if (mode === 'while reading') {
      const read = fs.promises.readdir;
      const gate = t.mock.method(fs.promises, 'readdir', async (file, ...args) => {
        if (file === h.cwd) {
          gate.mock.restore();
          h.worker.queue.push(note);
        }
        return read(file, ...args);
      });
    }
    const deferred = await h.report('premature');
    assert.equal(deferred.state, ['shell', 'result'].includes(mode) ? 'waiting_command' : 'input_pending', mode);
    assert.equal(deferred.ok, false);
    assert.doesNotMatch(JSON.stringify(deferred), /private correction/);
    assert.equal(h.node.state, 'running');
    assert.equal(h.worker.report, undefined);
    assert.equal(h.worker.plan.attemptId, 'worker');
    h.worker.queue = [];
    h.worker.bgShells = [];
    h.worker.shellWakes = [];
    delete h.store.db.steerInFlight;
    assert.equal((await h.report('checked')).state, 'accepted', mode);
    assert.equal(h.worker.report.summary, 'checked');
  }
});

test('worker_done rechecks authority after a snapshot, including Stop and attempt replacement', async t => {
  for (const mode of ['stop', 'stopping', 'revoked', 'replacement', 'new turn', 'write review', 'write scope']) {
    const writer = mode.startsWith('write');
    const h = await reportFixture(t, writer ? 'write' : 'read');
    if (writer) {
      h.worker.writerRoot = h.cwd;
      h.node.taskId = h.worker.taskId = 'task';
      h.store.db.tasks.push({ id: 'task', assigneeSessionId: h.worker.id, ports: [] });
      h.node.plainBaseline = h.worker.plan.baseline;
      if (mode === 'write scope') h.node.writePaths = ['result.txt'];
    }
    let active = true;
    // The empty project has one readdir per snapshot. The writer also verifies its scope.
    let remaining = mode === 'write scope' ? 2 : 1;
    const original = fs.promises.readdir;
    const gate = t.mock.method(fs.promises, 'readdir', async (file, ...args) => {
      if (file === h.cwd && --remaining === 0) {
        gate.mock.restore();
        if (mode === 'stop') h.sessions.stop(h.worker.id, { byUser: true });
        if (mode === 'stopping') h.worker.stopping = true;
        if (mode === 'revoked' || writer) active = false;
        if (mode === 'replacement') h.node.attemptId = h.worker.plan.attemptId = 'new';
        if (mode === 'new turn') h.worker.turnCount++;
      }
      return original(file, ...args);
    });
    await assert.rejects(h.report('late', 'done', () => active), { status: 409 }, mode);
    assert.equal(remaining, 0, mode);
    assert.equal(h.node.state, mode === 'stop' ? 'cancelled' : 'running');
    assert.equal(h.worker.report, undefined);
    assert.ok(!h.worker.turnFlags?.reported);
  }
});

test('concurrent worker_done keeps the winning report and only one delivery for a plan attempt', async t => {
  for (const access of ['read', 'write']) {
    const h = await reportFixture(t, access);
    const late = h.report('late');
    await h.report('failure', 'failed');
    assert.deepEqual(await late, { ok: true, duplicate: true, state: 'failed' });
    assert.equal(h.node.state, 'failed');
    assert.equal(h.worker.status, 'failed');
    assert.equal(h.worker.report.summary, 'failure');
    assert.equal(h.owner.queue.length, 1);
  }
});

test('concurrent successful worker_done and a retry preserve the original accepted read evidence', async t => {
  const h = await reportFixture(t);
  const replies = await Promise.all([h.report('one'), h.report('two')]);
  assert.equal(replies.filter(r => r.duplicate).length, 1);
  assert.ok(replies.every(r => r.state === 'accepted'));
  assert.deepEqual(await h.report('retry'), { ok: true, duplicate: true, state: 'accepted' });
  assert.equal(h.worker.report.summary, h.node.evidence.summary);
});

test('review access ends with the assigned checks for every read-only role, including tester', t => {
  const h = fixture(t);
  h.store.db.workspaces.push({ id: 'ws', path: h.cwd });
  Object.assign(h.owner, { approvalMode: 'auto', workRoute: { state: 'ready', executionMode: 'team' } });
  const profile = { launcher: 'gigacode', approvalMode: 'auto', transport: 'acp', userSettingsPath: path.join(h.cwd, 'absent') };
  const workers = ['reviewer', 'auditor', 'tester', 'writer'].map(role => {
    const readOnly = role !== 'writer';
    const w = h.member(role, { approvalMode: 'auto', readOnly });
    const node = h.plan.nodes.at(-1);
    node.teamRole = readOnly ? role : 'tester';
    if (readOnly) w.plan.reviewChecks = true;
    else node.access = w.plan.access = 'write';
    return w;
  });
  h.owner.orchestrationPlan = h.plan;
  for (const w of workers) {
    const tools = () => h.sessions.rootToolsFor(w, profile);
    if (!w.readOnly) {
      assert.ok(tools().includes('run_shell_command'));
      continue;
    }
    assert.deepEqual(tools(), ['run_shell_command'], w.id);
    h.plan.nodes.find(n => n.id === w.id).state = 'accepted';
    assert.deepEqual(tools(), [], w.id);
  }
});

test('a lead can pass the exact inspection arguments from the plan or list without copying extra properties', async t => {
  const h = fixture(t);
  const worker = h.member('writer', { status: 'done', report: { status: 'done' } });
  const node = h.plan.nodes[0];
  node.state = 'accepted';
  h.plan.settledAt = Date.now();
  const row = (await h.call('lead', 'plan_status')).nodes[0];
  const listed = (await h.call('lead', 'worker_list')).find(entry => entry.id === worker.id);
  assert.deepEqual(row.inspect, { session_id: worker.id });
  assert.deepEqual(listed.inspect, row.inspect);
  const first = await h.call('lead', 'worker_inspect', row.inspect);
  assert.equal(first.id, worker.id);
  assert.equal(first.report.status, 'done');
  assert.equal(first.queued, 0);
  await h.call('lead', 'send_message', { to: worker.id, body: 'Which files did you check?' });
  assert.equal((await h.call('lead', 'worker_inspect', listed.inspect)).queued, 1);
  await assert.rejects(h.call('lead', 'worker_inspect', { ...row.inspect, node_id: node.id }), { status: 400 });
  h.add('outside');
  await assert.rejects(h.call('outside', 'worker_inspect', row.inspect), { status: 403 });
  node.attemptId = 'superseded';
  assert.equal((await h.call('lead', 'plan_status')).nodes[0].inspect, undefined);
});

test('accepted chats agree on delivery in plan_status, contacts and send_message', async t => {
  const h = fixture(t);
  const w = h.member('worker', { status: 'done', report: { status: 'done' } });
  const node = h.plan.nodes[0];
  node.state = 'accepted';
  h.plan.settledAt = Date.now();
  const check = async expected => {
    const status = (await h.call('lead', 'plan_status')).nodes[0];
    assert.equal(status.canMessage, expected);
    assert.equal(status.clarification, undefined);
    const { contacts } = await h.call('lead', 'worker_list', { scope: 'contacts' });
    assert.equal(contacts.some(c => c.sessionId === w.id), expected);
  };
  await check(true);
  assert.equal((await h.call('lead', 'send_message', { to: w.id, body: 'Explain your result' })).accepted, true);
  assert.equal(w.queue.length, 1);
  assert.equal(node.state, 'accepted');
  w.archived = true;
  await check(false);
  w.archived = false;
  node.attemptId = 'different';
  await check(false);
});

test('a live clarification can omit its revision only for a matching initial attempt', async t => {
  const h = fixture(t);
  const w = h.member('worker', { status: 'running' });
  const message = { to: w.id, expected_turn: 1, subtype: 'requirements_clarification', body: 'Check the assigned path' };
  await assert.rejects(h.call('lead', 'send_message', { ...message, expected_turn: 0 }),
    e => e.status === 409 && e.details?.reason === 'stale_turn' && e.details.execution === 'not_executed');
  assert.equal((await h.call('lead', 'send_message', message)).accepted, true);
  assert.equal(w.queue.length, 1);
  h.plan.revision = 2;
  await assert.rejects(h.call('lead', 'send_message', { ...message, body: 'late' }), { status: 409 });
  assert.equal(w.queue.length, 1);
});

test('ordinary info can pin the active turn and revision without changing message priority or waking a closed worker', async t => {
  const h = fixture(t);
  const w = h.member('worker', { status: 'running' });
  const info = { to: w.id, expected_turn: 1, plan_revision: 1, subtype: 'info', body: 'Записано.' };
  assert.equal((await h.call('lead', 'send_message', info)).accepted, true);
  assert.equal(w.queue[0].agentMessage.subtype, 'info');
  w.turnCount++;
  await assert.rejects(h.call('lead', 'send_message', info), { status: 409 });
  assert.equal(w.queue.length, 1);
});

test('a late correction or stop cannot restart a finished worker or affect the next turn', async t => {
  const h = fixture(t);
  const w = h.member('worker', { status: 'running', turnStartedAt: Date.now() - 60000 });
  h.sessions.hooks.workerProgress(w, 'stall');
  assert.equal(h.owner.queue[0].agentMessage.planRevision, 1);
  const send = (turn, revision) => h.call('lead', 'send_message', {
    to: w.id, expected_turn: turn, plan_revision: revision, subtype: 'requirements_clarification', body: 'Проверь только расчёт.',
  });
  const stop = turn => h.call('lead', 'worker_stop', { session_id: w.id, expected_turn: turn, plan_revision: 1 });
  await assert.rejects(send(1, 0), { status: 409 });
  assert.equal((await send(1, 1)).accepted, true);
  assert.equal(w.queue[0].agentMessage.priority, 'important');
  w.turnCount++;
  await assert.rejects(send(1, 1), { status: 409 });
  await assert.rejects(stop(1), { status: 409 });
  w.report = { status: 'done' };
  await assert.rejects(send(2, 1), { status: 409 });
  await assert.rejects(stop(2), { status: 409 });
  assert.equal(w.queue.length, 1);
  assert.equal(w.report.status, 'done');
});

test('supervision keeps protected sessions, archived owners and stale assignments isolated', t => {
  const h = fixture(t);
  const w = h.member('worker', { status: 'running' });
  for (const flag of ['blindReview', 'workflowVerifier', 'sddParticipant', 'acpRecovery', 'targetRepair']) {
    w[flag] = true;
    h.sessions.hooks.workerProgress(w, 'repeat');
    delete w[flag];
  }
  h.owner.archived = true;
  h.sessions.hooks.workerProgress(w, 'stall');
  h.owner.archived = false;
  w.plan.attemptId = 'old';
  h.sessions.hooks.workerProgress(w, 'repeat');
  assert.equal(h.owner.queue.length, 0);
});

test('scoped broadcast traverses nested workers once and excludes busy chats from @idle', async t => {
  const h = fixture(t);
  for (let i = 0; i < 50; i++) h.add('w' + i, i ? 'w' + (i - 1) : 'lead',
    i % 2 ? {} : { waitingFor: 'permission' });
  h.add('outside');
  const result = await h.call('lead', 'send_message', { to: '@idle', body: 'status?' });
  assert.deepEqual(result.targets.map(r => r.target), Array.from({ length: 25 }, (_, i) => 'w' + (2 * i + 1)));
  assert.ok(result.targets.every(r => r.accepted));
  assert.equal(h.get('outside').queue.length, 0);
  h.owner.parentId = 'w49';
  await assert.rejects(h.call('lead', 'send_message', { to: 'outside', body: 'no' }), { status: 403 });
});

test('only the direct owner receives a stop, once per turn, even for an idle child', async t => {
  const h = fixture(t);
  const parent = h.add('parent', 'lead', { waitingFor: 'permission' });
  const worker = h.add('worker', parent.id, { ephemeral: true, askedParent: true, title: 'secret-title' });
  const sibling = h.add('sibling', parent.id);
  const outsider = h.add('outside');
  h.sessions.stop(worker.id);
  h.sessions.stop(worker.id);
  assert.equal(parent.queue.length, 1);
  const notice = parent.queue[0];
  assert.equal(notice.agentMessage.subtype, 'worker_stopped');
  assert.equal(notice.agentMessage.senderSessionId, worker.id);
  assert.equal(notice.agentMessage.status, 'stopped');
  assert.doesNotMatch(notice.text, /secret-title/);
  for (const other of [h.owner, sibling, outsider]) assert.equal(other.queue.length, 0);
  await h.restart();
  h.sessions.stop(worker.id);
  assert.equal(h.get(parent.id).queue.length, 1);
  Object.assign(h.get(worker.id), { turnCount: 2, status: 'idle' });
  h.sessions.stop(worker.id);
  assert.equal(h.get(parent.id).queue.length, 2);
});

test('a stop request is not a completion, and the final hook cannot duplicate the stopped report', async t => {
  const h = fixture(t);
  h.owner.waitingFor = 'permission';
  const worker = h.add('worker', 'lead', { status: 'running', ephemeral: true, askedParent: true });
  h.store.putMessage(worker.id, { id: 'output', sessionId: worker.id, kind: 'assistant', text: 'partial-private-output', turn: 1 });
  const hooks = h.sessions.hooks;
  hooks.stopRequested(worker);
  Object.assign(worker, { status: 'stopped', stopping: true });
  hooks.sessionChanged(worker);
  assert.equal(h.owner.queue.length, 0);
  worker.stopping = false;
  hooks.sessionChanged(worker);
  hooks.turnEnded(worker, { turn: 1, queueEmpty: true, stopped: true });
  assert.equal(worker.report.status, 'stopped');
  assert.equal(worker.askedParent, false);
  assert.doesNotMatch(JSON.stringify(h.owner.queue), /partial-private-output/);
  await h.restart();
  assert.equal(h.get('lead').queue.length, 1);
});

test('an archived owner records one passive stop without a new turn, shutdown is silent', async t => {
  const h = fixture(t);
  h.owner.archived = true;
  const worker = h.add('worker', 'lead');
  h.sessions.stop(worker.id);
  h.sessions.stop(worker.id);
  const other = h.add('shutdown', 'lead');
  h.sessions.hooks.stopRequested(other, { shutdown: true });
  other.status = 'stopped';
  h.sessions.hooks.sessionChanged(other);
  await h.restart();
  const notices = h.store.messages('lead').filter(m => m.agentMessage?.subtype === 'worker_stopped');
  assert.deepEqual(notices.map(m => m.from), [worker.id]);
  assert.equal(h.get('lead').queue.length, 0);
  assert.equal(h.get('lead').archived, true);
});

for (const committed of [false, true]) {
  test('stop receipt survives restart after failure ' + (committed ? 'after' : 'before') + ' queue commit', async t => {
    const h = fixture(t);
    h.owner.waitingFor = 'permission';
    const worker = h.add('worker', 'lead');
    const deliver = h.sessions.deliver;
    t.mock.method(h.sessions, 'deliver', (...args) => {
      if (committed) deliver(...args);
      throw new Error('delivery lost');
    });
    h.sessions.stop(worker.id);
    assert.equal(h.owner.queue.length, committed ? 1 : 0);
    await h.restart();
    await h.restart();
    assert.equal(h.get('lead').queue.length, 1);
    assert.equal(h.get('lead').queue[0].agentMessage.subtype, 'worker_stopped');
    assert.deepEqual(h.store.db.pendingWorkerStops, {});
  });
}

test('stop replay cannot follow a reassignment or expose isolated roles', async t => {
  const h = fixture(t);
  const other = h.add('other');
  for (const fields of [{ blindReview: true }, { role: 'reviewer' }, { workflowVerifier: {} }, { targetRepair: {} }]) {
    const isolated = h.add('isolated' + h.store.db.sessions.length, 'lead', fields);
    h.sessions.stop(isolated.id);
  }
  assert.equal(h.owner.queue.length, 0);
  const worker = h.add('worker', 'lead');
  t.mock.method(h.sessions, 'deliver', () => { throw new Error('unavailable'); });
  h.sessions.stop(worker.id);
  worker.parentId = other.id;
  await h.restart();
  for (const id of ['lead', 'other']) assert.equal(h.get(id).queue.length, 0);
  assert.deepEqual(h.store.db.pendingWorkerStops, {});
});

test('physical and plan peers see safe background state on demand, even after worker stop', async t => {
  const h = fixture(t);
  h.owner.waitingFor = 'permission';
  const worker = h.member('worker', { bgShells: ['active'], lastEventKind: 'tool' });
  h.member('peer');
  h.add('outside');
  h.add('review', 'lead', { role: 'reviewer' });
  for (const [id, state, endedAt] of [['ended', 'cancelled', 42], ['short', 'completed', 30], ['active', 'running']]) {
    h.store.putMessage(worker.id, { id, sessionId: worker.id, kind: 'tool', turn: 1, at: 2,
      tool: { input: { args: 'private-args' }, output: 'private-stdout', bgShell: {
        state, pid: 12345678, command: 'private-command', tail: 'private-tail', outputFile: 'private-log',
        endedAt,
      } } });
  }
  const physical = async id => (await h.call(id, 'worktree_peers')).peers;
  const before = (await physical('peer')).find(p => p.id === worker.id);
  assert.equal(before.background.active, 1);
  assert.equal(h.owner.queue.length, 0);
  h.sessions.stop(worker.id);
  const views = [
    (await physical('peer')).find(p => p.id === worker.id),
    (await h.call('peer', 'worktree_peers', { scope: 'team' })).members.find(m => m.sessionId === worker.id),
    await h.call('lead', 'worker_inspect', { session_id: worker.id }),
  ];
  assert.equal(views[2].state, 'stopped');
  for (const view of views) {
    assert.equal(view.status, 'stopped');
    assert.deepEqual(view.background, { active: 1, last: { state: 'stopped', endedAt: 42 }, lastStoppedAt: 42 });
    assert.doesNotMatch(JSON.stringify(view), /private-|12345678/);
  }
  assert.deepEqual(await physical('outside'), []);
  assert.deepEqual(await physical('review'), []);
  await assert.rejects(h.call('outside', 'worker_inspect', { session_id: worker.id }), { status: 403 });
  assert.equal(h.get('peer').queue.length, 0);
  assert.equal(h.owner.queue.filter(item => item.agentMessage?.subtype === 'worker_stopped').length, 1);
});

test('a cancelled shell is visible to an idle sibling on request, without waking the team', async t => {
  const h = fixture(t);
  const worker = h.add('worker', 'lead', { title: 'private-title' });
  const sibling = h.add('sibling', 'lead');
  h.store.putMessage(worker.id, { id: 'shell', sessionId: worker.id, kind: 'tool', turn: 1, at: 2,
    tool: { bgShell: { command: 'private-command', state: 'cancelled', endedAt: 123, tail: 'private-tail' } } });
  h.sessions.hooks.claimBackgroundSettled(worker);
  h.sessions.hooks.sessionChanged(worker);
  const { peers } = await h.call(sibling.id, 'worktree_peers');
  assert.equal(peers.length, 1);
  assert.equal(peers[0].status, 'idle');
  assert.equal(peers[0].background.lastStoppedAt, 123);
  assert.equal(peers[0].background.active, 0);
  assert.doesNotMatch(JSON.stringify(peers), /private-/);
  assert.equal(sibling.queue.length + h.owner.queue.length, 0);
});

test('paged team shows real activity, queues peer mail and preserves its receipt on restart', async t => {
  const h = fixture(t);
  for (let i = 0; i < 28; i++) h.member('w' + i);
  const busy = h.get('w26');
  Object.assign(busy, { status: 'running', waitingFor: 'permission' });
  const members = [];
  let offset = 0;
  do {
    const page = await h.call('w0', 'worktree_peers', { scope: 'team', offset });
    members.push(...page.members);
    offset = page.nextOffset;
  } while (offset != null);
  assert.equal(new Set(members.map(m => m.sessionId)).size, 29);
  const peer = members.find(m => m.sessionId === busy.id);
  assert.equal(peer.waitingFor, 'permission');
  assert.equal(peer.status, 'running');
  assert.equal(peer.canMessage, true);
  const tools = h.tools('w0');
  for (const name of ['ask', 'worktree_peers', 'send_message']) assert.ok(tools.includes(name));
  for (const name of ['mcp_enable', 'resolve_approval', 'worker_start', 'worktree_claim']) assert.ok(!tools.includes(name));
  h.add('outside');
  const message = { to: busy.id, body: 'Which revision?', subtype: 'read_request', plan_revision: 1, client_op_id: 'read' };
  await assert.rejects(h.call('w0', 'mcp_enable', { server: 'private' }), { status: 403 });
  await assert.rejects(h.call('w0', 'resolve_approval', { approval_id: 'private', decision: 'allow_once' }), { status: 403 });
  await assert.rejects(h.call('w0', 'send_message', { ...message, plan_revision: 0 }), { status: 409 });
  await assert.rejects(h.call('w0', 'send_message', { ...message, to: 'outside' }), { status: 403 });
  const sent = await h.call('w0', 'send_message', message);
  assert.equal(sent.queued, true);
  await h.restart();
  assert.equal((await h.call('w0', 'send_message', message)).receipt.id, sent.receipt.id);
  assert.equal(h.get(busy.id).queue.length, 1);
  assert.equal(h.get(busy.id).queue[0].agentMessage.senderSessionId, 'w0');
  const reply = await h.call(busy.id, 'send_message', {
    to: 'w0', body: 'Revision 42', subtype: 'dependency_result', plan_revision: 1,
  });
  assert.equal(reply.accepted, true);
  assert.equal(h.get('w0').queue[0].agentMessage.senderSessionId, busy.id);
});

test('a busy lead gets one wake across restart and cannot answer a user-only question', async t => {
  const h = fixture(t);
  h.owner.waitingFor = 'permission';
  h.add('child', 'lead');
  const ask = args => h.call('child', 'ask', args);
  const q = await ask({ question: 'Which branch?' });
  const wake = () => h.get('lead').queue.filter(m => m.agentMessage?.questionId === q.questionId);
  assert.equal(wake().length, 1);
  await h.restart();
  assert.equal(wake().length, 1);
  const answer = (request, text) => h.call('lead', 'answer_question', {
    session_id: 'child', question_id: request.questionId, expected_turn: request.expectedTurn, answer: text,
  });
  const consent = await ask({ question: 'Publish?', answer_authority: 'user' });
  await assert.rejects(answer(consent, 'yes'), { status: 403 });
  await answer(q, 'develop');
  assert.equal(h.get('child').queue[0].answerTo, q.questionId);
  assert.deepEqual((await h.call('lead', 'question_list')).map(row => row.id), [consent.questionId]);
});

test('technical answer needs a current snapshot from every source and belongs to the coordinator', async t => {
  const h = fixture(t);
  h.owner.waitingFor = 'permission';
  for (const id of ['one', 'two', 'asker', 'peer']) h.member(id);
  const snapshot = { cwd: h.cwd, ...await candidateEvidence(h.cwd) };
  for (const node of h.plan.nodes.slice(0, 2)) {
    node.state = 'accepted';
    node.evidence = { summary: 'api: v2', candidates: node.id === 'one' ? [snapshot] : [] };
  }
  const q = await h.call('asker', 'ask', { question: 'API version?', answer_authority: 'technical',
    fact_key: 'api', source_nodes: ['one', 'two'] });
  const input = { session_id: 'asker', question_id: q.questionId, expected_turn: q.expectedTurn, plan_revision: 1, answer: 'v2' };
  const answer = () => h.call('lead', 'answer_question', input);
  await assert.rejects(h.call('peer', 'answer_question', input), { status: 403 });
  await assert.rejects(answer(), { status: 409 });
  h.plan.nodes[1].evidence.candidates.push(snapshot);
  let checks = 0;
  await assert.rejects(h.call('lead', 'answer_question', input, () => ++checks === 1), { status: 403 });
  assert.equal(h.get('asker').queue.length, 0);
  assert.equal((await answer()).state, 'queued');
  assert.equal((await answer()).duplicate, true);
  assert.equal(h.get('asker').queue.filter(m => m.answerTo === q.questionId).length, 1);
  assert.equal((await h.call('peer', 'question_list'))[0].decision.answer, 'v2');
  h.plan.nodes[2].attemptId = 'replacement';
  assert.deepEqual(await h.call('peer', 'question_list'), []);
});

test('a follow-up suggests the live owner in this revision only and never broadcasts on a shared service name', async t => {
  const h = fixture(t);
  const add = (id, goal, fields) => {
    const child = h.member(id, fields);
    h.plan.nodes.at(-1).goal = goal;
    return child;
  };
  const goal = 'ledger-service проверка валютного лимита переводов';
  const right = add('correct', goal);
  add('other', 'ledger-service структура таблицы платежей');
  add('obsolete', goal, { archived: true });
  add('old', goal).plan.revision = 42;
  add('closed', goal, { report: { status: 'done' } });
  h.add('outside', 'different', { title: goal });
  const hint = text => h.sessions.hooks.assignmentHint(h.owner, [{ from: 'user', text }]);
  assert.equal(hint('Проверь ledger-service'), '');
  const match = hint('Уточнение для ledger-service проверка валютного лимита переводов');
  assert.match(match, /correct.*plan_revision=1/);
  assert.doesNotMatch(match, /obsolete|other|closed|outside|"old"/);
  assert.equal(right.queue.length, 0);
  const message = { to: right.id, body: 'Учитывай округление', plan_revision: 1, subtype: 'requirements_clarification', client_op_id: 'currency' };
  const result = await h.call('lead', 'send_message', message);
  assert.equal((await h.call('lead', 'send_message', message)).receipt.id, result.receipt.id);
  assert.equal(right.queue.length, 1);
  assert.equal(h.get('other').queue.length, 0);
});

test('GigaCode ask returns a durable receipt and queues even a twelve-minute reply exactly once', async t => {
  const h = fixture(t, { plain: true });
  h.config.orchestration.askWaitMin = 30;
  Object.assign(h.owner, { launcherId: 'gigacode', transport: 'acp', status: 'running' });
  const input = { question: 'Создать PR?', options: ['Нет', 'Да'], answer_authority: 'user' };
  const ask = args => h.call('lead', 'ask', args);
  const sent = await ask(input);
  assert.equal(sent.waitMs, 0);
  assert.equal(sent.state, 'pending');
  assert.equal(sent.delivered, 'user');
  assert.ok(sent.questionId && sent.deadlineAt > Date.now() + 12 * 60000);
  assert.equal(sent.answer, undefined);
  assert.equal((await ask(input)).questionId, sent.questionId);
  assert.equal(h.sessions.messages('lead').filter(m => m.question).length, 1);
  assert.equal(h.store.db.notifications.filter(n => n.kind === 'question').length, 1);
  assert.equal(h.owner.waitingFor, 'answer');
  const later = Date.now() + 12 * 60000;
  t.mock.method(Date, 'now', () => later);
  const reply = { questionId: sent.questionId, expectedTurn: sent.expectedTurn, answer: 'Нет' };
  h.sessions.answerQuestion('lead', reply);
  h.sessions.answerQuestion('lead', reply);
  const replay = await ask(input);
  assert.equal(replay.questionId, sent.questionId);
  assert.equal(replay.answer, undefined);
  assert.equal(h.sessions.messages('lead').filter(m => m.question).length, 1);
  assert.equal(h.store.db.notifications.filter(n => n.kind === 'question' && !n.answered).length, 0);
  assert.equal(h.owner.waitingFor, null);
  assert.deepEqual(h.owner.queue.map(m => m.answerTo), [sent.questionId]);
  assert.equal(h.sessions.messages('lead').find(m => m.id === sent.questionId).question.answerDelivery, 'queued');
});

test('ordinary GigaCode question survives restart without merging other choices or authorizing anything', async t => {
  const h = fixture(t, { plain: true });
  h.config.orchestration.askWaitMin = 30;
  Object.assign(h.owner, { launcherId: 'gigacode', transport: 'acp' });
  const input = { question: 'Отправить отчёт?', options: ['Сохранить', 'Отправить'] };
  const ask = args => h.call('lead', 'ask', args);
  const sent = await ask(input);
  assert.equal(sent.state, 'pending');
  assert.equal(sent.waitMs, 0);
  await h.restart();
  assert.deepEqual(await ask(input), sent);
  assert.notEqual((await ask({ ...input, options: ['Черновик', 'Опубликовать'] })).questionId, sent.questionId);
  const optional = await ask({ ...input, blocking: false });
  assert.equal(optional.blocking, false);
  assert.notEqual(optional.questionId, sent.questionId);
  assert.equal(h.sessions.messages('lead').filter(m => m.question).length, 3);
  assert.equal(h.store.db.notifications.filter(n => n.kind === 'question').length, 3);
  assert.equal(h.get('lead').queue.length, 0);
});

test('a live team waits for its own replies without asking the user or deciding on publication', async t => {
  const h = await reportFixture(t);
  const peer = h.member('peer', { status: 'running' });
  const sent = await h.call('worker', 'send_message', { to: peer.id, body: 'Which field?', expect_reply: true });
  h.sessions.hooks.turnEnded(h.worker, { turn: 1, queueEmpty: true });
  const ask = args => h.call('lead', 'ask', args);
  const wait = { subtype: 'wait_workers', question: 'Ждать ответа исполнителей?' };
  assert.match((await h.call('lead', 'plan_status')).hint, /автоматически/);
  for (const question of [wait.question, 'Wait for both reports?']) {
    const result = await ask({ ...wait, question });
    assert.equal(result.state, 'waiting_workers');
    assert.equal(result.waitMs, 0);
    assert.equal(result.answer, undefined);
    assert.equal(result.questionId, undefined);
  }
  assert.equal(h.worker.peerWait.requestId, sent.requestId);
  assert.equal(h.sessions.messages('lead').filter(m => m.question).length, 0);
  assert.equal(h.store.db.notifications.filter(n => n.kind === 'question').length, 0);
  await assert.rejects(ask({ ...wait, answer_authority: 'user' }), { status: 400 });
  await assert.rejects(ask({ ...wait, options: ['Сразу создать PR'] }), { status: 400 });
  peer.waitingFor = 'permission';
  assert.equal((await ask(wait)).state, 'not_waiting');
  assert.doesNotMatch((await h.call('lead', 'plan_status')).hint ?? '', /автоматически/);
  peer.waitingFor = null;
  peer.status = 'stopped';
  assert.equal((await ask(wait)).state, 'not_waiting');
  peer.status = 'running';
  assert.ok((await ask({ question: wait.question })).questionId);
  assert.equal((await ask(wait)).state, 'not_waiting');
  const choice = await ask({ question: 'Ждать ответа исполнителей или отправить отчёт клиенту?', answer_authority: 'user' });
  assert.ok(choice.questionId);
  assert.equal(h.owner.waitingFor, 'answer');
});

test('no_questions preserves one addressed decision, independent steps can proceed but done cannot', async t => {
  const h = fixture(t);
  const agent = h.add('standalone', null, { autonomy: 'no_questions' });
  const request = { question: 'Какой квартал нужен в отчёте?', blocking: true, options: ['Первый', 'Второй'] };
  const entry = await h.call(agent.id, 'ask', request);
  assert.equal(entry.state, 'blocked');
  assert.equal(entry.waitMs, 0);
  assert.ok(entry.questionId);
  assert.equal((await h.call(agent.id, 'ask', request)).questionId, entry.questionId);
  assert.equal(agent.deferredQuestionCount, 1);
  assert.notEqual(agent.waitingFor, 'answer');
  await assert.rejects(h.call(agent.id, 'worker_done', { status: 'done', summary: 'ready' }), { status: 409 });
  assert.equal(h.sessions.messages(agent.id).filter(m => m.question).length, 1);
  h.sessions.answerQuestion(agent.id, { questionId: entry.questionId, expectedTurn: entry.expectedTurn, answer: 'Второй' });
  assert.equal(agent.deferredQuestionCount, 0);
  assert.equal(agent.queue.filter(q => q.answerTo === entry.questionId).length, 1);
  const updated = await h.call(agent.id, 'ask', { ...request, options: ['Третий', 'Четвёртый'] });
  assert.notEqual(updated.questionId, entry.questionId);
  assert.equal((await h.call(agent.id, 'ask', { ...request, options: ['Второй', 'Третий'] })).state, 'blocked');
  assert.equal(agent.deferredQuestionCount, 2);
});

test('a direct worker can have a deferred user decision and a distinct question for the coordinator', async t => {
  const h = fixture(t);
  const worker = h.add('mixed', h.owner.id);
  const choice = h.sessions.openQuestion(worker.id, 'Which quarter?', undefined, { deferredUser: true, authority: { kind: 'user' } });
  const team = await h.call(worker.id, 'ask', { question: 'Which files?', answer_authority: 'coordination' });
  assert.equal(worker.waitingForCoordinator, true);
  assert.equal(worker.deferredQuestionCount, 1);
  const refs = h.sessions.view(worker).openQuestionRefs;
  assert.deepEqual(refs.filter(ref => !ref.coordinatorOnly).map(ref => ref.questionId), [choice.id]);
  assert.deepEqual(refs.filter(ref => ref.coordinatorOnly).map(ref => ref.questionId), [team.questionId]);
  await h.call('lead', 'answer_question', { question_id: team.questionId, answer: 'Only these files' });
  assert.deepEqual(h.sessions.view(worker).openQuestionRefs.map(ref => ref.questionId), [choice.id]);
});

for (const mode of ['acpInFlight', 'headlessInFlight', 'queued']) test('an answer before dispatch retires only that coordinator wake on restart: ' + mode, async t => {
  const h = fixture(t);
  const asker = h.member('waiting');
  const { questionId } = await h.call(asker.id, 'ask', { question: 'Куда положить отчёт?', answer_authority: 'coordination' });
  const wake = h.owner.queue.find(item => item.questionWake === questionId);
  assert.ok(wake?.clientMessageId);
  h.sessions.deliver('lead', { text: 'Не потерять это сообщение', clientMessageId: 'independent-input' });
  const items = h.owner.queue.splice(0);
  const flight = mode === 'queued' ? 'acpInFlight' : mode;
  (h.store.db[flight] ??= {}).lead = { turn: 1, stage: 'preparing', items };
  await h.call('lead', 'answer_question', { question_id: questionId, answer: 'В папку результатов' });
  // A pre-upgrade shutdown could persist the old wake in the queue.
  if (mode === 'queued') {
    delete h.store.db[flight].lead;
    h.owner.queue.push(...items);
    h.store.db.deliveryBySession.lead['m:' + wake.clientMessageId].state = 'queued';
  }
  await h.restart();
  const pending = h.get('lead').queue;
  assert.deepEqual(pending.map(item => item.clientMessageId), ['independent-input']);
  assert.equal(h.sessions.readDelivery('lead', wake.clientMessageId).receipt.state, 'cancelled');
  assert.equal(h.get(asker.id).queue.filter(item => item.answerTo === questionId).length, 1);
});

test('only the asking worker waits when a coordinator loses its connection', async t => {
  const h = fixture(t);
  const asker = h.member('waiting');
  const sibling = h.member('independent');
  h.owner.status = 'error';
  h.owner.acpRecovery = { state: 'required', reason: 'unknown_delivery' };
  const ask = () => h.call(asker.id, 'ask', { question: 'Куда положить отчёт?', answer_authority: 'coordination' });
  const first = await ask();
  assert.equal(first.state, 'coordinator');
  assert.equal((await ask()).questionId, first.questionId);
  assert.equal(asker.waitingForCoordinator, true);
  assert.equal(h.owner.queue.filter(item => item.questionWake === first.questionId).length, 1);
  assert.equal(sibling.waitingForCoordinator ?? false, false);
  assert.equal(sibling.queue.length, 0);
  assert.ok(!h.store.db.notifications.some(n => n.questionId === first.questionId));
  h.owner.acpRecovery = null;
  h.owner.status = 'idle';
  const answer = { question_id: first.questionId, answer: 'В папку результатов' };
  await h.call('lead', 'answer_question', answer);
  assert.equal((await h.call('lead', 'answer_question', answer)).duplicate, true);
  assert.equal(asker.waitingForCoordinator, false);
  assert.equal(asker.queue.filter(item => item.answerTo === first.questionId).length, 1);
  assert.ok(!h.owner.queue.some(item => item.questionWake === first.questionId));
});

test('coordination questions go to the owner first, then to the user on explicit escalation', async t => {
  const h = fixture(t);
  const asker = h.member('writer');
  h.member('stranger');
  const ask = question => h.call(asker.id, 'ask', { question, answer_authority: 'coordination' });
  const first = await ask('Как распределить чтение?');
  const answer = { session_id: asker.id, expected_turn: first.expectedTurn, question_id: first.questionId, plan_revision: 1 };
  assert.equal(first.state, 'coordinator');
  assert.equal(asker.waitingForCoordinator, true);
  assert.equal((await ask('Как распределить чтение?')).questionId, first.questionId);
  assert.equal(h.owner.queue.filter(item => item.questionWake === first.questionId).length, 1);
  assert.ok(!h.store.db.notifications.some(n => n.questionId === first.questionId));
  await assert.rejects(h.call('stranger', 'answer_question', { ...answer, answer: 'Сам' }), { status: 403 });
  await assert.rejects(h.call('lead', 'answer_question', { ...answer, plan_revision: 0, answer: 'Сам' }), { status: 409 });
  await h.call('lead', 'answer_question', { ...answer, answer: 'Выполни первый шаг' });
  assert.equal(asker.queue.filter(q => q.answerTo === first.questionId).length, 1);
  const second = await ask('Что должно быть первым?');
  const next = { ...answer, question_id: second.questionId, expected_turn: second.expectedTurn };
  const result = await h.call('lead', 'answer_question', { ...next, escalate_reason: 'Не определён приоритет' });
  assert.equal(result.state, 'needs_user');
  assert.equal(h.store.db.notifications.filter(n => n.questionId === second.questionId).length, 1);
  assert.equal(asker.waitingFor, 'answer');
  assert.equal(asker.waitingForCoordinator, false);
  await assert.rejects(h.call('lead', 'answer_question', { ...next, answer: 'Первое' }), { status: 403 });
  h.sessions.answerQuestion(asker.id, { questionId: second.questionId, expectedTurn: second.expectedTurn, answer: 'Второе' });
  assert.equal(asker.queue.filter(q => q.answerTo === second.questionId).length, 1);
});

test('retrying an escalated ask cannot open a second path for a coordinator to decide', async t => {
  const h = fixture(t, { plain: true });
  const worker = h.member('writer', { launcherId: 'gigacode', transport: 'acp' });
  const input = { question: 'Куда передать файл?', options: ['A', 'B'], answer_authority: 'coordination' };
  const ask = args => h.call(worker.id, 'ask', args);
  const first = await ask(input);
  await h.call('lead', 'answer_question', { question_id: first.questionId, escalate_reason: 'Выбор получателя за пользователем' });
  const retry = await ask(input);
  assert.equal(retry.questionId, first.questionId);
  assert.equal(retry.state, 'needs_user');
  assert.equal(retry.waitMs, 0);
  assert.equal(retry.answer, undefined);
  assert.equal((await ask({ ...input, answer_authority: 'user' })).questionId, first.questionId);
  await assert.rejects(h.call('lead', 'answer_question', { question_id: retry.questionId, expected_turn: retry.expectedTurn, answer: 'A' }), { status: 403 });
  assert.equal(h.sessions.messages(worker.id).filter(m => m.question).length, 1);
  assert.equal(h.store.db.notifications.filter(n => n.kind === 'question').length, 1);
  assert.equal(worker.queue.length, 0);
  assert.ok(!h.owner.queue.some(item => item.questionWake));
});

test('team asks reuse the exact choices and evidence while an answer is pending or queued', async t => {
  const h = fixture(t, { plain: true });
  h.member('source');
  const worker = h.member('reader', { launcherId: 'gigacode', transport: 'acp' });
  const ask = args => h.call(worker.id, 'ask', args);
  const coordination = { question: 'Which one?', options: ['A', 'B'], answer_authority: 'coordination' };
  const first = await ask(coordination);
  assert.notEqual((await ask({ ...coordination, options: ['C', 'D'] })).questionId, first.questionId);
  await h.call('lead', 'answer_question', { question_id: first.questionId, answer: 'A' });
  assert.equal((await ask(coordination)).questionId, first.questionId);
  assert.equal(worker.queue.filter(m => m.answerTo === first.questionId).length, 1);
  assert.ok(!h.owner.queue.some(m => m.questionWake === first.questionId));
  const technical = { question: 'Which one?', answer_authority: 'technical', fact_key: 'version', source_nodes: ['source'] };
  const fact = await ask(technical);
  assert.equal((await ask(technical)).questionId, fact.questionId);
  assert.notEqual((await ask({ ...technical, fact_key: 'schema' })).questionId, fact.questionId);
  const optional = { question: 'Which one?', blocking: false, answer_authority: 'user' };
  const choice = await ask(optional);
  assert.equal((await ask(optional)).questionId, choice.questionId);
  assert.notEqual((await ask({ ...optional, blocking: true })).questionId, choice.questionId);
});

test('a late coordination question is escalated once across restarts without losing the reply address', async t => {
  const h = fixture(t);
  const worker = h.add('worker', 'lead');
  const q = await h.call(worker.id, 'ask', { question: 'Какой порядок работ?', answer_authority: 'coordination' });
  const message = h.sessions.messages(worker.id).find(m => m.id === q.questionId);
  message.at -= 121000;
  h.store.putMessage(worker.id, message);
  h.store.commitTranscript(worker.id);
  await h.restart();
  await h.restart();
  assert.equal(h.get(worker.id).waitingForCoordinator, false);
  assert.equal(h.get(worker.id).waitingFor, 'answer');
  assert.equal(h.store.db.notifications.filter(n => n.questionId === q.questionId).length, 1);
  h.sessions.answerQuestion(worker.id, { questionId: q.questionId, expectedTurn: q.expectedTurn, answer: 'Сначала тесты' });
  assert.equal(h.get(worker.id).queue.filter(m => m.answerTo === q.questionId).length, 1);
});
