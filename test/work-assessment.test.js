import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import test from 'node:test';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { canCallTool } from '../server/orchestration-policy.js';
import { executionChoice } from '../server/workflow-intent.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function setup(t) {
  const root = tmpDir();
  const repos = ['alpha', 'beta'].map(name => makeRepo(path.join(root, name)));
  const h = await startTestServer({ workspaces: { root, repos }, agents: { mock: { userHooks: false, spawnGapMs: 0 } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const { workspaces } = await state();
  const [alpha, beta] = ['alpha', 'beta'].map(name => workspaces.find(w => w.name === name));
  const session = async id => (await state()).sessions.find(s => s.id === id);
  const messages = async id => (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
  const open = async (prompt, ws = alpha, extra = {}) => {
    const r = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: ws.path,
      workspaceId: ws.id, approvalMode: 'default', prompt, ...extra });
    assert.equal(r.status, 200, r.body.error);
    return r.body.id;
  };
  const prior = async (...args) => {
    const id = await open(...args);
    await waitFor(async () => { const s = await session(id); return s.turnCount && s.status === 'idle' && !s.turnClosing; });
    return id;
  };
  const agent = async id => {
    const s = await waitFor(async () => { const row = await session(id); return row?.mcpLease && row.pid && row; });
    const headers = { 'x-harness-token': deriveMcpToken(h.srv.token, id, s.mcpLease.id), 'x-harness-session': id };
    const call = (name, args) => h.api('POST', '/api/agent/' + name, args, headers);
    const inspected = await call('inspect_context', { include_work: true });
    assert.equal(inspected.status, 200, JSON.stringify(inspected.body));
    const { sourceMessageId, candidates } = inspected.body.workAssessment;
    const assess = args => call('assess_work', { finding: 'local_edit', source_message_id: sourceMessageId, ...args });
    return { assess, candidates, sourceMessageId, call };
  };
  const answer = (id, questionId, answer) => h.api('POST', '/api/sessions/' + id + '/answer', { questionId, answer, expectedTurn: 1 });
  return { h, alpha, beta, root, open, prior, session, messages, agent, answer };
}

test('assessment keeps explicit modes and never adds authority for worker, review or imported roles', () => {
  const s = { kind: 'chat', role: 'solo', workspaceId: 'w' };
  for (const fields of [{ parentId: 'parent' }, { role: 'reviewer' }, { role: 'worker' }, { readOnly: true },
    { origin: 'cli' }, { plan: {} }, { investigationOnly: true }, { approvalMode: 'plan' }, { taskId: 'T-1' }]) {
    assert.equal(canCallTool('assess_work', { ...s, ...fields }), false);
  }
  for (const input of ['Исправь вывод, не запускай параллельно', 'Do not split into independent steps', 'Свяжи это с прошлой работой']) {
    const choice = executionChoice(input, { workspaceCount: 1 });
    assert.equal(choice.assessmentPending, true);
    assert.equal(choice.executionMode, 'solo');
    for (const preference of ['solo', 'plan', 'team']) assert.equal(executionChoice(input, { preference }).executionMode, preference);
  }
});

test('inspect_context combines the current request with Git and project checks without changing scope', async t => {
  const x = await setup(t);
  const id = await x.open('Коммит и пуш #hang 30000');
  const { call, sourceMessageId } = await x.agent(id);
  const inspect = args => call('inspect_context', { include_work: true, ...args });
  for (const flags of [{ include_git: true, include_checks: true }, { include_git: true }, { include_checks: true }]) {
    const { status, body } = await inspect(flags);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.workAssessment.sourceMessageId, sourceMessageId);
    assert.equal(body.workAssessment.sessionId, id);
    assert.equal(body.git?.workspaceId, flags.include_git ? x.alpha.id : undefined);
    assert.equal(body.checks?.required, flags.include_checks ? false : undefined);
  }
  assert.equal((await inspect({ include_git: true, workspace_id: x.beta.id })).status, 400);
  assert.equal((await inspect({ include_checks: true, check_paths: ['../beta/README.md'] })).status, 400);
});

