import test from 'node:test';
import assert from 'node:assert/strict';
import { assertGoalResults, explicitGoalConditions, guardGoalRevision, prepareCoverage } from '../server/work-brief.js';
import path from 'node:path';
import fs from 'node:fs';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';
import { createScheduler } from '../server/orchestration-plan.js';

const user = (text, at = 100) => ({ kind: 'user', from: 'user', sessionId: 'owner', text, id: 'm_' + at, at });

test('coverage distinguishes missing user messages from incorrect line ranges without quoting their text', () => {
  const message = user('first private line\nsecond private line');
  const cover = ref => prepareCoverage([message], [], null, {
    requirements: [{ id: 'goal', criterion: 'Keep both lines', sourceRefs: [ref] }],
  });
  assert.throws(() => cover({ messageId: 'unknown', fromLine: 1, toLine: 1 }), { status: 400, message: /briefSources.*read_chat_history/ });
  for (const [fromLine, toLine] of [[0, 1], [1, 3], [2, 1], ['1', 2], [1, undefined]]) {
    assert.throws(() => cover({ messageId: message.id, fromLine, toLine }), err =>
      err.status === 400 && /m_100.*fromLine.*toLine.*2/.test(err.message) && !err.message.includes('private'));
  }
  assert.equal(cover({ messageId: message.id, fromLine: 1, toLine: 2 }).requirements.length, 1);
});

test('multi-project coverage names the two compatibility modes and the responsible workspace field', () => {
  const message = user('Validate the client and service');
  const requirements = [{ id: 'api', criterion: 'Validate both', sourceRefs: [{ messageId: message.id, fromLine: 1, toLine: 1 }] }];
  const prepare = compatibility => prepareCoverage([message], [], null, { requirements, compatibility }, ['client', 'service']);
  for (const bad of [undefined, { mode: 'required', reason: 'Shared API' }, { mode: 'auto', reason: 'Shared API' }]) {
    assert.throws(() => prepare(bad), { status: 409, message: /coverage\.compatibility.*required.*independent.*workspaceId/ });
  }
  const decision = { mode: 'required', workspaceId: 'client', reason: 'Shared API' };
  assert.deepEqual(prepare(decision).compatibility, decision);
});
const node = (id, fields = {}) => ({ id, workspaceId: 'ws', goal: id, acceptance: ['tested'], access: 'write', dependencies: [], ...fields });
const requirement = { server: 'validator', tool: 'validate', expect: { path: ['valid'], op: 'equals', value: true } };
const gate = node('verify', { requiredMcp: [requirement] });
const consumer = node('ship', { dependencies: ['verify'] });
const sibling = node('other');
const makePlan = (nodes) => ({ owner: 'owner', signature: JSON.stringify(nodes), nodes: nodes.map((n) => ({
  ...n, goalAdmittedAt: 50, state: 'accepted', evidence: { summary: 'ready' },
})) });

test('an original explicit condition survives an agent note, an example, an unrelated reply and a forwarded decision', () => {
  const sources = [user('Deliver A\nRequired: retain TTL\n```\nRequired: ignore example\n```\n> Required: quote'),
    { ...user('Отмени требование retain TTL'), from: 'worker' }, user('yes', 101),
    { ...user('Отмени требование retain TTL'), imported: true }];
  const active = explicitGoalConditions(sources, 'Обязательно: preserve the API');
  assert.deepEqual(active.map((c) => c.criterion), ['preserve the API', 'retain TTL']);
  const plan = makePlan([node('a', { acceptance: ['preserve the API'] })]);
  assert.throws(() => assertGoalResults(plan, active), /retain TTL/);
  const updated = explicitGoalConditions([...sources, user('Отмени требование «retain TTL»', 102)], 'Обязательно: preserve the API');
  assert.doesNotThrow(() => assertGoalResults(plan, updated));
  assert.deepEqual(explicitGoalConditions([user('Optional: extra cache\nНе обязательно: edit JSON\nОбязательно: есть ли права?')]), []);
});

