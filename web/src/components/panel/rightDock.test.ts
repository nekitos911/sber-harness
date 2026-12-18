import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Message, Session } from '../../types'
import { workSnapshot } from '../../lib/overview.ts'
import { fileRecipient, fileRecipients, NEW_CHAT } from './fileRecipient.ts'

const chat = (id: string, extra: Partial<Session> = {}) => ({
  id, kind: 'chat', title: id, cwd: 'C:/repo', status: 'idle', turnCount: 2, ...extra,
}) as Session

test('file comment requires a choice even with one eligible chat, and cannot switch destinations', () => {
  const original = chat('alpha')
  const newer = chat('beta', { lastActivityAt: 100 })
  const recipients = (rows: Session[]) => fileRecipients(rows, 'C:/repo', 'C:/repo/src/file.ts')
  assert.equal(fileRecipient('', recipients([newer])), null)
  assert.equal(fileRecipient('', recipients([newer, original])), null)
  assert.equal(fileRecipient('alpha', recipients([newer, original])), original)
  assert.equal(fileRecipient('alpha', recipients([newer, { ...original, archived: true }])), null)
  assert.equal(fileRecipient('alpha', recipients([{ ...original, cwd: 'C:/other' }])), null)
  assert.equal(fileRecipient(NEW_CHAT, []), NEW_CHAT)
})

test('work panel separates active tool, previous answer, and confirmed worker reports', () => {
  const list = [
    { sessionId: 'owner', turn: 1, kind: 'assistant', text: 'Старый итог' },
    { sessionId: 'owner', turn: 2, kind: 'tool', tool: { name: 'bash', status: 'running' } },
  ] as Message[]
  const workers = [chat('helper', { report: { status: 'done', at: 5 } }), chat('idle')]
  const active = workSnapshot(chat('owner', { status: 'running' }), list, workers)
  assert.match(active.step, /Выполняет 1 команду/)
  assert.equal(active.result, '')
  assert.equal(active.totals, 'Сдали отчёт 1')
  const reply = { sessionId: 'owner', turn: 2, kind: 'assistant', id: 'm', text: '**Готово**' } as Message
  const settled = workSnapshot(chat('owner'), [...list, reply], workers)
  assert.equal(settled.result, 'Готово')
  assert.equal(settled.messageId, 'm')
  assert.equal(settled.step, '')
})

test('обзор не выдаёт первый шаг за текущую работу и не повторяет счётчик плана', () => {
  const owner = chat('owner', { orchestrationPlan: {
    id: 'plan', revision: 1, nodes: [{ id: 'ask', state: 'running', goal: 'Запросить ответ' }],
  } })
  const snapshot = workSnapshot(owner, [], [])
  assert.equal(snapshot.step, '')
  assert.equal(snapshot.totals, '')
  assert.equal(workSnapshot(chat('agent', { planOpen: ['Проверить'] }), [], []).step, '')
})

test('coordinator waits and errors carry distinct labels', () => {
  const waiting = chat('worker', { waitingFor: 'answer', waitingForCoordinator: true })
  assert.equal(workSnapshot(waiting, [], []).step, 'Ждёт координатора')
  assert.equal(workSnapshot({ ...waiting, waitingForCoordinator: false, pendingPlanQuestions: ['consent'] }, [], []).step, 'Ждёт ответа')
  assert.equal(workSnapshot({ ...waiting, status: 'running', waitingFor: null }, [], []).step, 'работает')
  const failed = chat('worker', { status: 'failed', report: { status: 'failed', summary: 'Сбой проверки', at: 1 } })
  assert.equal(workSnapshot(failed, [], []).label, 'Ошибка')
  assert.equal(workSnapshot(failed, [], []).result, 'Сбой проверки')
})
