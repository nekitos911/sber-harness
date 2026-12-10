import test from 'node:test'
import assert from 'node:assert/strict'
import { createSettingsQueue, fields, withField, type Edit } from './settingsQueue.ts'

const committed = () => new Promise<void>((resolve) => setImmediate(resolve))

test('settings edits contain only the changed value within a section', () => {
  const before = { integrations: { pr: { enabled: true, server: 'a', me: null } } }
  const after = { integrations: { pr: { ...before.integrations.pr, me: 'demo' } } }
  const patch = fields(before, after)
  assert.deepEqual(patch.reduce(withField, {}), { integrations: { pr: { me: 'demo' } } })
})

test('a late response leaves the latest edit queued and flush sends it once', async () => {
  let finish: (() => void) | undefined
  const sent: Edit[] = []
  const queue = createSettingsQueue(async (edit) => {
    sent.push(edit)
    if (edit.value === 'first') await new Promise<void>((resolve) => { finish = resolve })
  }, () => {})
  queue.start()
  queue.edit([{ path: ['one'], value: 'first' }], 'one', false)
  queue.edit([{ path: ['one'], value: 'last' }], 'one', true)
  queue.edit([{ path: ['two'], value: true }], 'two', false)
  assert.equal(sent.length, 1)
  assert.deepEqual(queue.entries().map((entry) => entry.value), ['last', true])
  finish?.()
  await committed()
  assert.deepEqual(sent.map((entry) => entry.value), ['first', true])
  queue.flush()
  queue.flush()
  await committed()
  assert.deepEqual(sent.map((entry) => entry.value), ['first', true, 'last'])
  assert.deepEqual(queue.entries(), [])
})

test('a failed field can retry while other settings keep saving', async () => {
  let rejected = false
  const sent: string[] = []
  const queue = createSettingsQueue(async ({ path }) => {
    sent.push(path[0])
    if (path[0] === 'one' && !rejected) { rejected = true; throw new Error('test failure') }
  }, () => {})
  queue.start()
  queue.edit([{ path: ['one'], value: false }, { path: ['two'], value: true }], 'settings', false)
  await committed()
  assert.deepEqual(sent, ['one', 'two'])
  const [uncommitted] = queue.entries()
  assert.equal(uncommitted.error, 'test failure')
  queue.retry(uncommitted)
  queue.retry(uncommitted)
  await committed()
  assert.deepEqual(sent, ['one', 'two', 'one'])
  assert.deepEqual(queue.entries(), [])
})