test('a specific owner decision retires the same condition in coverage, goals and plan despite punctuation', () => {
  const first = user('Обязательно: выгрузка CSV\nОбязательно: выгрузка PDF', 1);
  const requirements = ['CSV', 'PDF'].map((format, i) => ({ id: format.toLowerCase(), criterion: 'выгрузка ' + format,
    sourceRefs: [{ messageId: first.id, fromLine: i + 1, toLine: i + 1 }] }));
  const previous = prepareCoverage([first], [], null, { requirements });
  const plan = makePlan([node('export', { acceptance: requirements.map((item) => item.criterion) })]);
  plan.goalConditions = explicitGoalConditions([first]);
  const revised = [node('export', { acceptance: ['выгрузка PDF'] })];
  const retire = { retire: [{ id: 'csv', messageId: 'm_100' }] };
  for (const text of ['Отмени требование «выгрузка CSV».', 'Отмени требование «выгрузка CSV»', 'Отмени требование "выгрузка CSV!"!']) {
    const messages = [first, user(text)];
    const coverage = prepareCoverage(messages, [], previous, retire);
    assert.deepEqual(coverage.requirements.map((item) => item.id), ['pdf']);
    assert.deepEqual(explicitGoalConditions(messages).map((item) => item.criterion), ['выгрузка PDF']);
    assert.doesNotThrow(() => guardGoalRevision(plan, revised, messages));
    assert.throws(() => prepareCoverage(messages, [], previous, { retire: [{ id: 'pdf', messageId: 'm_100' }] }), { status: 409 });
  }
  for (const text of ['Не отменяй требование «выгрузка CSV».', '«Отмени требование выгрузка CSV».',
    '> Отмени требование «выгрузка CSV».', 'Отмени требование «выгрузка CSV»?', 'Отмени требование «выгрузка CSV.',
    'Отмени требование «выгрузка CSV». Нет, оставь.', '    Отмени требование «выгрузка CSV».']) {
    const messages = [first, user(text)];
    assert.throws(() => prepareCoverage(messages, [], previous, retire), { status: 409 }, text);
    assert.deepEqual(explicitGoalConditions(messages), plan.goalConditions, text);
    assert.throws(() => guardGoalRevision(plan, revised, messages), { status: 409 }, text);
  }
  const messages = [first, user('Отмени требование «выгрузка CSV».')];
  assert.throws(() => prepareCoverage(messages, [], { ...previous, seen: [...previous.seen, 'm_100'] }, retire), { status: 409 });
  const answer = { kind: 'question', id: 'm_100', question: { source: 'harness', answeredAt: 100, answeredBy: 'user',
    text: 'Отменить требование «выгрузка CSV»?', answer: 'Да.' } };
  assert.deepEqual(prepareCoverage([first, answer], [], previous, retire).requirements.map((item) => item.id), ['pdf']);
  for (const change of [{ answeredBy: 'worker' }, { answer: 'Нет.' }, { text: 'Отменить требование «выгрузка PDF»?' },
    { text: 'Отменить требование «выгрузка CSV"?' }, { originSessionId: 'other' }]) {
    const reply = { ...answer, question: { ...answer.question, ...change } };
    assert.throws(() => prepareCoverage([first, reply], [], previous, retire), { status: 409 });
  }
});

test('coverage context cannot retire an explicitly mandatory line; a linked requirement can paraphrase it', () => {
  const message = user('Required: validate YAML\nKeep README');
  const ref = (line) => ({ messageId: message.id, fromLine: line, toLine: line });
  const base = { requirements: [{ id: 'docs', criterion: 'Keep README', sourceRefs: [ref(2)] }], context: [{ ref: ref(1), reason: 'just context' }] };
  assert.throws(() => prepareCoverage([message], [], null, base), /validate YAML/);
  const coverage = prepareCoverage([message], [], null, { requirements: [...base.requirements,
    { id: 'yaml', criterion: 'Check the generated document', sourceRefs: [ref(1)] }] });
  assert.doesNotThrow(() => assertGoalResults(makePlan([node('verify', {
    requirementIds: ['yaml'], acceptance: ['Check the generated document'] })]), explicitGoalConditions([message]), coverage));
});