test('a live unbound lead can assess paraphrased scope once using the current source, not a stale request', async t => {
  const x = await setup(t);
  const id = await x.open('У этих двух частей нет общих зависимостей. Возьмём обе. #hang 12000');
  const { assess, call } = await x.agent(id);
  assert.equal((await call('assess_work', { finding: 'answer' })).status, 409);
  assert.equal((await assess({ source_message_id: 'invented' })).status, 409);
  const args = { action: 'new', finding: 'independent_parts' };
  const accepted = await assess(args);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.executionMode, 'team');
  assert.deepEqual(await assess(args), accepted);
  assert.equal((await assess({ action: 'new', finding: 'answer' })).status, 409);
  assert.equal((await x.session(id)).turnCount, 1);
});

test('a registered plain project can assess work, and a new Git boundary invalidates a proposed continuation', async t => {
  const x = await setup(t);
  const folder = path.join(x.root, 'plain');
  fs.mkdirSync(folder);
  const ws = (await x.h.api('POST', '/api/workspaces', { path: folder })).body;
  const old = await x.prior('Ограничение времени хранения', ws);
  const id = await x.open('У прежнего решения остался один крайний случай #hang 12000', ws);
  const { assess, candidates } = await x.agent(id);
  assert.deepEqual(candidates.map(c => c.sessionId), [old]);
  const proposal = await assess({ action: 'rework', target_session_id: old });
  assert.equal(proposal.status, 200, JSON.stringify(proposal.body));
  gitIn(folder, 'init', '-q');
  assert.equal((await x.answer(id, proposal.body.questionId, old)).status, 409);
  assert.equal((await x.session(old)).turnCount, 1);
});

test('manual chat proposals are project-scoped and require an exact user click before one delivery', async t => {
  const x = await setup(t);
  const old = await x.prior('Ограничение времени хранения', x.alpha, { title: 'Истечение записей' });
  const other = await x.prior('private', x.beta, { title: 'private-title' });
  const prompt = 'У вчерашнего решения остался один крайний случай #hang 12000';
  const id = await x.open(prompt);
  const { assess, candidates } = await x.agent(id);
  assert.deepEqual(candidates.map(c => c.sessionId), [old]);
  assert.doesNotMatch(JSON.stringify(candidates), /private-title|Ограничение времени/);
  assert.equal((await assess({ action: 'continue', target_session_id: other })).status, 409);
  const args = { action: 'rework', target_session_id: old };
  const proposal = await assess(args);
  assert.equal(proposal.status, 200, JSON.stringify(proposal.body));
  assert.deepEqual(await assess(args), proposal);
  const { questionId } = proposal.body;
  assert.ok(questionId);
  assert.equal((await x.messages(id)).filter(m => m.question).length, 1);
  assert.equal((await x.session(old)).turnCount, 1);
  assert.equal((await x.answer(id, questionId, '1')).status, 422);
  const chosen = await x.answer(id, questionId, old);
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  assert.equal(chosen.body.sessionId, old);
  assert.equal((await x.answer(id, questionId, old)).status, 200);
  await waitFor(async () => (await x.messages(old)).some(m => m.text === prompt));
  assert.equal((await x.messages(old)).filter(m => m.text === prompt).length, 1);
});

test('no_questions keeps ambiguity unresolved and a queued correction invalidates the source', async t => {
  const x = await setup(t);
  const old = await x.prior('Ранее открытая работа');
  const id = await x.open('Там ещё не всё #hang 12000', x.alpha, { autonomy: 'no_questions' });
  const { assess, call } = await x.agent(id);
  const response = await assess({ action: 'clarify' });
  assert.equal(response.body.state, 'unresolved');
  assert.equal((await x.messages(id)).some(m => m.question), false);
  assert.equal((await x.session(old)).turnCount, 1);
  assert.equal((await call('worker_run', { spec: 'must not run' })).status, 403);
  await x.h.api('POST', '/api/sessions/' + id + '/messages', { text: 'Не переноси ничего', deliveryMode: 'queue' });
  assert.equal((await assess({ action: 'clarify' })).status, 409);
});

