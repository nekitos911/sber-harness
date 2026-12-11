import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { test } from 'node:test';
import { createNativeWorkflow } from '../server/native-workflow.js';
import { candidateEvidence } from '../server/orchestration-evidence.js';
import { nativeWorkflowSessions } from './fixtures/native-workflow-sessions.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const ref = (messageId, fromLine) => ({ messageId, fromLine, toLine: fromLine });
const ttl = { id: 'ttl', criterion: 'Keep TTL', sourceRefs: [ref('m_original', 1)] };
const api = { id: 'api', criterion: 'Preserve API', sourceRefs: [ref('m_original', 2)] };
const independence = { mode: 'independent', reason: 'Changes are isolated' };
const coverage = (requirements, compatibility = independence) => ({ requirements, compatibility });
const node = (id, workspaceId, candidate) => ({
  id, workspaceId, access: 'write', dependencies: [], state: 'accepted', acceptance: [],
  evidence: { candidates: [candidate] },
});

function setup(t, config = {}) {
  const temp = tmpDir();
  t.after(() => rmrf(temp));
  const roots = ['a', 'b'].map((name) => makeRepo(path.join(temp, name)));
  const workspaces = roots.map((dir, index) => ({ id: 'ws' + index, path: dir, isGit: true }));
  const messages = [];
  const s = { id: 'lead', atRoot: true, cwd: temp, workflow: { harness: true, intent: 'implement-description' } };
  const store = { db: {}, commitDb() {} };
  const workflowConfig = { agents: {}, ...config };
  const sessions = nativeWorkflowSessions(s, messages, workflowConfig);
  let plan;
  const create = () => createNativeWorkflow({
    store, sessions, config: workflowConfig, workspaces: () => workspaces, taskFor: () => null, checkFor: () => null, childrenFor: () => [],
    planFor: () => plan,
  });
  const flow = create();
  const deliver = async (id, text) => {
    messages.push({ kind: 'user', from: 'user', id: 'm_' + id, queueId: 'q_' + id, text });
    await flow.beginTurn(s, [{ from: 'user', id: 'q_' + id, text }]);
  };
  const prepare = (declaration) => flow.prepare(s, { sources: [], criteria: ['Deliver matching behavior'],
    workspaceIds: workspaces.map((ws) => ws.id), coverage: declaration });
  return { roots, s, flow, create, deliver, prepare, messages, setPlan: (value) => { plan = value; } };
}

test('complex plan cannot omit original requirements on prepare or revise, and a coordinator answer cannot retire one', async (t) => {
  const h = setup(t);
  await h.deliver('original', 'Keep TTL\nPreserve API');
  await assert.rejects(h.prepare(coverage([ttl])), { status: 409, message: /m_original.*2/ });
  await h.prepare(coverage([ttl, api]));
  const a = { id: 'a', workspaceId: 'ws0', acceptance: [ttl.criterion], requirementIds: [ttl.id] };
  const b = { id: 'b', workspaceId: 'ws1', acceptance: [api.criterion], requirementIds: [api.id] };
  assert.doesNotThrow(() => h.flow.checkPlan(h.s, [a, b]));
  assert.throws(() => h.flow.checkPlan(h.s, [a]), { status: 409, message: /api/ });
  await h.deliver('addition', 'Keep error codes');
  const addition = { id: 'errors', criterion: 'Keep error codes', sourceRefs: [ref('m_addition', 1)] };
  h.messages.push({ id: 'm_technical', kind: 'question', question: { source: 'harness', answeredBy: 'coordinator', answer: 'Отменить требование api' } });
  await assert.rejects(h.prepare({ ...coverage([addition]), retire: [{ id: 'api', messageId: 'm_technical' }] }), { status: 409 });
  await h.prepare(coverage([addition]));
  assert.throws(() => h.create().checkPlan(h.s, [a, b]), { status: 409, message: /errors/ });
  assert.throws(() => h.create().checkPlan(h.s, [a, { ...b, requirementIds: [] }]), { status: 409, message: /api/ });
  await h.deliver('decision', 'Убери требование «Preserve API».');
  await h.prepare({ ...coverage([]), retire: [{ id: 'api', messageId: 'm_decision' }] });
  assert.doesNotThrow(() => h.create().checkPlan(h.s, [a, { ...b, acceptance: [addition.criterion], requirementIds: [addition.id] }]));
});

