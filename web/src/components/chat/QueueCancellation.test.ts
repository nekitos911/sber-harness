import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Session } from '../../types.ts'
import { withoutCancelledItem } from './QueueCancellation.ts'

const item = { id: 'q1', clientMessageId: 'original', text: 'Уточнение', at: 1, from: 'user' }
const next = { ...item, id: 'q2', clientMessageId: 'later' }
const worker = { id: 'worker', queue: [item, next], queued: 2, turnCount: 2 } as Session
const neighbor = { ...worker, id: 'other' }

test('при потере ответа DELETE подтверждённая отмена исключает повторный возврат строки в черновик до восстановления WS', () => {
  const result = withoutCancelledItem([worker, neighbor], worker.id, item.id, item.clientMessageId)
  assert.deepEqual(result[0], { ...worker, queue: [next], queued: 1 })
  assert.equal(result[1], neighbor)
  assert.equal(withoutCancelledItem(result, worker.id, item.id, item.clientMessageId), result)
  assert.equal(worker.queue?.length, 2)
})

test('запоздавшая отмена не затрагивает другой ID, другого получателя и новую очередь', () => {
  const sessions = [worker, neighbor]
  assert.equal(withoutCancelledItem(sessions, worker.id, item.id, next.clientMessageId), sessions)
  assert.equal(withoutCancelledItem(sessions, worker.id, next.id, item.clientMessageId), sessions)
  assert.equal(withoutCancelledItem(sessions, 'gone', item.id, item.clientMessageId), sessions)
})

test('после подтверждённого DELETE старая строка без clientMessageId уходит по ID очереди', () => {
  const legacy = { ...worker, queue: [{ ...item, clientMessageId: undefined }], queued: 1 }
  const sessions = [legacy]
  assert.equal(withoutCancelledItem(sessions, worker.id, item.id, item.clientMessageId), sessions)
  assert.deepEqual(withoutCancelledItem(sessions, worker.id, item.id), [{ ...legacy, queue: [], queued: 0 }])
})
