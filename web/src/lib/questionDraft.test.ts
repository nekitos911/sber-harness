import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Message } from '../types.ts'
import { formatQuestionAnswers, questionAddress, questionAnswerText, questionDraftKey, questionLayout, readQuestionAnswers, restoreQuestionDraft, selectedAnswers } from './questionDraft.ts'

test('a mirrored question uses the original session, question id and turn for drafts and answers', () => {
  const origin = { id: 'm1', sessionId: 'worker', turn: 8 } as Message
  const mirror = { id: 'm3', sessionId: 'root', turn: 4, question: {
    originQuestionId: origin.id, originSessionId: origin.sessionId, originTurn: origin.turn,
  } } as Message
  assert.deepEqual(questionAddress(mirror), questionAddress(origin))
  assert.equal(questionDraftKey(questionAddress(mirror)), questionDraftKey(questionAddress(origin)))
  assert.notEqual(questionDraftKey(questionAddress({ ...origin, turn: 9 })), questionDraftKey(questionAddress(origin)))
  assert.notEqual(questionDraftKey(questionAddress({ ...origin, id: 'm2' })), questionDraftKey(questionAddress(origin)))
})

test('batch draft restores its step, text and choices, filtering a changed choice set', () => {
  const parts = [{ text: 'First', options: [{ label: 'A' }, { label: 'B' }] }, {
    text: 'Second', multiSelect: true, options: [{ label: 'C' }, { label: 'D' }],
  }]
  const saved = { step: 1, answers: [{ selected: ['gone', 'B'] }, { text: 'row 1\nrow 2', selected: ['C', 'C', 'D'] }] }
  const draft = restoreQuestionDraft(saved, parts)
  assert.equal(draft.step, 1)
  assert.deepEqual(draft.answers, [{ text: '', selected: ['B'] }, { text: 'row 1\nrow 2', selected: ['C', 'D'] }])
  assert.equal(formatQuestionAnswers(parts, draft.answers.map(questionAnswerText)), '1. «First» — B\n2. «Second» — row 1\nrow 2')
  assert.match(formatQuestionAnswers(parts, ['B', '']), /2\. «Second» — пропущен/)
  assert.equal(formatQuestionAnswers(parts.slice(0, 1), ['B']), 'B')
})

test('stored batch answers recover selections and preserve ambiguous raw text', () => {
  const parts = [{ text: 'Что?', options: [] }, { text: 'Как?', options: [] }]
  const answer = formatQuestionAnswers(parts, ['Первый', 'Строка 1\nСтрока 2'])
  assert.deepEqual(readQuestionAnswers(parts, answer), ['Первый', 'Строка 1\nСтрока 2'])
  assert.equal(readQuestionAnswers(parts, answer + '\n2. «Как?» — Неоднозначно'), null)
  assert.equal(readQuestionAnswers(parts, 'Ответы записаны в старом формате'), null)
})

test('ten long questions retain multiline answers and selections containing commas', () => {
  const words = Array.from({ length: 100 }, (_, i) => 'слово' + i).join(' ')
  const options = [{ label: 'Документы, отчёты' }, { label: 'Проверки, тесты' }]
  const parts = Array.from({ length: 10 }, (_, i) => ({ text: words + i, multiSelect: true, options }))
  const responses = parts.map((_, i) => i ? words + '\n' + i : 'Проверки, тесты, Документы, отчёты')
  const answers = readQuestionAnswers(parts, formatQuestionAnswers(parts, responses))
  assert.deepEqual(answers, responses)
  assert.deepEqual(selectedAnswers(parts[0], responses[0]), new Set([1, 0]))
  assert.equal(selectedAnswers(parts[0], responses[1]), null)
  assert.equal(selectedAnswers({ ...parts[0], options: [...options, { label: 'Проверки' }] }, responses[0]), null)
})

const intro = 'Нашёл 8 задач. Вопросы по деталям:'
const prompts = [
  'На что опираться, генератор или вручную?',
  'Куда класть результат, рядом с репозиториями? Так не придётся писать внутрь.',
  'Проверка уже работает. Оставить контракт без изменений, верно?',
]
const ask = { id: 'm1', source: 'harness', optional: true, options: [], text: [intro, ...prompts.map((text, i) => `${i + 1}. ${text}`)].join('\n') }

