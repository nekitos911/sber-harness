import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acpEvents } from '../server/acp.js';
import { asksForDecision, markPlanForReview, notePlan } from '../server/agent-plan.js';

const step = (content, status = 'pending') => ({ content, status });

test('прямую просьбу выбрать действие нельзя считать ожиданием фоновой работы', () => {
  for (const text of [
    'Что нужно от тебя — одно из двух:\n1. Скажи «делай» — открою PR.\n2. Переключи проект.',
    'Готово. Жду вашего подтверждения для публикации.',
    'Что выбираете — 1 или 2?',
    'Подтверди, можно ли отправить ветку.',
    'Уточните, нужно ли подводить итоги.',
    'Жду уточнения.',
    'Жду от тебя решения.',
    'Продолжать разрешение конфликта и затем сборку офлайн (или отменить слияние) — жду выбора.',
    'Please confirm before I push.',
  ]) assert.equal(asksForDecision(text), true, text);
  for (const text of [
    'Жду результата проверки.', 'Жду ответа от API.', 'Подтверждения больше не жду.',
    'Подтверждение уже получено. Продолжаю.', 'Если хочешь, потом расскажу подробнее.',
    'Документация:\n> Жду вашего разрешения.\nПродолжаю.',
    'Пример текста:\n~~~\nСкажи «делай»\n~~~\nПроверяю сборку.',
  ]) assert.equal(asksForDecision(text), false, text);
});

test('ACP plan: сохраняются исходные статусы и порядок, закрывшиеся пункты остаются в прогрессе', () => {
  const events = readFileSync(new URL('./fixtures/gigacode.acp-plan.ndjson', import.meta.url), 'utf8')
    .trim().split(/\r?\n/).flatMap(line => acpEvents(JSON.parse(line).params.update));
  const plans = events.filter(e => e.type === 'plan');
  assert.equal(plans.length, 4);
  const s = { turnCount: 3 };
  const revisions = [];
  for (const { entries } of plans) {
    assert.equal(notePlan(s, entries), true);
    revisions.push(s.planProgress.revision);
    assert.equal(s.planProgress.turn, 3);
    assert.ok(Number.isSafeInteger(s.planProgress.updatedAt));
    assert.deepEqual(s.planProgress.steps, entries.map(({ content, status }) => ({ text: content, status })));
    assert.deepEqual(s.planOpen, entries.filter(e => e.status !== 'completed').map(e => e.content));
  }
  assert.deepEqual(revisions, [1, 1, 2, 2]);
  assert.deepEqual(s.planOpen, []);
  assert.equal(markPlanForReview(s), false);
});

test('todo_write: отмена, статус и повтор не создают новую редакцию, правка и перестановка создают', () => {
  const s = { turnCount: 1 };
  const entries = [step('  Сверить сроки  '), step('Запросить ответ', 'cancelled'), step('Посчитать', 'in_progress')];
  assert.equal(notePlan(s, entries), true);
  assert.deepEqual(s.planOpen, ['Сверить сроки', 'Посчитать']);
  assert.deepEqual(s.planProgress.steps.map(e => e.status), ['pending', 'cancelled', 'in_progress']);
  const snapshot = s.planProgress;
  assert.equal(notePlan(s, entries), false);
  assert.equal(s.planProgress, snapshot);
  entries[0].status = 'done';
  assert.equal(notePlan(s, entries), true);
  assert.deepEqual(s.planOpen, ['Посчитать']);
  assert.equal(s.planProgress.steps[0].status, 'completed');
  assert.equal(s.planProgress.revision, 1);
  entries[2].content = 'Посчитать с учётом комиссии';
  notePlan(s, entries);
  assert.equal(s.planProgress.revision, 2);
  notePlan(s, entries.reverse());
  assert.equal(s.planProgress.revision, 3);
  notePlan(s, entries.slice(1));
  assert.equal(s.planProgress.revision, 4);
  assert.deepEqual(s.planOpen, []);
});

