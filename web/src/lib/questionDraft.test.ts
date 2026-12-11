import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Message } from '../types.ts'
import { formatQuestionAnswers, questionAddress, questionAnswerText, questionDraftKey, restoreQuestionDraft } from './questionDraft.ts'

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

test('stored batch answers recover selections and preserve ambiguous raw text', async () => {
  const { formatQuestionAnswers, readQuestionAnswers } = await import('./questionDraft.ts')
  const parts = [{ text: 'Что?', options: [] }, { text: 'Как?', options: [] }]
  const answer = formatQuestionAnswers(parts, ['Первый', 'Строка 1\nСтрока 2'])
  assert.deepEqual(readQuestionAnswers(parts, answer), ['Первый', 'Строка 1\nСтрока 2'])
  assert.equal(readQuestionAnswers(parts, answer + '\n2. «Как?» — Неоднозначно'), null)
  assert.equal(readQuestionAnswers(parts, 'Ответы записаны в старом формате'), null)
})
