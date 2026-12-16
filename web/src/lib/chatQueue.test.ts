import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Message, Session } from '../types.ts'
import { queueLocation, alreadyRecorded, answerDeliveryLabel } from './chatQueue.ts'

const first = { id: 'one', clientMessageId: 'draft', text: 'Привет', from: 'user', at: 1 }
const second = { ...first, id: 'two', clientMessageId: 'other' }
const session = { id: 'chat', status: 'idle', turnCount: 0, queue: [first, second] } as Session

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