test('уточнение помечает только открытый план, повторное подтверждение снимает метку', () => {
  const s = { turnCount: 4, planNudged: 'оставить' };
  assert.equal(markPlanForReview(s), false);
  assert.equal(s.planNudged, 'оставить');
  const entries = [step('Уточнить расчёт'), step('Сверить договор', 'completed')];
  notePlan(s, entries);
  assert.equal(markPlanForReview(s), true);
  assert.equal(s.planProgress.needsReview, true);
  assert.ok(!s.planNudged);
  assert.equal(markPlanForReview(s), false);
  assert.equal(notePlan(s, entries), true);
  assert.ok(!s.planProgress.needsReview);
  assert.equal(s.planProgress.revision, 1);
  assert.equal(notePlan(s, entries), false);
  s.turnCount++;
  assert.equal(notePlan(s, entries), true);
  assert.equal(s.planProgress.turn, 5);
  assert.equal(s.planProgress.revision, 1);
});

test('остаток planOpen не выдаётся за полную редакцию или текущий шаг', () => {
  const s = { planOpen: ['Проверить', 'Уточнить'], planNudged: 'Проверить\nУточнить', turnCount: 2 };
  assert.equal(markPlanForReview(s), true);
  assert.equal(s.planProgress.needsReview, true);
  assert.equal(s.planProgress.legacy, true);
  assert.deepEqual(s.planProgress.steps, s.planOpen.map(text => ({ text, status: 'pending' })));
  assert.ok(!s.planNudged);
  assert.equal(notePlan(s, [step('Начать', 'completed'), step('Проверить', 'cancelled'), step('Уточнить', 'completed')]), true);
  assert.deepEqual(s.planOpen, []);
  assert.equal(s.planProgress.revision, 1);
  assert.ok(!s.planProgress.legacy && !s.planProgress.needsReview);
  assert.equal(markPlanForReview(s), false);
});

test('одинаковое начало длинных шагов не маскирует исправление в конце', () => {
  const s = {};
  const prefix = 'Сверить ' + 'бюджет '.repeat(320);
  notePlan(s, [step(prefix + 'январь')]);
  assert.equal(notePlan(s, [step(prefix + 'февраль')]), true);
  assert.equal(s.planProgress.revision, 2);
  assert.equal(notePlan(s, [step(prefix + 'февраль', 'in_progress')]), true);
  assert.equal(s.planProgress.revision, 2);
  assert.equal(notePlan(s, [step(prefix + 'февраль', 'in_progress')]), false);
  assert.equal(s.planProgress.steps[0].text.length, 2000);
  assert.ok(s.planProgress.steps[0].text.endsWith('…'));
  assert.doesNotMatch(JSON.stringify(s), /январь|февраль/);
  const restored = structuredClone(s);
  assert.equal(notePlan(restored, [step(prefix + 'февраль', 'in_progress')]), false);
  assert.equal(notePlan(restored, [step(prefix + 'март', 'in_progress')]), true);
  assert.equal(restored.planProgress.revision, 3);
});

test('некорректное обновление целиком отвергается, только явный пустой массив очищает план', () => {
  const s = { turnCount: 2 };
  notePlan(s, [step('Шаг')]);
  markPlanForReview(s);
  const before = structuredClone(s);
  for (const bad of [undefined, null, {}, 'шаг', [null], ['шаг'], [{ content: 'Шаг' }], [step(34)],
    [step('  ')], [step('\0')], [step('Шаг', 'unknown')], [step('Шаг', ['pending'])], [step('Другой'), null], Array(2)]) {
    assert.equal(notePlan(s, bad), false);
    assert.deepEqual(s, before);
  }
  assert.equal(notePlan(s, []), true);
  assert.deepEqual(s.planOpen, []);
  assert.equal(s.planProgress, undefined);
  assert.equal(notePlan(s, []), false);
  assert.equal(markPlanForReview(s), false);
});

test('закрытие обычным статусом не сбрасывает защиту от повторного напоминания', () => {
  const s = { turnCount: 1, planNudged: 'Сверить тариф' };
  notePlan(s, [step('Сверить тариф', 'completed')]);
  assert.equal(markPlanForReview(s), false);
  assert.equal(s.planNudged, 'Сверить тариф');
  notePlan(s, [step('Сверить тариф')]);
  assert.equal(s.planNudged, 'Сверить тариф');
  assert.equal(markPlanForReview(s), true);
  assert.ok(!s.planNudged);
});