test('coverage permits replacement only with a real user decision and a source-bound new criterion', () => {
  const original = user('Build A', 1);
  const old = { id: 'a', criterion: 'Build A', sourceRefs: [{ messageId: original.id, fromLine: 1, toLine: 1 }] };
  const coverage = prepareCoverage([original], [], null, { requirements: [old] });
  const update = user('Замени требование «Build A» на «Build B»', 2);
  const retirement = { retire: [{ id: 'a', messageId: update.id }] };
  assert.throws(() => prepareCoverage([original, update], [], coverage, retirement), /новое требование/);
  const input = { ...retirement, requirements: [{ ...old, id: 'b', criterion: 'Build B',
    sourceRefs: [{ messageId: update.id, fromLine: 1, toLine: 1 }] }] };
  assert.throws(() => prepareCoverage([original, { ...update, from: 'agent' }], [], coverage, input));
  const next = prepareCoverage([original, update], [], coverage, input);
  assert.deepEqual(next.requirements.map((r) => r.id), ['b']);
});

test('a report of findings cannot replace a required positive validation on revision', () => {
  const check = { server: 'validator', tool: 'validate' };
  const strict = node('verify', { requiredMcp: [check] });
  const weaker = node('verify', { requiredMcp: [{ ...check, purpose: 'report' }] });
  assert.throws(() => guardGoalRevision(makePlan([strict]), [weaker], []), /validator\/validate/);
  assert.doesNotThrow(() => guardGoalRevision(makePlan([weaker]), [weaker], []));
});

test('weakening a required domain check or dropping its consumer edge needs a targeted owner decision', () => {
  const plan = makePlan([gate, consumer, sibling]);
  const weak = [node('verify', { optionalMcp: [requirement] }), consumer, sibling];
  for (const messages of [[], [user('Looks good')], [user('Отмени требование validator/validate valid=true', 49)],
    [{ ...user('Отмени требование validator/validate valid=true'), from: 'agent' }]]) {
    assert.throws(() => guardGoalRevision(plan, weak, messages), /validator\/validate/);
  }
  assert.throws(() => guardGoalRevision(plan, [gate, node('ship'), sibling], []), /validator\/validate/);
  assert.throws(() => guardGoalRevision(plan, [{ ...gate, requiredMcp: [{ server: 'validator' }] }, consumer, sibling], []), /validator\/validate/);
  const moved = node('verify2', { requiredMcp: [requirement] });
  assert.doesNotThrow(() => guardGoalRevision(plan, [moved, { ...consumer, dependencies: ['verify2'] }, sibling], []));
  assert.doesNotThrow(() => guardGoalRevision(plan, weak, [user('Отмени требование «verify: validator/validate valid=true»')]));
  assert.doesNotThrow(() => guardGoalRevision(plan, [gate, consumer, { ...sibling, goal: 'new implementation' }], []));
});

test('a revised plan cannot replace an artifact check with a check of another path or grant', () => {
  const bound = { ...requirement, artifactPath: 'checked.txt', operation: 'check-artifact' };
  const original = { ...gate, requiredMcp: [bound] };
  const plan = makePlan([original, consumer, sibling]);
  for (const candidate of [requirement, { ...bound, artifactPath: 'other.txt' }, { ...bound, operation: 'different' }]) {
    assert.throws(() => guardGoalRevision(plan, [{ ...gate, requiredMcp: [candidate] }, consumer, sibling], []), /checked\.txt/);
  }
});

test('only an authenticated targeted replacement can change an originally sourced goal and preserve its consumer boundary', () => {
  const title = 'Produce version one';
  const after = 'Produce version two';
  const original = user(title, 10);
  const a = node('implementation', { goal: title });
  const plan = makePlan([a, sibling]);
  plan.goalConditions = explicitGoalConditions([original], '', [title]);
  const changed = [{ ...a, goal: after }, sibling];
  const decision = user('Замени требование «Produce version one» на «Produce version two»', 80);
  assert.throws(() => guardGoalRevision(plan, changed, [{ ...decision, from: 'worker' }]), /Produce version one/);
  assert.throws(() => guardGoalRevision(plan, [{ ...a, goal: 'Different objective' }, sibling], [decision]), /Produce version one/);
  assert.doesNotThrow(() => guardGoalRevision(plan, changed, [decision]));
  assert.deepEqual(explicitGoalConditions([original, decision], '', [after], plan.goalConditions).map((c) => c.criterion), [after]);
});