test('accepted writers of one repo require a checked integration candidate', async (t) => {
  const h = setup(t);
  const left = h.roots[0];
  const right = left + '-second';
  const final = left + '-result';
  for (const dir of [right, final]) gitIn(left, 'worktree', 'add', '--detach', dir, 'HEAD');
  const trees = await Promise.all([left, right, final].map(async (cwd) => ({ cwd, ...await candidateEvidence(cwd) })));
  const nodes = [node('a', 'ws0', trees[0]), node('b', 'ws0', trees[1])];
  h.setPlan({ nodes });
  await assert.rejects(h.flow.acceptedTrees(h.s), { status: 409, message: /интеграц/i });
  const combined = { ...node('combined', 'ws0', trees[2]), kind: 'integration', dependencies: ['a', 'b'], integration: { created: true, cwd: final } };
  nodes.push(combined);
  await assert.rejects(h.flow.acceptedTrees(h.s), { status: 409, message: /интеграц/i });
  combined.evidence.checks = [{ cwd: final, ok: true, state: 'passed' }];
  assert.deepEqual(await h.flow.acceptedTrees(h.s), [{ ...trees[2], workspaceId: 'ws0' }]);
  fs.appendFileSync(path.join(final, 'README.md'), 'Stale after final verification');
  await assert.rejects(h.flow.acceptedTrees(h.s), { status: 409, message: /изменился/ });
});

test('actual compatibility check rejects individually accepted but incompatible repository trees', async (t) => {
  const commands = {};
  const h = setup(t, { checks: { compatibility: commands } });
  const script = path.join(path.dirname(h.roots[0]), 'compat.cjs');
  fs.writeFileSync(script, [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const trees = JSON.parse(process.env.HARNESS_COMPATIBILITY_CANDIDATES);',
    'const [left, right] = ["ws0", "ws1"].map(id => trees.find(tree => tree.workspaceId === id));',
    'if (path.resolve(left.cwd) !== process.cwd() || trees.length !== 2) process.exit(8);',
    'if (fs.readFileSync(path.join(left.cwd, "README.md"), "utf8") !== fs.readFileSync(path.join(right.cwd, "README.md"), "utf8")) process.exit(9);',
    'console.log("HARNESS_COMPATIBILITY_OK " + process.env.HARNESS_COMPATIBILITY_DIGEST);',
  ].join('\n'));
  commands.ws0 = 'node "' + script + '"';
  await h.deliver('original', 'Keep TTL\nPreserve API');
  await h.prepare(coverage([ttl, api], { mode: 'required', reason: 'Shared API must match', workspaceId: 'ws0' }));
  const files = h.roots.map((cwd) => path.join(cwd, 'README.md'));
  fs.writeFileSync(files[0], 'schema-v1');
  fs.writeFileSync(files[1], 'schema-v2');
  const candidates = () => Promise.all(h.roots.map(async (cwd) => ({ cwd, ...await candidateEvidence(cwd) })));
  const plan = { id: 'plan', revision: 1, nodes: (await candidates()).map((candidate, i) => ({
    ...node('branch-' + i, 'ws' + i, candidate), requirementIds: [ttl.id, api.id], acceptance: [ttl.criterion, api.criterion],
  })) };
  h.setPlan(plan);
  const trusted = commands.ws0;
  delete commands.ws0;
  await assert.rejects(h.flow.beginVerify(h.s), { status: 409, message: /Настройте проверку совместимости/ });
  commands.ws0 = 'node -e "0"';
  const finish = (verification) => h.flow.verify(h.s, { id: verification.id, outcome: 'passed',
    items: verification.requirements.map(({ id }) => ({ id })) });
  await assert.rejects(finish(await h.flow.beginVerify(h.s)), { status: 409, message: /не подтверждена.*код 0/ });
  commands.ws0 = trusted;
  const incompatible = await h.flow.beginVerify(h.s);
  assert.equal(incompatible.compatibility.cwd, h.roots[0]);
  await assert.rejects(finish(incompatible), { status: 409, message: /Совместимость ws0.*код 9/ });
  assert.equal(h.flow.state(h.s).phase, 'blocked');
  await assert.rejects(h.flow.readyToFinish(h.s), { status: 409 });

  fs.writeFileSync(files[1], 'schema-v1');
  plan.nodes[1].evidence.candidates = [(await candidates())[1]];
  const compatible = await h.flow.beginVerify(h.s);
  assert.notEqual(compatible.compatibility.treesDigest, incompatible.compatibility.treesDigest);
  assert.equal((await finish(compatible)).trust, 'compatibility-check');
  await h.flow.readyToFinish(h.s);
  const record = h.flow.state(h.s);
  const item = record.verification.items.pop();
  await assert.rejects(h.flow.readyToFinish(h.s), /все условия/);
  record.verification.items.push(item);
  const title = record.requirements[0].text;
  record.requirements[0].text = 'Other goal under the same ID';
  await assert.rejects(h.flow.readyToFinish(h.s), /все условия/);
  record.requirements[0].text = title;
  record.conflict = { at: Date.now() };
  await assert.rejects(h.flow.readyToFinish(h.s), /все условия/);
  delete record.conflict;
  plan.revision++;
  await assert.rejects(h.flow.readyToFinish(h.s), { status: 409, message: /План изменился/ });
  plan.revision--;
  fs.appendFileSync(files[1], 'modify after verify');
  await assert.rejects(h.flow.readyToFinish(h.s), { status: 409, message: /изменился/ });
});

