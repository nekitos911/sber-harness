import test from 'node:test'
import assert from 'node:assert/strict'
import { legacyPage, mergePages, PAGE_SIZE, WINDOW_SIZE } from './transcriptPages.ts'
import type { Message } from '../types.ts'

const list = Array.from({ length: 950 }, (_, i) => ({ id: 'm' + i } as Message))

test('the legacy payload supports the same anchored window and misses invalid IDs', () => {
  const around = legacyPage(list, { around: 'm200' })!
  assert.equal(around.items.length, PAGE_SIZE)
  assert.equal(around.offset, 150)
  assert.equal(legacyPage(list, { around: 'missing' }), null)
  assert.deepEqual(legacyPage(list, { before: around.before! })?.items, list.slice(50, 150))
})

test('browsing hundreds of messages keeps a fixed window and works in both directions', () => {
  let view = legacyPage(list)!
  for (let i = 0; i < 6; i++) view = mergePages(view, legacyPage(list, { before: view.before! })!, 'before')
  assert.equal(view.items.length, WINDOW_SIZE)
  assert.equal(view.before, 'm250')
  assert.equal(view.after, 'm549')
  view = mergePages(view, legacyPage(list, { after: view.after! })!, 'after')
  assert.equal(view.offset, 350)
  assert.equal(view.items[0].id, 'm350')
  assert.equal(view.after, 'm649')
})