test('Home handoff preserves requestId, refuses stale checkout on confirmation and never sends outside scope', async t => {
  const x = await setup(t);
  const old = await x.prior('Обработка задержки');
  const input = { input: 'Возьмём за основу предыдущий вариант #hang 12000', workspaceIds: [x.alpha.id],
    approvalMode: 'default', requestId: 'explicit-submission' };
  const send = async () => (await x.h.api('POST', '/api/handoff', input)).body.session.id;
  const id = await send();
  const { assess } = await x.agent(id);
  const proposed = await assess({ action: 'continue', target_session_id: old });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  assert.equal(await send(), id);
  gitIn(x.alpha.path, 'switch', '-q', '-c', 'other');
  assert.equal((await x.answer(id, proposed.body.questionId, old)).status, 409);
  assert.equal((await x.session(old)).turnCount, 1);
});

test('a negated ticket reference does not redirect an unrelated request to the assigned chat', async t => {
  const x = await setup(t);
  const task = (await x.h.api('POST', '/api/tasks', { title: 'Существующая работа', workspaceId: x.alpha.id })).body;
  const id = await x.open(undefined);
  assert.equal((await x.h.api('POST', '/api/tasks/' + task.id + '/assign', { sessionId: id })).status, 200);
  await waitFor(async () => { const s = await x.session(id); return s.turnCount && s.status === 'idle'; });
  const input = 'Не продолжай ' + task.id + ', здесь другая задача #hang 12000';
  const fresh = await x.open(input, { path: x.root });
  assert.notEqual(fresh, id);
  assert.equal((await x.session(fresh)).taskId, null);
  assert.equal((await x.session(id)).turnCount, 1);
});

test('a later human turn can be assessed again, but an expired lease or a former message cannot', async t => {
  const x = await setup(t);
  const id = await x.open('Узкое место поиска #hang 1400', { path: x.root }, { workspaceIds: [x.alpha.id] });
  const first = await x.agent(id);
  assert.equal((await first.assess({ action: 'new' })).body.executionMode, 'solo');
  await waitFor(async () => (await x.session(id)).status === 'idle');
  assert.equal((await first.assess({ action: 'new' })).status, 401);
  await x.h.api('POST', '/api/sessions/' + id + '/messages', {
    text: 'Теперь затронуты оба компонента, между ними нет зависимости #hang 12000', clientMessageId: 'follow-up-scope' });
  const second = await x.agent(id);
  assert.notEqual(first.sourceMessageId, second.sourceMessageId);
  assert.equal((await second.assess({ action: 'new', source_message_id: first.sourceMessageId })).status, 409);
  const choice = await second.assess({ action: 'continue', target_session_id: id, finding: 'independent_parts' });
  assert.equal(choice.status, 200, JSON.stringify(choice.body));
  assert.equal(choice.body.executionMode, 'team');
  assert.equal((await x.session(id)).turnCount, 2);
});

test('clarification lists only eligible chats and a later permission increase invalidates the choice', async t => {
  const x = await setup(t);
  const a = await x.prior('Одна версия', x.alpha, { title: 'Вариант' });
  const b = await x.prior('Ещё одна версия', x.alpha, { title: 'Вариант' });
  await x.prior('Секретный вариант', x.alpha, { approvalMode: 'auto', title: 'hidden' });
  const id = await x.open('Тот из двух вариантов хочется немного поменять #hang 12000');
  const { assess, candidates } = await x.agent(id);
  assert.deepEqual(new Set(candidates.map(c => c.sessionId)), new Set([a, b]));
  const [first, repeated] = await Promise.all([assess({ action: 'clarify' }), assess({ action: 'clarify' })]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(repeated, first);
  const questions = (await x.messages(id)).filter(m => m.question);
  assert.equal(questions.length, 1);
  assert.deepEqual(new Set(questions[0].question.options.map(o => o.value)), new Set([a, b]));
  assert.equal((await x.answer(id, first.body.questionId, 'Вариант')).status, 422);
  assert.equal((await x.h.api('PATCH', '/api/sessions/' + b, { approvalMode: 'auto' })).status, 200);
  assert.equal((await x.answer(id, first.body.questionId, b)).status, 409);
  assert.equal((await x.session(b)).turnCount, 1);
  assert.equal((await x.answer(id, first.body.questionId, a)).status, 200);
  assert.equal((await x.messages(id)).find(m => m.id === first.body.questionId).question.answer, 'Вариант');
});