test('native HTTP admission and revision fence removal of a prepared requirement', async (t) => {
  const temp = tmpDir();
  const repoA = makeRepo(path.join(temp, 'a'));
  const repoB = makeRepo(path.join(temp, 'b'));
  const shim = path.join(temp, 'giga-test.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const h = await startTestServer({ workspaces: { root: temp, repos: [repoA, repoB] }, defaultAgent: 'fixture',
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath,
      cliEntry: path.resolve('scripts/mock-agent.js'), approvalMode: 'default', approvalModes: ['default'], modelsDiscovery: null,
      settings: { agents: { allowedGrades: ['default', 'explore'], modelGrades: { default: 'Qwen-Demo-4', explore: 'Qwen-Demo-4' } } } } } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const ids = (await state()).workspaces.filter((ws) => ws.isGit).map((ws) => ws.id);
  const opened = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: temp,
    prompt: 'Реализуй изменение и сохрани TTL.\nСохрани API.\nСверь контракт между репозиториями.', workspaceIds: ids });
  assert.equal(opened.status, 200);
  const owner = opened.body.id;
  const tool = (name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': owner });
  const original = await waitFor(async () => {
    const current = (await state()).sessions.find((session) => session.id === owner);
    if (!current?.nativeWorkflow?.revision) return false;
    return (await h.api('GET', '/api/sessions/' + owner + '/messages')).body.find((message) => message.kind === 'user');
  });
  const contract = { id: 'contract', criterion: 'Keep exact common contract' };
  const declaration = coverage([ttl, api, contract].map((item, index) => ({ ...item, sourceRefs: [ref(original.id, index + 1)] })),
    { mode: 'required', reason: 'One exact artifact in both repositories', workspaceId: ids[0],
      comparisons: [{ requirementId: contract.id, left: { workspaceId: ids[0], path: 'README.md' },
        right: { workspaceId: ids[1], path: 'README.md' } }] });
  const prepared = await tool('workflow_prepare', { sources: [], criteria: ['Deliver matching behavior'], workspaceIds: ids, coverage: declaration });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  const [a, b] = [ttl, api].map((item, index) => ({ id: item.id, access: 'read', goal: 'Inspect the existing behavior\n#done inspected',
    workspaceId: ids[index], acceptance: [item.criterion, contract.criterion], requirementIds: [item.id, contract.id] }));
  assert.equal((await tool('submit_plan', { nodes: [a] })).status, 409);
  assert.equal((await state()).sessions.filter((session) => session.parentId === owner).length, 0);
  const accepted = await tool('submit_plan', { nodes: [a, b] });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.deepEqual(accepted.body.nodes.map((entry) => entry.requirementIds), [['contract', 'ttl'], ['api', 'contract']]);
  const assigned = await waitFor(async () => {
    const plan = (await tool('plan_status', {})).body;
    const branch = plan.nodes.find((entry) => entry.id === 'ttl');
    return branch.sessionId && branch;
  });
  const assignment = await waitFor(async () => (await h.api('GET', '/api/sessions/' + assigned.sessionId + '/messages')).body
    .find((message) => message.kind === 'user'));
  assert.match(assignment.text, /сохрани TTL/i);
  assert.doesNotMatch(assignment.text, /сохрани API/i);
  const dropped = await tool('revise_plan', { revision: accepted.body.revision, nodes: [a] });
  assert.equal(dropped.status, 409);
  assert.match(dropped.body.error, /api/);
  await waitFor(async () => (await tool('plan_status', {})).body.nodes.every((entry) => entry.state === 'accepted'));
  const verifying = await tool('workflow_begin_verify', {});
  assert.equal(verifying.status, 200, JSON.stringify(verifying.body));
  assert.equal(verifying.body.method, 'compatibility');
  const verifier = (await state()).sessions.find(({ id }) => id === verifying.body.verifierSessionId);
  assert.equal(verifier.readOnly, true);
  assert.deepEqual(verifier.workflowVerifier, { id: verifying.body.id, owner });
  assert.equal(verifier.workspaceId, ids[0]);
  assert.ok(verifier.includeDirs.length);
});