test('one optional ask can have independent numbered questions with an introduction and explanations', () => {
  const { parts, introduction } = questionLayout(ask)
  assert.equal(introduction, intro)
  assert.deepEqual(parts.map(p => p.text), prompts)
  assert.ok(parts.every(p => p.options.length === 0))
  const saved = restoreQuestionDraft({ step: 1, answers: [{ text: 'Вручную' }, { text: 'Рядом' }, {}] }, parts)
  assert.deepEqual(questionLayout(ask, saved).parts, parts)
  assert.equal(restoreQuestionDraft(saved, parts).answers[1].text, 'Рядом')
  const answer = formatQuestionAnswers(parts, ['Вручную', 'Рядом\nВ отдельной папке', 'Да'])
  assert.deepEqual(readQuestionAnswers(questionLayout({ ...ask, answer, answered: true }).parts, answer), ['Вручную', 'Рядом\nВ отдельной папке', 'Да'])
  const mixed = questionLayout({ ...ask, text: '1) Откуда брать данные?\r\nПояснение к первому.\r\n\r\n2. Что проверить?' })
  assert.deepEqual(mixed.parts.map(p => p.text), ['Откуда брать данные?\nПояснение к первому.', 'Что проверить?'])
})

test('a numbered technical ask preserves inline paths, quoted wording, service names and annotations', () => {
  const header = 'Нашёл задачи по сервисам save/read/validate. Вопросы по деталям:'
  const rows = [
    '«Часть работы уже сделана» — использовать генератор (сборка/тесты) или сделать вручную?',
    'Куда класть результат: `C:\\work\\api-<план>` с `service-api.yml` и отчётом? Так не придётся менять исходники.',
    'Учитывать только ограничения из кода (maxLength/format из @Size, @Min). Оставить YAML без правок, верно?',
  ]
  const text = [header, ...rows.map((row, i) => (i + 1) + '. ' + row)].join('\n')
  const result = questionLayout({ ...ask, text })
  assert.equal(result.introduction, header)
  assert.deepEqual(result.parts.map(part => part.text), rows)
  const answers = ['Генератор', 'Да', 'Сохранить без правок']
  assert.deepEqual(readQuestionAnswers(result.parts, formatQuestionAnswers(result.parts, answers)), answers)
})

test('an existing free-form answer or one-field draft stays attached to the whole question', () => {
  const answer = 'Один ответ\nна все пункты'
  const saved = { step: 0, answers: [{ text: answer, selected: [] }] }
  assert.deepEqual(restoreQuestionDraft(saved, questionLayout(ask, saved).parts), saved)
  const closed = { ...ask, answer, answered: true }
  assert.deepEqual(questionLayout(closed).parts, [closed])
  assert.equal(questionLayout({ ...ask, answered: true, resolved: 'skipped' }).parts.length, 1)
})

test('choices, incomplete enumeration, code, commands, URLs and version numbers stay in one field', () => {
  for (const text of [
    'Что выбираем?\n(1) Первая\n(2) Вторая\n(3) Третья',
    'Что выбираем?\n1. Генератор?\n2. Вручную?', 'Варианты:\n1. Да?\n2. Нет?',
    '1. Один вопрос?', '2. Что?\n3. Где?', '1. Кто?\n3. Где?', '1. Кто?\n1. Где?',
    '1. Начать\n2. Проверить?', '1. Первый?\n2. Второй', '1. Что? 2. Где?',
    '1.2. Что?\n2.3. Где?', '1. Версия 1.2.3?\n2. Версия 2.0?',
    '1. /review?\n2. /test?', '1. git status?\n2. npm test?',
    '1. Что в https://example.test/x?a=1?\n2. Где?', '1. [Где?](file.md)\n2. Как?',
    '1. Проверить docs.example.org?\n2. Что дальше?', '1. runCheck()?\n2. resetState()?',
    '1. const value = input?\n2. const next = output?',
    '1. Как запустить `npm test`?\n2. Где?', '```\n1. Кто?\n2. Что?\n```',
    '    1. Кто?\n    2. Где?', '> 1. Что?\n> 2. Зачем?',
  ]) assert.equal(questionLayout({ ...ask, text }).parts.length, 1, text)
})

test('structured choices, native batches, routing and managed decisions keep the original contract', () => {
  const parts = [{ text: 'Нативный вопрос', options: [{ label: 'А' }] }]
  assert.equal(questionLayout({ ...ask, parts }).parts, parts)
  for (const question of [
    { ...ask, options: [{ label: 'Да' }] }, { ...ask, multiSelect: true }, { ...ask, source: 'routing' },
    { ...ask, authority: { kind: 'user' as const } }, { ...ask, deferredUser: true }, { ...ask, optional: false },
    { ...ask, attemptId: 'attempt', revision: 1 },
  ]) assert.deepEqual(questionLayout(question).parts, [question])
})