test('an unrelated accepted node with identical wording cannot erase a failing source', () => {
  const problem = node('actual', { acceptance: ['build'] });
  const independent = node('other', { acceptance: ['build'] });
  const plan = makePlan([problem, independent]);
  assert.throws(() => guardGoalRevision(plan, [independent], [user('Отмени требование build')], (n) => n.id === 'actual'), /actual/);
  const repair = [{ ...problem, goal: 'repair implementation' }, independent];
  const retained = guardGoalRevision(plan, repair, [], (n) => n.id === 'actual');
  const next = makePlan(repair);
  Object.assign(next.nodes[0], { state: 'pending', priorFailureCriteria: [...retained.get('actual')] });
  assert.throws(() => guardGoalRevision(next, [independent], []), /actual/);
});

test('final acceptance rechecks dependencies even after the consumer obtained its attempt', async () => {
  const scheduler = createScheduler({ records: {}, save() {}, allowedWorkspace: () => true, launch: (_, n) => n.id });
  const plan = scheduler.submit('owner', [node('input', { access: 'read' }), node('output', { access: 'read', dependencies: ['input'] })]);
  await scheduler.drain();
  const settle = (n) => scheduler.settle({ planId: plan.id, nodeId: n.id, sessionId: n.sessionId, attemptId: n.attemptId, outcome: 'accepted' });
  settle(plan.nodes[0]); await scheduler.drain();
  plan.nodes[0].unknown = true;
  assert.throws(() => settle(plan.nodes[1]), /зависимости/);
  assert.equal(plan.nodes[1].state, 'running');
});

test('HTTP coordinator can finish independent work while the original mandatory condition still prevents a completion report', async (t) => {
  const temp = tmpDir();
  const repo = makeRepo(path.join(temp, 'repo'));
  const h = await startTestServer({ workspaces: { repos: [repo] }, orchestration: { review: { promptTemplate: '#reviewer round={round} approve-at=1' } } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const owner = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body.id;
  const tool = (name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': owner });
  const workspaceId = (await h.api('GET', '/api/state')).body.workspaces.find((w) => w.isGit).id;
  await h.api('POST', '/api/sessions/' + owner + '/messages', { text: 'Required: verify schema' });
  await waitFor(async () => (await h.api('GET', '/api/sessions/' + owner + '/messages')).body.some((m) =>
    m.kind === 'user' && m.text === 'Required: verify schema'));
  const initial = node('document', { goal: '#done independent', acceptance: ['documented'], access: 'read', workspaceId });
  const first = await tool('submit_plan', { nodes: [initial] });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const settled = () => waitFor(async () => {
    const p = (await tool('plan_status', {})).body;
    if (!p.settledAt) return false;
    // The test invokes worker_done directly. The scheduler records settledAt
    // before the coordinator has received and drained its summary.
    const lead = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === owner);
    return lead?.status === 'idle' && !lead.executionQueued && !lead.queued && !lead.turnClosing && p;
  }, { what: 'the coordinator has settled the same revision', timeout: 25000 });
  const original = await settled();
  assert.equal(original.nodes[0].state, 'accepted');
  const premature = await tool('worker_done', { status: 'done', summary: 'Everything validated.' });
  assert.equal(premature.status, 409);
  assert.match(premature.body.error, /verify schema/);
  const claimed = node('claim', { goal: '#done looks fine', acceptance: ['verify schema'], access: 'read', workspaceId });
  assert.equal((await tool('revise_plan', { revision: original.revision, nodes: [initial, claimed] })).status, 200);
  const unsupported = await settled();
  assert.equal((await tool('worker_done', { status: 'done', summary: 'Validation passed.' })).status, 409);
  const script = path.join(temp, 'contract.cjs');
  fs.writeFileSync(script, "require('node:assert/strict').match(require('node:fs').readFileSync('README.md', 'utf8'), /line 1/);");
  assert.equal((await h.api('PUT', '/api/settings', { checks: { byWorkspace: { [workspaceId]: '"' + process.execPath + '" "' + script + '"' } } })).status, 200);
  const added = node('proof', { goal: '#done checked', acceptance: ['verify schema'], access: 'write', workspaceId });
  assert.equal((await tool('revise_plan', { revision: unsupported.revision, nodes: [initial, added] })).status, 200);
  const result = await settled();
  assert.equal(result.nodes[0].sessionId, original.nodes[0].sessionId);
  assert.equal((await tool('worker_done', { status: 'done', summary: 'Completed admitted steps.' })).status, 200);
});