test('план не копирует параметры инструмента, секреты и полный длинный текст', () => {
  const s = { turnCount: 1 };
  const input = [
    { ...step('Проверить SC_TOKEN=private-sample'), id: 'secret-id', description: 'полный текст пользователя' },
    step('Сверить Bearer  sample.bearer в https://login:sample-password@example.invalid'),
    step('ghp_abcdefghijklmnopqrstuvwxyz'),
    step('Сверить --password "secret option" и client-secret=very-private'),
    step('Проверить -----BEGIN PRIVATE KEY-----\nprivate-key-data\n-----END PRIVATE KEY-----'),
    step('А'.repeat(2050) + 'дальний хвост'),
  ];
  assert.equal(notePlan(s, input), true);
  assert.equal(s.planOpen.length, input.length);
  assert.deepEqual(s.planProgress.steps.map(e => e.text.slice(0, 200)), s.planOpen);
  assert.ok(s.planOpen.every(text => text.length > 0 && text.length <= 200));
  assert.doesNotMatch(JSON.stringify(s), /private-sample|sample\.bearer|sample-password|ghp_|дальний хвост|secret-id|полный текст пользователя|secret option|very-private|private-key-data/);
  assert.equal(input[0].content, 'Проверить SC_TOKEN=private-sample');
});

test('полный шаг до 2000 символов, напоминание до 200, без разрыва символа', () => {
  const s = {};
  const texts = ['Проверить «два  пробела»', 'Б'.repeat(200), 'А'.repeat(201), 'П'.repeat(2000), 'В'.repeat(1999) + '📁', 'Г'.repeat(199) + '📁'];
  notePlan(s, texts.map(text => step(text)));
  assert.deepEqual(s.planProgress.steps.slice(0, 4).map(e => e.text), texts.slice(0, 4));
  assert.equal(s.planProgress.steps[4].text, 'В'.repeat(1999) + '…');
  assert.equal(s.planProgress.steps[5].text, texts[5]);
  assert.deepEqual(s.planOpen, [texts[0], texts[1], 'А'.repeat(200), 'П'.repeat(200), 'В'.repeat(200), 'Г'.repeat(199)]);
});

test('a shrinking checklist continues across verified steps without another user prompt', async t => {
  const { startTestServer, tmpDir, rmrf, waitFor } = await import('./helpers.js');
  const cwd = tmpDir('plan-progress-');
  const command = [process.execPath, fileURLToPath(new URL('./fixtures/agent-plan.mjs', import.meta.url))];
  const app = await startTestServer({
    agents: { fixture: { launcher: 'mock', transport: 'acp', approvalMode: 'default', command } },
    orchestration: { planCheck: true },
  });
  t.after(async () => { await app.close(); rmrf(cwd); });
  const { body: chat } = await app.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd, prompt: 'Выполни этапы #progress' });
  const result = await waitFor(async () => {
    const s = (await app.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
    return s.turnCount >= 2 && !s.turnClosing && s.status === 'idle' && !s.queued && !s.executionQueued && s;
  });
  assert.equal(result.turnCount, 4);
  assert.deepEqual(result.planOpen, []);
  assert.equal(result.incompleteTurn, undefined);
});

