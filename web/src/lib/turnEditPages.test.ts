import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readTurnEditPages } from './turnEditPages.ts'

test('continues the same snapshot and discards its prefix on expiry', async () => {
  const requests: [number, string | undefined][] = []
  const rows = await readTurnEditPages(async (offset, snapshot) => {
    requests.push([offset, snapshot])
    if (snapshot === 'first') throw { status: 409 }
    if (offset) return { items: ['b'], next: null, snapshot }
    if (requests.length === 1) return { items: ['stale'], next: 1, snapshot: 'first' }
    return { items: ['a'], next: 1, snapshot: 'fresh' }
  }, new AbortController().signal)
  assert.deepEqual(rows, ['a', 'b'])
  assert.deepEqual(requests, [[0, undefined], [1, 'first'], [0, undefined], [1, 'fresh']])
})

test('finishes every page of a long turn and discards a late page after cancellation', async () => {
  const edits = Array.from({ length: 205 }, (_, i) => i)
  const offsets: number[] = []
  const page = async (offset: number) => {
    offsets.push(offset)
    return { items: edits.slice(offset, offset + 100), next: offset + 100 < edits.length ? offset + 100 : null }
  }
  const controller = new AbortController()
  assert.deepEqual(await readTurnEditPages(page, controller.signal), edits)
  assert.deepEqual(offsets, [0, 100, 200])
  offsets.length = 0
  await assert.rejects(readTurnEditPages(offset => {
    if (offset) controller.abort()
    return page(offset)
  }, controller.signal), { name: 'AbortError' })
  assert.deepEqual(offsets, [0, 100])
})

test('retries only the failed page without duplicating earlier edits', async () => {
  const offsets: number[] = []
  const rows = await readTurnEditPages(async offset => {
    offsets.push(offset)
    if (offsets.length === 2) throw { status: 503 }
    return { items: [offset], next: offset ? null : 1 }
  }, new AbortController().signal)
  assert.deepEqual(rows, [0, 1])
  assert.deepEqual(offsets, [0, 1, 1])
})

test('does not retry unsupported requests, cancelled tabs or invalid pages', async () => {
  for (const status of [403, 404, 501]) {
    let calls = 0
    await assert.rejects(readTurnEditPages(async () => { calls++; throw { status } }, new AbortController().signal))
    assert.equal(calls, 1)
  }
  const controller = new AbortController()
  await assert.rejects(readTurnEditPages(async () => {
    controller.abort()
    return { items: [], next: null }
  }, controller.signal), { name: 'AbortError' })
  await assert.rejects(readTurnEditPages(async () => ({ items: [], next: 0 }), new AbortController().signal))
})

test('limits retries to one for the entire history request', async () => {
  let calls = 0
  await assert.rejects(readTurnEditPages(async () => { calls++; throw { status: 0 } }, new AbortController().signal))
  assert.equal(calls, 2)
})
