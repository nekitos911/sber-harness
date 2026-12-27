import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkWorkScope, createScheduler, prepareWorkScope, scopeFromNodes, validatePlan, withReviewCriteria } from '../server/orchestration-plan.js';

const makeNode = (id, dependencies = []) => ({ id, dependencies, goal: id, acceptance: ['checks'], workspaceId: 'ws', access: 'read' });
const specs = [makeNode('a'), makeNode('b'), makeNode('c', ['a', 'b'])];

test('contact lookup waits for an admitted peer, never for a dependent or an unrelated plan', async () => {
  const slow = Promise.withResolvers();
  const started = Promise.withResolvers();
  const other = Promise.withResolvers();
  const scheduler = createScheduler({ records: {}, save() {}, allowedWorkspace: () => true,
    launch(owner, node) {
      if (owner === 'other') return other.promise;
      if (node.id === 'b') { started.resolve(); return slow.promise; }
      return 's_' + node.id;
    } });
  const plan = scheduler.submit('owner', specs);
  await started.promise;
  scheduler.submit('other', [makeNode('b')]);
  try {
    let returned = false;
    const lookup = scheduler.waitForPeer(plan, plan.nodes[0]).then(() => { returned = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(returned, false);
    slow.resolve('s_b');
    await lookup;
    assert.equal(plan.nodes[1].sessionId, 's_b');
    assert.equal(plan.nodes[2].state, 'pending');
    assert.equal(scheduler.ownerPlan('other').nodes[0].state, 'dispatching');
  } finally {
    slow.resolve('s_b');
    other.resolve('s_other');
    await scheduler.drain();
  }
});

test('a contact lookup times out without cancelling the slow launch', async t => {
  const slow = Promise.withResolvers();
  const started = Promise.withResolvers();
  const scheduler = createScheduler({ records: {}, save() {}, allowedWorkspace: () => true,
    launch(owner, node) {
      if (node.id === 'b') { started.resolve(); return slow.promise; }
      return 's_' + node.id;
    } });
  const plan = scheduler.submit('owner', specs);
  await started.promise;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const lookup = scheduler.waitForPeer(plan, plan.nodes[0]);
    t.mock.timers.tick(12000);
    await lookup;
    assert.equal(plan.nodes[1].state, 'dispatching');
  } finally {
    t.mock.timers.reset();
    slow.resolve('s_b');
    await scheduler.drain();
  }
  assert.equal(plan.nodes[1].sessionId, 's_b');
});

test('ordinary review criteria are derived without widening the writer scope', () => {
  const author = { ...makeNode('dev'), access: 'write', writePaths: ['ledger.cjs'], acceptance: ['exports net'] };
  const verify = { ...makeNode('review', ['dev']), acceptance: ['independent check'] };
  const nodes = [author, verify];
  const input = [{ workspaceId: 'ws', access: 'write', reason: 'net', writePaths: author.writePaths, criteria: author.acceptance }];
  for (const criteria of [author.acceptance, [...author.acceptance, ...verify.acceptance]]) {
    const scope = prepareWorkScope(withReviewCriteria([{ ...input[0], criteria }], nodes), ['ws']);
    checkWorkScope(scope, nodes);
    assert.deepEqual(scope[0].readCriteria, verify.acceptance);
    assert.deepEqual(scope[0].writePaths, author.writePaths);
    assert.throws(() => checkWorkScope(scope, [{ ...author, writePaths: ['other'] }, verify]), { status: 403 });
  }
  assert.deepEqual(withReviewCriteria(input, [author, { ...verify, dependencies: [] }]), input);
  assert.deepEqual(withReviewCriteria(input, [author, { ...verify, workspaceId: 'elsewhere' }]), input);
  const explicit = [{ ...input[0], readCriteria: [] }];
  assert.deepEqual(withReviewCriteria(explicit, nodes), explicit);
});

test('derived scope preserves separate author and reviewer criteria in one project', () => {
  const author = { ...makeNode('author'), access: 'write', writePaths: ['result/report.md'], acceptance: ['report'] };
  const review = { ...makeNode('review', ['author']), teamRole: 'reviewer', acceptance: ['reviewed'] };
  const nodes = [author, review];
  const scope = prepareWorkScope(scopeFromNodes(nodes), ['ws']);
  checkWorkScope(scope, nodes);
  assert.deepEqual(scope[0].writePaths, ['result/report.md']);
  assert.deepEqual(scope[0].readCriteria, ['reviewed']);
  assert.throws(() => checkWorkScope(scope, [{ ...author, access: 'read' }, review]), { status: 409 });
  assert.throws(() => checkWorkScope(scope, [author, { ...review, access: 'write', writePaths: author.writePaths }]), { status: 409 });
  assert.throws(() => prepareWorkScope([{ ...scope[0], readCriteria: ['report'] }], ['ws'], null, scope), { status: 409 });
});

test('plans reject unknown dependencies, cyclic graphs, and unknown workspaces', () => {
  const workspace = (id) => id === 'ws';
  assert.throws(() => validatePlan([makeNode('a', ['missing'])], workspace), { status: 400 });
  assert.throws(() => validatePlan([makeNode('a', ['b']), makeNode('b', ['a'])], workspace), { status: 400 });
  assert.throws(() => validatePlan(specs, () => false), { status: 400 });
  assert.deepEqual(validatePlan(specs, workspace).map((node) => node.id), ['a', 'b', 'c']);
});

test('closing a never-started plan during an admission check prevents any later dispatch', async () => {
  const records = {};
  const starts = [];
  let release, entered;
  const checking = new Promise(resolve => { entered = resolve; });
  const scheduler = createScheduler({ records, allowedWorkspace: () => true,
    save(plan) { records[plan.id] = plan; },
    canLaunch() { entered(); return new Promise(resolve => { release = resolve; }); },
    launch(_, node) { starts.push(node.id); return node.id; } });
  const plan = scheduler.submit('owner', [makeNode('a')]);
  await checking;
  delete records[plan.id];
  release(true);
  await scheduler.drain();
  assert.deepEqual(starts, []);
  assert.ok(!records[plan.id]);
});

test('revising a plan during admission dispatches only the current revision', async () => {
  const starts = [];
  const admissions = [];
  let release, entered;
  const checking = new Promise(resolve => { entered = resolve; });
  const scheduler = createScheduler({ records: {}, save() {}, allowedWorkspace: () => true,
    canLaunch(node, _deps, plan) {
      admissions.push([node.id, plan.revision]);
      if (node.id !== 'a') return true;
      return new Promise(resolve => { release = resolve; entered(); });
    },
    launch(_, node) { starts.push(node.id); return node.id; } });
  scheduler.submit('owner', [makeNode('a'), makeNode('b', ['a'])]);
  await checking;
  const plan = scheduler.revise('owner', 1, [makeNode('c')]);
  release(true);
  await scheduler.drain();
  assert.equal(plan.revision, 2);
  assert.deepEqual(admissions, [['a', 1], ['c', 2]]);
  assert.deepEqual(starts, ['c']);
});

test('an unchanged node is checked again after a revision during admission', async () => {
  const starts = [];
  const revisions = [];
  let release;
  let entered;
  const checking = new Promise(resolve => { entered = resolve; });
  const scheduler = createScheduler({ records: {}, save() {}, allowedWorkspace: () => true,
    canLaunch(_node, _deps, plan) {
      revisions.push(plan.revision);
      if (plan.revision === 2) return false;
      return new Promise(resolve => { release = resolve; entered(); });
    },
    launch(_, node) { starts.push(node.id); return node.id; } });
  const a = makeNode('a');
  const plan = scheduler.submit('owner', [a, makeNode('b', ['a'])]);
  await checking;
  const pending = plan.nodes[0];
  scheduler.revise('owner', 1, [a]);
  assert.equal(plan.nodes[0], pending);
  release(true);
  await scheduler.drain();
  assert.deepEqual(revisions, [1, 2]);
  assert.deepEqual(starts, []);
  assert.equal(pending.waitReason, 'admission');
});

test('retryMcp repeats an unchanged settled declaration and its consumers, preserving unrelated results', async () => {
  const starts = [];
  const scheduler = createScheduler({ records: {}, save() {}, allowedWorkspace: () => true,
    launch(_, node) { starts.push(node.id); return node.id + starts.length; } });
  const input = [{ ...specs[0], requiredMcp: [{ server: 'validator' }] }, specs[1], specs[2]];
  const plan = scheduler.submit('owner', input);
  await scheduler.drain();
  const [a, b] = plan.nodes;
  const settle = (n, outcome) => scheduler.settle({ planId: plan.id, nodeId: n.id,
    attemptId: n.attemptId, sessionId: n.sessionId, outcome });
  assert.throws(() => settle(a, 'accepted'), { status: 409 });
  a.mcpEvidenceMissing = true;
  settle(a, 'blocked');
  settle(b, 'accepted');
  await scheduler.drain();
  assert.throws(() => scheduler.revise('owner', 1, input, undefined, 'b'), { status: 409 });
  scheduler.revise('owner', 1, input, undefined, 'a');
  await scheduler.drain();
  assert.notEqual(plan.nodes[0].attemptId, a.attemptId);
  assert.equal(plan.nodes[1], b);
  assert.equal(plan.nodes[2].state, 'pending');
  assert.deepEqual(starts, ['a', 'b', 'a']);
});

test('retry by node id reuses only the verified original scope and reopens blocked dependants once', async () => {
  const starts = [];
  const scheduler = createScheduler({ records: {}, save() {}, allowedWorkspace: () => true,
    launch(_, node) { starts.push(node.id); return node.id + starts.length; } });
  const input = [{ ...specs[0], access: 'write', writePaths: ['reports/a.md'] }, specs[1], specs[2]];
  const plan = scheduler.submit('owner', input);
  await scheduler.drain();
  const [a, b] = plan.nodes;
  const retry = (ids, expected = 1) => scheduler.retry('owner', expected, ids);
  assert.throws(() => retry(['a']), { status: 409 });
  a.taskId = 'persisted';
  const end = (node, outcome) => scheduler.settle({ planId: plan.id, nodeId: node.id, attemptId: node.attemptId, sessionId: node.sessionId, outcome });
  end(a, 'failed');
  end(b, 'accepted');
  await scheduler.drain();
  assert.equal(plan.nodes[2].state, 'blocked');
  assert.throws(() => retry(['a', 'b']), { status: 409 });
  assert.throws(() => retry([]), { status: 400 });
  a.unknown = true;
  assert.throws(() => retry(['a']), { status: 409 });
  delete a.unknown;
  retry(['a']);
  await scheduler.drain();
  assert.throws(() => retry(['a']), { status: 409 });
  assert.equal(plan.revision, 2);
  assert.deepEqual(plan.nodes[0].writePaths, input[0].writePaths);
  assert.equal(plan.nodes[0].taskId, 'persisted');
  assert.notEqual(plan.nodes[0].attemptId, a.attemptId);
  assert.equal(plan.nodes[1], b);
  assert.equal(plan.nodes[2].state, 'pending');
  assert.equal(plan.history[0].nodes[0].sessionId, a.sessionId);
  assert.deepEqual(starts, ['a', 'b', 'a']);
});

test('accepted rework invalidates transitive evidence without replaying an external operation', async () => {
  const starts = [];
  const scheduler = createScheduler({ records: {}, save() {}, allowedWorkspace: () => true,
    launch(_, node) { starts.push(node.id); return node.id + starts.length; } });
  const plan = scheduler.submit('owner', [
    { ...makeNode('writer'), access: 'write', writePaths: ['guide.md'] },
    { ...makeNode('review', ['writer']), teamRole: 'reviewer' },
    { ...makeNode('external', ['review']), teamRole: 'auditor', optionalMcp: [{ server: 'tracker' }] },
  ]);
  const accept = n => scheduler.settle({ planId: plan.id, nodeId: n.id, attemptId: n.attemptId,
    sessionId: n.sessionId, outcome: 'accepted', evidence: { summary: n.id } });
  for (const n of plan.nodes) {
    await scheduler.drain();
    accept(n);
  }
  await scheduler.drain();
  const [writer, review, external] = plan.nodes;
  const reopen = () => scheduler.rework('owner', 1, new Map([['writer', writer.attemptId]]), 'Fix docs', 'request');
  external.unknown = true;
  assert.throws(reopen, { status: 409 });
  assert.equal(plan.revision, 1);
  external.unknown = false;
  reopen();
  assert.throws(() => accept(review), { status: 409 });
  assert.ok(plan.nodes.every(n => !n.evidence));
  assert.equal(plan.history[0].nodes[2].evidence.summary, 'external');
  for (const n of plan.nodes.slice(0, 2)) {
    await scheduler.drain();
    accept(n);
  }
  await scheduler.drain();
  assert.equal(plan.nodes[2].state, 'blocked');
  assert.deepEqual(starts, ['writer', 'review', 'external', 'writer', 'review']);
});

test('one dispatch per attempt; dependencies wait for both accepted results', async () => {
  const starts = [];
  const scheduler = createScheduler({
    records: {}, save() {}, allowedWorkspace: () => true,
    async launch(owner, node) { starts.push(node.id); return node.id + '-sid'; },
  });
  const plan = scheduler.submit('owner', specs);
  assert.equal(scheduler.submit('owner', specs), plan);
  await scheduler.drain();
  assert.deepEqual(starts, ['a', 'b']);
  const a = plan.nodes[0];
  const b = plan.nodes[1];
  assert.equal(plan.nodes[2].waitReason, 'dependency');
  assert.throws(() => scheduler.settle({ planId: plan.id, nodeId: 'a', attemptId: 'old', sessionId: 'a-sid', outcome: 'accepted' }), { status: 409 });
  scheduler.settle({ planId: plan.id, nodeId: 'a', attemptId: a.attemptId, sessionId: 'a-sid', outcome: 'accepted' });
  await scheduler.drain();
  assert.deepEqual(starts, ['a', 'b']);
  scheduler.settle({ planId: plan.id, nodeId: 'b', attemptId: b.attemptId, sessionId: 'b-sid', outcome: 'accepted' });
  await scheduler.drain();
  assert.deepEqual(starts, ['a', 'b', 'c']);
  assert.equal(plan.nodes[2].waitReason, undefined);
});

test('a revised plan keeps the accepted attempt when plan_status supplies its default role', async () => {
  const starts = [];
  const scheduler = createScheduler({ records: {}, save() {}, allowedWorkspace: () => true,
    launch(_, node) { starts.push(node.id); return node.id; } });
  const plan = scheduler.submit('owner', specs.slice(0, 2));
  await scheduler.drain();
  const [a, b] = plan.nodes;
  for (const node of [a, b]) scheduler.settle({ planId: plan.id, nodeId: node.id, attemptId: node.attemptId,
    sessionId: node.sessionId, outcome: node === a ? 'accepted' : 'failed' });
  const retry = { ...specs[1], goal: 'updated B' };
  scheduler.revise('owner', 1, [{ ...specs[0], teamRole: 'researcher' }, retry]);
  await scheduler.drain();
  assert.deepEqual(starts, ['a', 'b', 'b']);
  assert.equal(plan.nodes[0], a);
  assert.equal(scheduler.revise('owner', 2, [specs[0], retry]).revision, 2);
  scheduler.revise('owner', 2, [{ ...specs[0], teamRole: 'tester' }, retry]);
  await scheduler.drain();
  assert.notEqual(plan.nodes[0].attemptId, a.attemptId);
});

test('a revised plan preserves unchanged accepted nodes and reopens affected descendants', async () => {
  const starts = [];
  const scheduler = createScheduler({
    records: {}, save() {}, allowedWorkspace: () => true,
    async launch(owner, node) { starts.push(node.id); return node.id + '-sid'; },
  });
  const plan = scheduler.submit('owner', specs);
  await scheduler.drain();
  for (const id of ['a', 'b']) {
    const node = plan.nodes.find((n) => n.id === id);
    scheduler.settle({ planId: plan.id, nodeId: id, attemptId: node.attemptId, sessionId: node.sessionId, outcome: 'accepted' });
  }
  await scheduler.drain();
  const c = plan.nodes.find((node) => node.id === 'c');
  const update = [specs[0], { ...specs[1], goal: 'updated B' }, specs[2]];
  assert.throws(() => scheduler.revise('owner', 1, update), { status: 409 });
  scheduler.settle({ planId: plan.id, nodeId: 'c', attemptId: c.attemptId, sessionId: c.sessionId, outcome: 'cancelled' });
  scheduler.revise('owner', 1, update);
  await scheduler.drain();
  assert.equal(plan.revision, 2);
  assert.deepEqual(starts, ['a', 'b', 'c', 'b']);
  assert.equal(plan.nodes[0].state, 'accepted');
  assert.equal(plan.nodes[2].state, 'pending');
});

test('a clarification invalidates only its node and consumers without dispatching', async () => {
  const starts = [];
  const scheduler = createScheduler({ records: {}, save() {}, allowedWorkspace: () => true,
    async launch(_, node) { starts.push(node.id); return node.id + '-sid'; },
  });
  const plan = scheduler.submit('owner', specs);
  const meta = (node) => ({ planId: plan.id, nodeId: node.id, attemptId: node.attemptId, sessionId: node.sessionId });
  await scheduler.drain();
  const [a, b, c] = plan.nodes;
  for (const node of [a, b]) scheduler.settle({ ...meta(node), outcome: 'accepted', evidence: { summary: node.id } });
  await scheduler.drain();
  const event = scheduler.clarify(meta(a), { id: 'human-event' });
  assert.equal(scheduler.clarify(meta(a), { id: 'human-event' }), event);
  await scheduler.drain();
  assert.equal(plan.revision, 2);
  assert.deepEqual(event.affected, ['a', 'c']);
  assert.equal(a.state, 'blocked');
  assert.equal(a.evidence, null);
  assert.deepEqual(a.invalidatedEvidence, { summary: 'a' });
  assert.equal(b.state, 'accepted');
  assert.deepEqual(b.evidence, { summary: 'b' });
  assert.throws(() => scheduler.settle({ ...meta(c), outcome: 'accepted' }), { status: 409 });
  assert.deepEqual(starts, ['a', 'b', 'c']);
});

test('a failed dispatch checkpoint prevents side effects', async () => {
  let checkpoints = 0;
  let launches = 0;
  const scheduler = createScheduler({
    records: {}, save() {}, allowedWorkspace: () => true,
    checkpoint() { if (++checkpoints > 1) throw new Error('disk busy'); },
    async launch() { launches++; },
  });
  const plan = scheduler.submit('owner', [makeNode('a')]);
  await scheduler.drain();
  assert.equal(launches, 0);
  assert.equal(plan.nodes[0].state, 'blocked');
  assert.equal(plan.nodes[0].reason, 'disk busy');
});

test('restart during dispatch fences the unknown attempt and keeps independent nodes', async () => {
  const starts = [];
  const records = {};
  const initial = createScheduler({ records, save() {}, allowedWorkspace: () => true, launch: () => new Promise(() => {}) });
  const plan = initial.submit('owner', specs);
  plan.nodes[0].state = 'dispatching';
  plan.nodes[0].attemptId = 'prior';
  const disk = structuredClone(records);
  const restored = createScheduler({ records: disk, save() {}, allowedWorkspace: () => true,
    async launch(owner, node) { starts.push(node.id); return node.id + '-sid'; },
  });
  await restored.recover();
  await restored.drain();
  assert.deepEqual(starts, ['b']);
  assert.equal(disk[plan.id].nodes[0].state, 'blocked');
  assert.equal(disk[plan.id].nodes[0].unknown, true);
  assert.equal(disk[plan.id].nodes[2].state, 'pending');
  assert.equal(disk[plan.id].nodes[2].attemptId, undefined);
  assert.throws(() => restored.revise('owner', 1, [{ ...specs[0], goal: 'Retry blindly' }, ...specs.slice(1)]), { status: 409 });
});

test('an accepted dependency with an unreleased execution lease does not consume an attempt', async () => {
  const starts = [];
  let writerReleased = false;
  const scheduler = createScheduler({
    records: {}, save() {}, allowedWorkspace: () => true,
    canLaunch: (_node, dependencies) => writerReleased || dependencies.length === 0,
    async launch(_owner, node) { starts.push(node.id); return node.id + '-sid'; },
  });
  const plan = scheduler.submit('owner', [{ ...makeNode('writer'), access: 'write' }, makeNode('reader', ['writer'])]);
  await scheduler.drain();
  const [writer, reader] = plan.nodes;
  scheduler.settle({ planId: plan.id, nodeId: writer.id, attemptId: writer.attemptId, sessionId: writer.sessionId, outcome: 'accepted' });
  await scheduler.drain();
  assert.equal(reader.state, 'pending');
  assert.equal(reader.attemptId, undefined);
  assert.deepEqual(starts, ['writer']);
  writerReleased = true;
  scheduler.wake();
  scheduler.wake();
  await scheduler.drain();
  assert.equal(reader.state, 'running');
  assert.deepEqual(starts, ['writer', 'reader']);
});

test('acceptance requires a separate result for each requested artifact on the same tool', async () => {
  const scheduler = createScheduler({ records: {}, save() {}, allowedWorkspace: () => true, launch: () => 'worker' });
  const requiredMcp = ['one.yml', 'two.yml'].map(artifactPath => ({ server: 'api', tool: 'validate', artifactPath }));
  const plan = scheduler.submit('owner', [{ ...makeNode('a'), requiredMcp }]);
  await scheduler.drain();
  const [{ attemptId, sessionId }] = plan.nodes;
  const facts = requiredMcp.map((req, i) => ({ ...req, state: 'passed', observation: 'msg' + i, attemptId }));
  const accept = rows => scheduler.settle({ planId: plan.id, nodeId: 'a', attemptId, sessionId, outcome: 'accepted', evidence: { requiredMcp: rows } });
  assert.throws(() => accept([facts[0]]), { status: 409 });
  assert.equal(accept(facts).state, 'accepted');
});
