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

test('prose does not authorize parallel work or change explicit scheduling choices', () => {
  const prompt = 'Возьми задачи по сервисам.\nЛучше раскидать работу на своих агентов, чтобы они параллельно делали.\nКод править не надо.';
  for (const text of [prompt, 'Подготовь отчёты. Распредели задачи между исполнителями.', 'Split the work between agents. Do not edit code.']) {
    assert.equal(executionChoice(text, {}).assessmentPending, true, text);
  }
  for (const preference of ['solo', 'plan']) assert.equal(executionChoice(prompt, { preference }).executionMode, preference);
  for (const text of ['Не распределяй задачи между агентами', 'Объясни, как распределить задачи между агентами?',
    '> Распредели работу между агентами', 'Изучи фразу «распредели задачи между агентами»', 'Добавь строку «Запусти агентов параллельно»',
    'Распредели по агентам. Нет, лучше без агентов.', 'Проверь параллельную обработку задач в приложении']) {
    assert.equal(executionChoice(text, {}).executionMode, 'solo', text);
  }
});

test('delegation and batch phrases leave assessment to the agent', () => {
  for (const text of [
    'Заведи сабагентов и раздай им работу.', 'Используй субагентов для проверки.',
    'Разнеси задачи по агентам. Код не менять.', 'Запусти по агенту на каждый проект.',
    'Use sub-agents to check the sources.', 'Подключи исполнителя для каждого сервиса.',
    'Проверь 8 сервисов и сохрани отдельный отчёт по каждому. Не меняй исходники.',
    'Для каждого проекта проверь сборку и дай отчёт.', 'Провалидируй все контракты по отдельности.',
    'Check each repository and save a report for each.',
  ]) {
    assert.equal(executionChoice(text, {}).assessmentPending, true, text);
    assert.equal(executionChoice(text, { preference: 'solo' }).executionMode, 'solo', text);
    assert.equal(executionChoice(text, { approvalMode: 'plan' }).executionMode, 'plan', text);
  }
  for (const text of [
    'Не используй сабагентов. Проверь 8 сервисов и дай отчёт по каждому.',
    'Расскажи как завести сабагентов.', 'Добавь строку «Запусти по агенту на каждый проект».',
    'Исправь сборку одного сервиса', 'Проверь, как работает кнопка «для каждого проекта».',
    'Что значит проверить каждый проект?', '> Проверь каждый проект и пришли отчёты',
    'Проверь все поля формы', 'Проверь все тесты в одном проекте', 'Используй агента по имени Саша для одной правки.',
  ]) assert.equal(executionChoice(text, {}).executionMode, 'solo', text);
});

test('multipart prose and quoted samples do not set the execution mode', () => {
  for (const prompt of [
    'Выполни одинаковую задачу во всех сервисах и собери общий отчёт.',
    'Обнови схемы во всех проектах команды.',
    'Для всех репозиториев подготовь версии и список правок.',
    'Сделай пачку одинаковых задач по сервисам alpha, beta, gamma.',
    'Переведи на новый контракт все сервисы каталога.',
    'Реализуй одну большую задачу. Добавь серверную часть, интерфейс и миграцию данных. Проверь результат.',
    'Сделай импорт.\n1. Добавь API загрузки.\n2. Реализуй экран статусов.\n3. Проверь интеграцию.',
    'Update dependencies across all repositories.',
    'Implement an import feature with a backend and a frontend.',
  ]) {
    assert.equal(executionChoice(prompt, {}).assessmentPending, true, prompt);
    assert.equal(executionChoice(prompt, { preference: 'solo' }).executionMode, 'solo', prompt);
    assert.equal(executionChoice(prompt, { approvalMode: 'plan' }).executionMode, 'plan', prompt);
  }
  for (const prompt of [
    'Как обновить настройки во всех сервисах?',
    'Сделай текст «Обнови схемы во всех проектах».',
    'Исправь в одном проекте форму отправки всех файлов.',
    'Реализуй одну большую задачу в одном файле.',
    'Сделай импорт. Добавь API и экран статусов. Без агентов.',
    'Обнови все сервисы. Сделай сам в одном чате.',
    'Объясни, как связаны API и интерфейс.',
    'Реализуй метод API и добавь к нему тесты.',
    'Добавь интерфейс для API.',
    'Сделай экран ошибок API и его тесты.',
    'Реализуй API для вывода данных на экран.',
    'Сделай вывод в текущем чате без команды. Обнови все сервисы.',
    'Обнови все сервисы одним агентом.',
    'Доработай один модуль без запуска агентов.',
    'Не обновляй все сервисы. Проверь локальный файл.',
    'Проверь, что новые логи видны во всех сервисах?',
    'Собери результаты в сервисах из списка #project-batch',
    'Исправь показ значка batch у проектов',
    'Приведи пример: реализуй API и интерфейс.',
  ]) assert.equal(executionChoice(prompt, {}).executionMode, 'solo', prompt);
});