test('retirement needs affirmative, unambiguous owner language or their scoped yes', async (t) => {
  const h = setup(t);
  await h.deliver('original', 'Keep TTL\nPreserve API');
  await h.prepare(coverage([ttl, api]));
  await h.deliver('negated', 'Не отменяй требование «Preserve API».');
  await assert.rejects(h.prepare({ ...coverage([]), retire: [{ id: 'api', messageId: 'm_negated' }] }), { status: 409 });
  await h.deliver('unclear', 'Отмени это требование.');
  await assert.rejects(h.prepare({ ...coverage([]), retire: [{ id: 'api', messageId: 'm_unclear' }] }), { status: 409 });
  for (const [id, text, answeredBy] of [
    ['m_other', 'Отменить требование «Keep TTL»?', 'user'],
    ['m_worker', 'Отменить требование «Preserve API»?', 'worker'],
  ]) {
    h.messages.push({ id, kind: 'question', question: { source: 'harness', text, answeredBy, answer: 'Да' } });
    await assert.rejects(h.prepare({ ...coverage([]), retire: [{ id: 'api', messageId: id }] }), { status: 409 });
  }
  h.messages.push({ id: 'm_owner', kind: 'question', question: { source: 'harness', text: 'Отменить требование «Preserve API»?', answeredBy: 'user', answer: 'Да' } });
  const result = await h.prepare({ ...coverage([]), context: ['m_negated', 'm_unclear'].map((id) =>
    ({ ref: ref(id, 1), reason: 'Не содержит однозначной отмены' })), retire: [{ id: 'api', messageId: 'm_owner' }] });
  assert.deepEqual(result.coverage.requirements.map(({ id }) => id), ['ttl']);
});

