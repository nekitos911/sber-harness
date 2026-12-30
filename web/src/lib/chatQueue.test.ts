import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Message, Session } from '../types.ts'
import { queueLocation, alreadyRecorded, answerDeliveryLabel, pendingQueueSend, canSendQueueRow, withoutHeldCopies } from './chatQueue.ts'

const first = { id: 'one', clientMessageId: 'draft', text: 'Привет', from: 'user', at: 1 }
const second = { ...first, id: 'two', clientMessageId: 'other' }
const session = { id: 'chat', status: 'idle', turnCount: 0, queue: [first, second] } as Session

test('запрос после ответа остаётся в очереди до принятия сервером, а ошибки и живая доставка не скрыты', () => {
  const active = { ...session, status: 'running' as const, turnCount: 1 }
  const waiting = { id: 'm', sessionId: 'chat', deliveryMode: 'queue' as const, checking: true, error: null, text: 'Позже' }
  const steer = { ...waiting, deliveryMode: 'steer' as const }
  assert.equal(pendingQueueSend(active, waiting), true)
  assert.equal(pendingQueueSend(active, { ...waiting, localOnly: true }), true)
  assert.equal(pendingQueueSend(active, { ...waiting, error: 'Нет подтверждения' }), false)
  assert.equal(pendingQueueSend(active, steer), false)
  assert.equal(pendingQueueSend({ ...active, nextModelPending: true }, steer), true)
  assert.equal(pendingQueueSend(active, { ...waiting, targetId: 'other' }), false)
  assert.equal(pendingQueueSend(session, waiting), false)
})

test('Сейчас доступно только отдельному сообщению, которое можно передать текущему исполнителю', () => {
  const active = { ...session, status: 'running' as const, turnCount: 2 }
  assert.ok(canSendQueueRow(active, first))
  for (const patch of [{ modelBlocked: true }, { nextModelPending: true }, { turnClosing: true }, { stopping: true }]) {
    assert.equal(canSendQueueRow({ ...active, ...patch }, first), false)
  }
  for (const patch of [{ text: '/compact' }, { verificationRetry: 'id' }, { taskQuestion: 'q' },
    { answerTo: 'm' }, { from: 'agent' }, { inBandTurn: 2 }, { recorded: true }]) {
    assert.equal(canSendQueueRow(active, { ...first, ...patch }), false)
  }
})

test('при отказе модели только ожидающая копия с точным ID уходит из ленты', () => {
  const rows = [{ kind: 'user', queueId: 'one', deliveryState: 'queued' },
    { kind: 'user', queueId: 'two', deliveryState: 'queued' }] as Message[]
  const held = { ...first, recorded: true, modelErrorId: 'error' }
  assert.deepEqual(withoutHeldCopies(rows, [held]), [rows[1]])
  assert.equal(withoutHeldCopies(rows, []), rows)
  assert.deepEqual(withoutHeldCopies(rows, [first]), rows)
})

test('первый запрос остаётся в чате при допуске, второй сохраняет очередь', () => {
  for (const waiting of [false, true]) {
    const current = { ...session, executionQueued: waiting }
    assert.equal(queueLocation(current, first), 'chat')
    assert.equal(queueLocation(current, second), 'queue')
  }
  assert.equal(queueLocation({ ...session, turnCount: 1 }, first), 'queue')
  assert.equal(queueLocation(session, first, true), 'queue')
  assert.equal(queueLocation({ ...session, status: 'stopped' }, first), 'queue')
  assert.equal(queueLocation({ ...session, status: 'error' }, first), 'queue')
  assert.equal(queueLocation({ ...session, waitingFor: 'permission' }, first), 'queue')
})

test('события истории и очереди не дублируют первую реплику даже без clientMessageId', () => {
  const entry = { ...first, clientMessageId: undefined }
  assert.ok(alreadyRecorded(first, [{ clientMessageId: first.clientMessageId }] as Message[]))
  assert.ok(alreadyRecorded(entry, [{ queueId: entry.id }] as Message[]))
  assert.equal(alreadyRecorded(entry, [{ text: entry.text }] as Message[]), false)
})

test('обычная отправка в завершённом чате остаётся в ленте от принятия до записи в историю', () => {
  const sent = { ...first, deliveryMode: 'steer' as const }
  const idle = { ...session, turnCount: 6, queue: [sent, second] }
  assert.equal(queueLocation(idle, sent), 'chat')
  assert.equal(queueLocation({ ...idle, turnClosing: true }, sent), 'chat')
  assert.equal(queueLocation({ ...idle, executionQueued: true }, sent), 'chat')
  assert.equal(queueLocation(idle, { ...second, deliveryMode: 'steer' }), 'queue')
  assert.equal(queueLocation(idle, first), 'queue')
  assert.equal(queueLocation(idle, sent, true), 'queue')
  assert.equal(queueLocation({ ...idle, waitingFor: 'permission' }, sent), 'queue')
  assert.equal(queueLocation({ ...idle, startBlocked: 'reconciliation' }, sent), 'queue')
  assert.ok(alreadyRecorded(sent, [{ clientMessageId: sent.clientMessageId }] as Message[]))
})

test('адресный ответ виден в карточке, живое уточнение в переписке, отложенное сообщение в очереди', () => {
  const current = { ...session, status: 'running' as const, turnCount: 7 }
  const steer = { ...first, inBandTurn: 7 }
  const addressed = { ...steer, answerTo: 'm1' }
  assert.equal(queueLocation(current, addressed), 'question')
  assert.equal(queueLocation(current, steer), 'chat')
  assert.equal(queueLocation(current, first), 'queue')
  assert.equal(queueLocation({ ...current, status: 'stopped' }, addressed), 'queue')
  assert.match(answerDeliveryLabel('queued')!, /ждёт передачи/i)
  assert.match(answerDeliveryLabel('dispatching')!, /передаётся/i)
  assert.match(answerDeliveryLabel('unknown_delivery')!, /не подтверждена/i)
  assert.equal(answerDeliveryLabel('completed'), undefined)
})