for (const mode of ['', 'yes', 'checked']) test('ACP rechecks the goal once after a question, mode=' + (mode || 'normal'), async t => {
  const stale = mode === 'yes';
  const { startTestServer, tmpDir, rmrf, waitFor } = await import('./helpers.js');
  const cwd = tmpDir('plan-recheck-');
  const command = [process.execPath, fileURLToPath(new URL('./fixtures/agent-plan.mjs', import.meta.url))];
  const app = await startTestServer({
    agents: { fixture: { launcher: 'mock', transport: 'acp', approvalMode: 'default', command,
      env: { MOCK_STALE_PLAN: mode } } },
    orchestration: { planCheck: true },
  });
  t.after(async () => { await app.close(); rmrf(cwd); });
  const { body: chat } = await app.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd, prompt: 'Сверь отчёты #question-before-work' });
  const state = async () => (await app.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
  const messages = async () => (await app.api('GET', '/api/sessions/' + chat.id + '/messages')).body;
  const q = await waitFor(async () => (await messages()).find(m => m.kind === 'question'));
  await waitFor(async () => { const s = await state(); return s.status === 'idle' && !s.turnClosing; });
  const answer = await app.api('POST', '/api/sessions/' + chat.id + '/answer', {
    questionId: q.id, expectedTurn: 1, answer: 'Рядом с отчётами #after-answer',
  });
  assert.equal(answer.status, 200);
  const final = await waitFor(async () => {
    const s = await state();
    return s.turnCount >= 2 && !s.turnClosing && s.status === 'idle' && !s.queued && !s.executionQueued && s;
  });
  const log = await messages();
  assert.ok(log.some(m => m.text.startsWith('Следующий шаг')));
  assert.equal(final.turnCount, 3);
  const reminders = log.filter(m => m.kind === 'user' && m.from === 'harness');
  assert.equal(reminders.length, 1);
  assert.doesNotMatch(reminders[0].text, /Старый расчёт|Сверить тариф/);
  assert.equal(!!final.planProgress.needsReview, stale);
  assert.equal(final.planOpen.length, stale ? 2 : 0);
  assert.equal(final.incompleteTurn, stale ? 3 : undefined);
  assert.ok(!log.some(m => m.kind === 'system' && m.text.includes('Автопродолжение остановлено')));
  if (stale) assert.equal(final.incompleteReason, 'plan_review');
  if (mode === 'checked') {
    assert.deepEqual(log.filter(m => m.tool).map(m => m.tool.name), ['run_shell_command', 'run_shell_command', 'todo_write']);
    assert.deepEqual(final.planProgress.steps.map(step => step.status), ['completed', 'completed', 'cancelled']);
  }
});

test('Runtime: ACP, уточнение с отказом todo_write, успешный поздний ввод и пустой план', async t => {
  const { startTestServer, tmpDir, rmrf, waitFor } = await import('./helpers.js');
  const cwd = tmpDir('agent-plan-');
  let app;
  t.after(async () => {
    try { await app?.close(); } finally { rmrf(cwd); }
  });
  const command = [process.execPath, fileURLToPath(new URL('./fixtures/agent-plan.mjs', import.meta.url))];
  app = await startTestServer({
    agents: { fixture: { launcher: 'mock', transport: 'acp', approvalMode: 'default', command } },
    orchestration: { planCheck: false },
  });
  const { body: chat } = await app.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd, prompt: 'Составь план' });
  assert.ok(chat.id, chat.error);
  async function turn(number, text) {
    if (text) {
      const response = await app.api('POST', '/api/sessions/' + chat.id + '/messages', { text });
      assert.ok(response.status < 300, response.body?.error);
    }
    return waitFor(async () => {
      const s = (await app.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
      return s?.turnCount === number && !s.turnClosing && !s.executionQueued && s.status === 'idle' && s;
    }, { what: 'plan turn ' + number });
  }
  const first = await turn(1);
  assert.deepEqual(first.planOpen, ['Проверить срок', 'Сверить тариф']);
  assert.ok(first.planProgress, 'подтверждённый план должен появиться в /api/state');
  assert.deepEqual(first.planProgress.steps.map(e => e.status), ['pending', 'in_progress', 'cancelled']);
  const failed = await turn(2, 'Уточнение только для агента #reject');
  assert.deepEqual(failed.planProgress, { ...first.planProgress, needsReview: true });
  assert.deepEqual(failed.planOpen, first.planOpen);
  const accepted = await turn(3, 'Проверь тариф снова #accept');
  assert.deepEqual(accepted.planOpen, ['Проверить срок']);
  assert.deepEqual(accepted.planProgress.steps.map(e => e.status), ['pending', 'completed', 'cancelled']);
  assert.equal(accepted.planProgress.revision, first.planProgress.revision);
  assert.equal(accepted.planProgress.turn, 3);
  assert.ok(!accepted.planProgress.needsReview);
  const cleared = await turn(4, 'Убери план #clear');
  assert.deepEqual(cleared.planOpen, []);
  assert.equal(cleared.planProgress, undefined);
});
