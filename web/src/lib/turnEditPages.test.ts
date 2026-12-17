import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readTurnEditPages } from './turnEditPages.ts'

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
