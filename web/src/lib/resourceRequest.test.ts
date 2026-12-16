import assert from 'node:assert/strict'
import test from 'node:test'
import { createRuntimeControl } from '../../../server/runtime-control.js'
import { readResourceSample } from './resourceRequest.ts'
import { readMemorySignal } from './statusHealth.ts'
import type { RuntimeResources } from '../types'

const route = '/api/runtime/resources'
const req = { socket: { remoteAddress: '127.0.0.1' }, headers: {} }
const rows = Array.from({ length: 7 }, (_, index) => ({
  pid: 100 + index, parent: 100, startedAt: index, bytes: 1024, cpuMs: 0,
}))

function runtimeWithScan(scan: Promise<typeof rows>) {
  let calls = 0
  let active = 5
  let read!: () => Promise<RuntimeResources>
  const processes = rows.slice(1).map(({ pid }) => ({ pid, sid: String(pid), handle: {} }))
  const sessions = {
    hooks: {} as { budgetPressure?: (demand: boolean) => boolean | 'memory_sample' },
    executionQueued: (sid: string) => sid === 'queued',
    resourceState: () => ({ processes, workers: { used: active, limit: 8 } }),
    wakeExecution() { active = 6 },
  }
  const runtime = createRuntimeControl({
    store: { db: {} }, config: { orchestration: { memoryBudgetMiB: 512 } }, sessions,
    resourceOptions: { runtimePid: 100, cpuCount: () => 4, table: () => { calls++; return scan } },
  })
  runtime.register((method: string, path: string, handler: (input: { req: typeof req }) => Promise<RuntimeResources>) => {
    if (method === 'GET' && path === route) read = () => runtime.run(route, 'GET', req, undefined, () => handler({ req }))
  })
  return { runtime, read, sessions, calls: () => calls }
}

test('a shared 7 s collection survives the UI deadline and returns live capacity', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const scan = Promise.withResolvers<typeof rows>()
  const { runtime, read, sessions, calls } = runtimeWithScan(scan.promise)
  assert.equal(sessions.hooks.budgetPressure?.(true), 'memory_sample')
  const first = new AbortController()
  const a = readResourceSample(first, read)
  const b = readResourceSample(new AbortController(), read)

  const unrelated = runtime.run('/api/sessions/other/messages', 'POST', req, {}, () => ({ id: 'other' }))
  assert.deepEqual(await unrelated, { id: 'other' })
  assert.equal(sessions.resourceState().workers.used, 5)
  t.mock.timers.tick(7000)
  scan.resolve(rows)

  const samples = await Promise.all([a, b])
  assert.equal(calls(), 1)
  for (const sample of samples) {
    assert.deepEqual(sample.workers, { used: 6, limit: 8 })
    assert.equal(sample.memoryUsedBytes, 7168)
    assert.equal(readMemorySignal(sample, 7000)?.tone, 'ready')
  }
  t.mock.timers.tick(20_000)
  assert.equal(first.signal.aborted, false, 'a successful request releases its deadline')
})

test('a queued send has bounded acknowledgement waits while the scan is still pending', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const scan = Promise.withResolvers<typeof rows>()
  const { runtime, sessions } = runtimeWithScan(scan.promise)
  let submitted = false
  let acknowledged = false
  assert.equal(sessions.hooks.budgetPressure?.(true), 'memory_sample')
  const sending = runtime.run('/api/sessions/queued/messages', 'POST', req, {}, () => {
    submitted = true
    return { queued: true }
  }).then(() => { acknowledged = true })
  const tick = async () => {
    t.mock.timers.tick(1000)
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.equal(submitted, false)
  await tick()
  assert.equal(submitted, true)
  assert.equal(acknowledged, false)
  await tick()
  assert.equal(acknowledged, true)
  assert.equal(sessions.resourceState().workers.used, 5)
  scan.resolve(rows)
  await sending
})

test('the server collector timeout returns unknown memory before the UI deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { read, calls } = runtimeWithScan(new Promise(() => {}))
  const result = readResourceSample(new AbortController(), read)
  t.mock.timers.tick(10_000)
  const sample = await result
  assert.equal(calls(), 1)
  assert.equal(sample.memoryUsedBytes, null)
  assert.equal(sample.memoryBudgetExceeded, false)
  assert.equal(readMemorySignal(sample, 10_000), null)
})

test('responses arriving after either cancellation or the UI deadline are discarded', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const cancel of [true, false]) {
    const request = new AbortController()
    const response = Promise.withResolvers<number>()
    const result = readResourceSample(request, () => response.promise)
    if (cancel) request.abort()
    else t.mock.timers.tick(12_000)
    assert.equal(request.signal.aborted, true)
    response.resolve(1)
    await assert.rejects(result, { name: 'AbortError' })
  }
})