test('independent verifier compares real contract files from both final trees without a configured command', async (t) => {
  const h = setup(t);
  await h.deliver('original', 'Keep TTL\nPreserve API');
  const first = { workspaceId: 'ws0', path: 'README.md' };
  const second = { workspaceId: 'ws1', path: 'README.md' };
  await h.prepare(coverage([ttl, api], { mode: 'required', reason: 'Both expose the same contract', workspaceId: 'ws0',
    comparisons: [{ requirementId: 'api', left: first, right: second }] }));
  const files = h.roots.map((cwd) => path.join(cwd, 'README.md'));
  fs.writeFileSync(files[0], 'schema-v1');
  fs.writeFileSync(files[1], 'schema-v2');
  const currentPlan = async () => ({ id: 'plan', revision: 1, nodes: await Promise.all(h.roots.map(async (cwd, index) => ({
    ...node('branch-' + index, 'ws' + index, { cwd, ...await candidateEvidence(cwd) }),
    requirementIds: index ? ['api'] : ['ttl', 'api'], acceptance: index ? [api.criterion] : [api.criterion, ttl.criterion],
  }))) });
  h.setPlan(await currentPlan());
  const actor = { id: 'independent', cwd: h.roots[0], turnCount: 1, mcpLease: { id: 'verifier-lease' } };
  const start = async () => {
    const attempt = await h.flow.beginVerify(h.s);
    assert.equal(attempt.method, 'compatibility');
    h.flow.bindVerifier(h.s, attempt.id, actor.id);
    return attempt;
  };
  const report = (attempt, evidence = []) => ({ id: attempt.id, outcome: 'passed',
    items: attempt.requirements.map(({ id }) => ({ id, evidence: id === 'coverage:api' ? evidence : [] })) });
  const firstAttempt = await start();
  await assert.rejects(h.flow.verify(h.s, report(firstAttempt), h.s), { status: 403 });
  const observe = (ids, lease = actor.mcpLease.id) => h.messages.push(...ids.map((id, i) => ({ id, sessionId: actor.id, at: Date.now(), turn: actor.turnCount, kind: 'tool',
    tool: { name: 'read_file', evidenceLease: lease, input: { absolute_path: files[i] }, status: 'ok', output: fs.readFileSync(files[i], 'utf8') } })));
  await assert.rejects(h.flow.verify(h.s, report(firstAttempt), actor), { status: 409, message: /наблюдение/ });
  observe(['stale-left', 'stale-right'], 'previous-lease');
  await assert.rejects(h.flow.verify(h.s, report(firstAttempt, ['stale-left', 'stale-right']), actor), { status: 409, message: /наблюдение/ });
  observe(['left-1', 'right-1']);
  await assert.rejects(h.flow.verify(h.s, report(firstAttempt, ['left-1', 'right-1']), actor), { status: 409, message: /различаются/ });
  fs.writeFileSync(files[1], 'schema-v1');
  h.setPlan(await currentPlan());
  const secondAttempt = await start();
  observe(['left-2', 'right-2']);
  const result = await h.flow.verify(h.s, report(secondAttempt, ['left-2', 'right-2']), actor);
  assert.equal(result.trust, 'compatibility-check');
  await h.flow.readyToFinish(h.s);
});

test('the owner can answer a retirement question in the same coordinator turn', async (t) => {
  const h = setup(t);
  await h.deliver('original', 'Keep TTL\nPreserve API');
  const prepared = await h.prepare(coverage([ttl, api]));
  h.flow.state(h.s).review = { approved: true };
  h.messages.push({ id: 'm_owner', kind: 'question', question: { source: 'harness',
    text: 'Отменить требование «Preserve API»?', answeredBy: 'user', answer: 'Да' } });
  const result = await h.prepare({ ...coverage([]), retire: [{ id: 'api', messageId: 'm_owner' }] });
  assert.equal(result.revision, prepared.revision + 1);
  assert.equal(h.flow.state(h.s).review, null);
  assert.deepEqual(result.coverage.requirements.map(({ id }) => id), ['ttl']);
});
