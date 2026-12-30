import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Message, Session } from '../../types.ts'
import { contextReading, lastCompression, ringModel, usagePercent } from './contextRingUsage.ts'

const session = { id: 's', status: 'idle', turnCount: 2 } as Session
const question = { id: 'q', sessionId: 's', turn: 2, kind: 'user', text: '/compress', deliveryState: 'completed', from: 'user' } as Message
const answer = { id: 'a', sessionId: 's', turn: 2, kind: 'assistant', text: 'Compressing context...Context compressed (~64224 -> ~207).' } as Message
const messages = [question, answer]

const windowA = { model: 'alpha-262k', limit: 262144, source: 'catalogue', precision: 'exact' } as const
const windowB = { ...windowA, model: 'beta', limit: 131072 }
const catalog = [windowA, windowB].map(w => ({ id: w.model, contextWindow: w }))
const gauge = { used: 65536, limit: 200000, basis: 'auto', percent: 32.8, remaining: 134464, level: 'safe', estimated: false } as const
const measured = { ...session, model: 'alpha-262k', cliModel: 'Alpha', cliModelTurn: 2, context: { model: 'Alpha', tokens: gauge.used },
  contextMatchesWindow: true, contextWindow: windowA, contextGauge: gauge }

test('a CLI nominal gives an estimated share until an active threshold is known', () => {
  const nominal = { ...windowA, source: 'acp' as const }
  const reading = contextReading(nominal, null, 65536)
  assert.equal(reading.percent, 25)
  assert.equal(reading.estimated, true)
  assert.equal(reading.level, 'nominal')
  assert.equal(contextReading(nominal, gauge, 65536).estimated, false)
  assert.equal(contextReading(nominal, gauge, 65536).limit, 200000)
})

test('model change, save rollback and reopen bind both usage and window to the selection', () => {
  const saved = { ...measured, model: 'beta' }
  for (const selection of [ringModel(measured, catalog, 'beta', null, { saving: true }), ringModel(saved, catalog, 'beta', null)]) {
    assert.equal(selection.model?.id, 'beta')
    assert.equal(selection.window, windowB)
    assert.equal(selection.matches, false)
    assert.equal(selection.ctx, null)
    assert.equal(selection.gauge, null)
  }
  const original = ringModel(measured, catalog, measured.model, null)
  assert.equal(original.ctx?.tokens, gauge.used)
  assert.equal(original.gauge, gauge)
  assert.equal(original.window, windowA)
  assert.equal(ringModel({ ...saved, model: null }, catalog, null, 'beta').matches, false)
  const running = { ...saved, status: 'running' as const }
  assert.equal(ringModel(running, catalog, 'beta', null).gauge, gauge, 'confirmed CLI fallback in this turn')
  assert.equal(ringModel({ ...running, modelSelection: { requested: 'Alpha' } }, catalog, 'beta', null).gauge, null)
})

test('reject old profile or mismatched model counters, but accept a native report without step usage', () => {
  assert.equal(ringModel({ ...measured, contextMatchesWindow: false }, catalog, measured.model, null).gauge, null)
  assert.equal(ringModel({ ...measured, context: { tokens: 2000, model: 'beta' } }, catalog, measured.model, null).ctx, null)
  const fresh = { ...measured, context: null, contextMatchesWindow: false }
  assert.equal(ringModel(fresh, catalog, measured.model, null).gauge, gauge)
})

test('reopening after the CLI helper expires keeps the real step and discards the estimated policy', () => {
  const chat = { ...measured, contextWindow: { ...windowA, policyScope: 'estimate' as const, policyAt: 100 } }
  const fresh = ringModel(chat, catalog, chat.model, null, { now: 300099 })
  assert.equal(contextReading(fresh.window, fresh.gauge, gauge.used).estimated, true)
  const expired = ringModel(chat, catalog, chat.model, null, { now: 300100 })
  assert.equal(expired.gauge, null)
  assert.equal(expired.ctx?.tokens, gauge.used)
  assert.equal(contextReading(expired.window, expired.gauge, gauge.used).percent, 25)
  assert.equal(ringModel(chat, catalog, chat.model, null, { now: 99 }).gauge, null)
})

test('use the same denominator for the fill and balance, including zero and overflow', () => {
  const full = contextReading(windowA, null, 65536)
  assert.equal(full.percent, 25)
  assert.equal(full.remaining, 196608)
  assert.equal(contextReading(windowA, null, 0).remaining, 262144)
  assert.equal(contextReading(windowA, null, null).percent, null)
  assert.equal(contextReading(windowA, null, null).remaining, null)
  const auto = contextReading(windowA, gauge, gauge.used)
  assert.equal(auto.percent, 32.768)
  assert.equal(auto.remaining, 134464)
  assert.equal(contextReading(windowA, gauge, 210000).remaining, -10000)
  assert.equal(contextReading(windowA, { ...gauge, basis: 'effective' }, gauge.used).basis, 'effective')
  assert.equal(contextReading({ ...windowA, precision: 'approximate' }, null, 1).estimated, true)
  assert.equal(contextReading(windowA, null, 200, true).estimated, true)
})

test('a stale window, absent usage, invalid counts and startup estimates cannot fill the chat ring', () => {
  for (const read of [contextReading({ ...windowA, stale: true }, gauge, 65536), contextReading(null, null, 20),
    contextReading(windowA, gauge, null), contextReading(windowA, gauge, -1), contextReading(windowA, gauge, NaN),
    contextReading(windowA, { ...gauge, estimated: true }, gauge.used)]) {
    assert.equal(read.percent, null)
    assert.equal(read.remaining, null)
    assert.equal(read.level, 'unknown')
  }
  assert.equal(contextReading({ ...windowA, policyStale: true }, gauge, gauge.used).percent, 25)
  assert.equal(usagePercent(100 / 262144), '<0,01%')
  assert.equal(usagePercent(99.9999), '>99,9%')
  assert.equal(usagePercent(100), '100%')
  assert.equal(usagePercent(100.0001), '>100%')
})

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
