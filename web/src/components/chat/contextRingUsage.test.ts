import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Message, Session } from '../../types.ts'
import { lastCompression } from './contextRingUsage.ts'

const session = { id: 's', status: 'idle', turnCount: 2 } as Session
const question = { id: 'q', sessionId: 's', turn: 2, kind: 'user', text: '/compress', deliveryState: 'completed', from: 'user' } as Message
const answer = { id: 'a', sessionId: 's', turn: 2, kind: 'assistant', text: 'Compressing context...Context compressed (~64224 -> ~207).' } as Message
const messages = [question, answer]

test('the ring can read a complete compression turn with or without a live command status', () => {
  const reading = lastCompression(session, messages, false)
  assert.equal(reading?.after, 207)
  assert.equal(reading?.before, 64224)
  assert.deepEqual(lastCompression({ ...session, compression: { state: 'completed', turn: 2 } }, messages, false), reading)
  assert.deepEqual(lastCompression({ ...session, turnCount: 0 }, messages, false), reading)
  assert.equal(lastCompression({ ...session, turnCount: 0 }, [{ ...question, deliveryState: undefined }, answer], false), null)
  const model = { ...answer, kind: 'system' as const, text: 'Модель: demo' }
  assert.equal(lastCompression(session, [question, model, answer], false)?.model, 'demo')
  assert.equal(lastCompression(session, [{ ...question, text: '/shrink' }, answer], false, '/shrink')?.after, 207)
})

test('a verified retry can supply the estimate only for its own compression turn', () => {
  const receipt = { ...answer, kind: 'system' as const, text: 'Сжатие подтверждено.',
    compressionReceipt: { before: 64224, after: 207, attempts: 2 } }
  assert.equal(lastCompression(session, [question, receipt], false)?.after, 207)
  assert.equal(lastCompression(session, [question, { ...receipt, kind: 'assistant' }], false), null)
  assert.equal(lastCompression(session, [{ ...question, text: 'обычная работа' }, receipt], false), null)
})

test('a later turn, incomplete history, failed delivery or another chat cannot supply the ring estimate', () => {
  assert.equal(lastCompression(session, messages, true), null)
  for (const state of ['running', 'stopped', 'failed'] as const) {
    assert.equal(lastCompression({ ...session, compression: { state, turn: 2 } }, messages, false), null)
  }
  for (const patch of [{ status: 'running' as const }, { id: 'other' }, { turnCount: 3 }, { turnClosing: true }]) {
    assert.equal(lastCompression({ ...session, ...patch }, messages, false), null)
  }
  for (const deliveryState of ['cancelled', 'queued', 'unknown_delivery'] as const) {
    assert.equal(lastCompression(session, [{ ...question, deliveryState }, answer], false), null)
  }
  assert.equal(lastCompression(session, [question, { ...answer, text: '> ' + answer.text }], false), null)
  assert.equal(lastCompression(session, [question, { ...answer, sessionId: 'other' }], false), null)
  assert.equal(lastCompression(session, [{ ...question, text: '/context detail' }, { ...answer, text: 'Command executed successfully.' }], false), null)
})