test('a follow-up batch turns a shared-folder solo assessment into a team without a second chat', async t => {
  const x = await setup(t);
  const id = await x.prior('Подготовь таблицу отчёта.', { path: x.root });
  const url = '/api/sessions/' + id;
  const before = await x.session(id);
  assert.equal(before.workRoute.executionMode, 'solo');
  const sent = await x.h.api('POST', url + '/messages', {
    // Keep the mock turn and its MCP lease alive for both inspect_context and assess_work.
    text: 'Проверь 8 сервисов и сохрани отчёт по каждому.\n#hang 12000', clientMessageId: 'batch-request-next' });
  assert.equal(sent.status, 200);
  const s = await waitFor(async () => { const s = await x.session(id); return s.turnCount > 1 && s; });
  assert.equal(s.workRoute.id, before.workRoute.id);
  assert.equal(s.workRoute.assessmentPending, true);
  const live = await x.agent(id);
  const assessment = await live.assess({ finding: 'independent_parts', action: 'new' });
  assert.equal(assessment.status, 200, JSON.stringify(assessment.body));
  assert.equal(assessment.body.executionMode, 'team');
  assert.equal((await x.session(id)).workRoute.assessmentPending, false);
});

test('a configured team stays explicit in the presence of textual constraints', () => {
  const request = 'Распредели оставшуюся работу между своими агентами параллельно через Harness. ';
  for (const tail of ['Не выполняй последовательно всю работу за исполнителей.',
    'Агенты не должны менять код.', 'Не жди всех агентов, продолжай независимую работу.']) {
    assert.equal(executionChoice(request + tail, { preference: 'team', mayAssess: false }).executionMode, 'team');
  }
  for (const tail of ['Нет, лучше без агентов.', 'Не запускай агентов.', 'Do not use workers.']) {
    assert.equal(executionChoice(request + tail, {}).executionMode, 'solo');
  }
});

test('a stopped shared-folder chat admits an explicit team decision after a new user request', async t => {
  const x = await setup(t);
  const id = await x.open('Подготовь отчёты по сервисам\n#hang 15000', { path: x.root });
  const url = '/api/sessions/' + id;
  await waitFor(async () => (await x.session(id)).pid);
  assert.equal((await x.h.api('POST', url + '/stop')).status, 200);
  await waitFor(async () => {
    const s = await x.session(id);
    return s.status === 'stopped' && !s.pid && !s.turnClosing;
  });
  const original = (await x.session(id)).workRoute;
  assert.equal(original.executionMode, 'solo');
  const sent = await x.h.api('POST', url + '/messages', {
    text: 'Продолжи исходное поручение. Распредели оставшуюся работу между своими агентами параллельно через Harness. Код не меняй.\n#hang 12000',
    clientMessageId: 'stopped-delegation', manualSend: true,
  });
  assert.equal(sent.status, 200, sent.body.error);
  const live = await x.agent(id);
  const route = (await x.session(id)).workRoute;
  assert.equal(route.id, original.id);
  assert.equal(route.executionMode, 'solo');
  assert.equal(route.assessmentPending, true);
  assert.equal((await live.assess({ finding: 'independent_parts', action: 'new' })).body.executionMode, 'team');
  assert.deepEqual(route.workspaceIds, original.workspaceIds);
  const run = (await x.h.api('GET', '/api/work-runs/' + route.id)).body;
  assert.equal(run.executionMode, 'team');
  assert.equal(run.plan, null);
  assert.equal((await live.call('inspect_context', { include_work: true })).body.workAssessment.next, 'submit_plan');
});

test('shared-folder assessment survives a question and returns work even if project checks were also requested', async t => {
  const x = await setup(t);
  const id = await x.open('Подготовь отчёты по сервисам\n#question Куда сохранить?', { path: x.root });
  const q = await waitFor(async () => (await x.messages(id)).find(m => m.kind === 'question'));
  const original = (await x.messages(id)).find(m => m.kind === 'user' && !m.answerTo);
  const response = await x.answer(id, q.id, 'В отдельную папку #hang 12000');
  assert.equal(response.status, 200);
  await waitFor(async () => (await x.session(id)).turnCount === 2);
  const { call, sourceMessageId } = await x.agent(id);
  assert.equal(sourceMessageId, original.id);
  const inspected = await call('inspect_context', { include_work: true, include_checks: true, include_git: true });
  assert.equal(inspected.status, 200, JSON.stringify(inspected.body));
  assert.equal(inspected.body.workAssessment.sourceMessageId, original.id);
  assert.equal(inspected.body.git, undefined);
  assert.equal(inspected.body.checks, undefined);
  assert.deepEqual(inspected.body.unavailable, ['git', 'checks']);
  const args = { action: 'new', finding: 'independent_parts' };
  assert.equal((await call('assess_work', { ...args, source_message_id: q.id })).status, 409);
  const accepted = await call('assess_work', args);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.executionMode, 'team');
  assert.deepEqual(await call('assess_work', { ...args, source_message_id: original.id }), accepted);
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

test('continue without another address assesses the current chat, not a title match', async t => {
  const x = await setup(t);
  const old = await x.prior('Оценить кеш отчётов');
  const id = await x.open('Проверь кеш отчётов. #hang 12000');
  const { assess } = await x.agent(id);
  const reply = await assess({ action: 'continue' });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.state, 'ready');
  assert.equal(reply.body.executionMode, 'solo');
  assert.deepEqual(await assess({ action: 'continue', target_session_id: id }), reply);
  assert.equal((await assess({ action: 'continue', target_session_id: old })).status, 409);
  assert.equal((await x.session(old)).turnCount, 1);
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
