import { test } from 'node:test'
import assert from 'node:assert/strict'
import { integrationHealth, healthMaxAge, overallHealth, memorySignalMaxAge, readMemorySignal, resourceHealth } from './statusHealth.ts'
import type { ExecutionBudget } from '../types'

const budget: ExecutionBudget = {
  usedSlots: 0, activeWorkers: 0, activeOperations: 0, activeBuilds: 0, executionQueued: 0,
  waitingForBuild: 0, waitingForMemory: 0, waitReasons: {},
}
const limits = { maxActiveWorkers: 20, maxConcurrentChecks: 5 }
const at = 100_000
const goodMemory = readMemorySignal({ memoryBudgetBytes: 100, memoryUsedBytes: 84 }, at)
const withMemory = (current: ExecutionBudget) => resourceHealth(true, current, limits, undefined, goodMemory, at)


test('resource summary reflects live budget with the detail panel closed', () => {
  assert.equal(resourceHealth(false, budget, limits).tone, 'warning')
  assert.equal(resourceHealth(true, budget).tone, 'warning')
  assert.equal(withMemory({ ...budget, usedSlots: 16 }).tone, 'ready')
  assert.equal(withMemory({ ...budget, usedSlots: 17 }).tone, 'warning')
  assert.equal(withMemory({ ...budget, usedSlots: 20 }).tone, 'warning')
  assert.equal(withMemory({ ...budget, usedSlots: 21 }).tone, 'error')
  for (const reason of ['slot', 'provider', 'paused', 'memory', 'build'] as const) {
    assert.equal(resourceHealth(true, { ...budget, waitReasons: { chat: reason } }, limits).tone, 'error')
    assert.equal(withMemory(budget).tone, 'ready')
  }
})

test('a valid memory observation outlives the detail panel and expires to unknown', () => {
  const closeAt = at + 100
  const near = readMemorySignal({ memoryBudgetBytes: 100, memoryUsedBytes: 85 }, at)
  const full = readMemorySignal({ memoryBudgetBytes: 100, memoryUsedBytes: 100 }, at)
  assert.equal(near?.tone, 'warning')
  assert.equal(resourceHealth(true, budget, limits, undefined, near, closeAt).tone, 'warning')
  assert.equal(resourceHealth(true, budget, limits, undefined, full, closeAt).tone, 'error')
  assert.equal(resourceHealth(false, budget, limits, undefined, full, closeAt).tone, 'warning')
  assert.equal(resourceHealth(true, budget, limits, undefined, full, at + memorySignalMaxAge).tone, 'warning')
  assert.equal(resourceHealth(true, budget, limits).tone, 'warning')
  assert.equal(resourceHealth(true, { ...budget, waitingForMemory: 1 }, limits).tone, 'error')
  assert.equal(withMemory(budget).tone, 'ready')
})

test('sampling alone gives a neutral resource status, and confirmed pressure takes precedence', () => {
  const waiting: ExecutionBudget = { ...budget, executionQueued: 1, waitReasons: { chat: 'memory_sample' } }
  assert.deepEqual(resourceHealth(true, waiting, limits), { tone: 'ready', text: 'Проверяем доступную память' })
  assert.equal(withMemory({ ...waiting, waitingForMemory: 1, waitReasons: { ...waiting.waitReasons, other: 'memory' } }).tone, 'error')
})

test('incomplete or unavailable data cannot replace a confirmed memory observation', () => {
  assert.equal(readMemorySignal({ memoryUsedBytes: 0, memoryBudgetBytes: 0 }, at), null)
  assert.equal(readMemorySignal({ memoryUsedBytes: null, memoryBudgetBytes: 100 }, at), null)
  assert.equal(readMemorySignal({ memoryUsedBytes: 99, memoryBudgetBytes: 100, accessError: {} }, at), null)
})

test('only fresh role verification is green and partial transport cannot hide a failure', () => {
  const now = healthMaxAge + 100
  const base = { enabled: true, found: true, checking: false, now, observations: [] }
  const old = { kind: 'verified', at: 1 } as const
  const transport = { kind: 'transport', at: now - 1 } as const
  const failure = { kind: 'failure', at: now - 2, text: 'Missing tool' } as const
  const verified = { kind: 'verified', at: now } as const
  assert.equal(integrationHealth({ ...base, enabled: false }).tone, 'off')
  assert.equal(integrationHealth({ ...base, found: false }).tone, 'error')
  assert.equal(integrationHealth(base).tone, 'warning')
  assert.equal(integrationHealth({ ...base, observations: [old] }).tone, 'warning')
  assert.equal(integrationHealth({ ...base, observations: [old, transport] }).tone, 'warning')
  assert.deepEqual(integrationHealth({ ...base, observations: [failure, transport] }),
    { tone: 'error', text: 'Missing tool' })
  assert.equal(integrationHealth({ ...base, checking: true, observations: [verified] }).tone, 'warning')
  assert.equal(integrationHealth({ ...base, observations: [failure, transport, verified] }).tone, 'ready')
  assert.equal(integrationHealth({ ...base, observations: [verified, { ...failure, at: now }] }).tone, 'error')
  assert.equal(integrationHealth({ ...base, observations: [transport, { ...failure, at: 1 }] }).tone, 'warning')
})

test('the panel can omit an exhausted memory budget already displayed in its detail card', () => {
  const memory = readMemorySignal({ memoryBudgetBytes: 100, memoryUsedBytes: 100 }, at)
  assert.equal(resourceHealth(true, budget, limits, undefined, memory, at).tone, 'error')
  assert.equal(resourceHealth(true, budget, limits, undefined, memory, at, true).tone, 'ready')
  assert.equal(resourceHealth(true, { ...budget, usedSlots: 21 }, limits, undefined, memory, at, true).tone, 'error')
})

test('a summary prioritizes failures over unknown, verified and off', () => {
  const off = { tone: 'off', text: 'off' } as const
  const ready = { tone: 'ready', text: 'ready' } as const
  const warning = { tone: 'warning', text: 'warning' } as const
  const error = { tone: 'error', text: 'error' } as const
  assert.deepEqual(overallHealth([], off), off)
  assert.deepEqual(overallHealth([off, ready], off), ready)
  assert.deepEqual(overallHealth([off, ready, warning], off), warning)
  assert.deepEqual(overallHealth([off, ready, warning, error], off), error)
})
