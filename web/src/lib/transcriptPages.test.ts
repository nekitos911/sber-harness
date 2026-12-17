import test from 'node:test'
import assert from 'node:assert/strict'
import { legacyPage, mergePages, pageCapacity, prefetchEdge, MAX_FOLDED_WINDOW, PAGE_SIZE, WINDOW_SIZE, withLiveTail, type MessagePage } from './transcriptPages.ts'
import type { Message } from '../types.ts'

const list = Array.from({ length: 950 }, (_, i) => ({ id: 'm' + i } as Message))

test('a folded gap at the bottom fills forward even when the ordinary 300-message window is full', () => {
  const page = { before: 'older', after: 'newer', items: list.slice(0, WINDOW_SIZE) }
  assert.equal(prefetchEdge(page, 'before', 720, 720, 0), 'after')
  assert.equal(prefetchEdge(page, 'after', 1860, 720, 1100), 'after')
  assert.equal(prefetchEdge(page, 'before', 1860, 720, 0), null)
  assert.equal(prefetchEdge({ ...page, after: null }, 'before', 720, 720, 0), null)
  assert.equal(prefetchEdge({ ...page, items: list.slice(0, 100) }, 'before', 720, 720, 0), 'before')
  assert.equal(prefetchEdge({ ...page, items: Array(MAX_FOLDED_WINDOW) }, 'after', 720, 720, 0), null)
})

test('a folded page retains both screenfuls rather than discarding the visible block on a single wheel step', () => {
  const tail = list.slice(600, 900)
  const view = { items: tail, offset: 600, before: 'm600', after: 'm899' }
  const next = legacyPage(list, { after: 'm899' })!
  const budget = pageCapacity(tail.length, next.items.length, 1480, 1410, 200)
  const merged = mergePages(view, next, 'after', budget)
  assert.equal(merged.items[0].id, 'm600')
  assert.equal(merged.items.at(-1)?.id, 'm949')
  assert.equal(pageCapacity(500, 100, 11000, 800, 140), WINDOW_SIZE)
  assert.equal(pageCapacity(500, 100, 11000, 800, 380), 480)
  assert.equal(pageCapacity(MAX_FOLDED_WINDOW, 100, 800, 800, 0), MAX_FOLDED_WINDOW)
  const first = withLiveTail(merged, list.slice(900), [], true)
  assert.equal(first.items.length, 350)
})

test('a folded history page keeps its next cursor even when both edges are visible', () => {
  const tail = list.slice(-WINDOW_SIZE)
  let page: MessagePage = { items: tail, before: tail[0].id, after: null, offset: list.length - tail.length }
  for (const [direction, end] of [['before', 849], ['before', 749], ['after', 849], ['after', 949]] as const) {
    const incoming = legacyPage(list, { [direction]: page[direction]! })!
    page = withLiveTail(mergePages(page, incoming, direction), tail, [], true)
    assert.equal(page.items.length, WINDOW_SIZE)
    assert.equal(page.items.at(-1)?.id, 'm' + end)
    assert.equal(page.after, end === 949 ? null : 'm' + end)
  }
})

test('new calls follow the visible end of a paged transcript without a fake next page', () => {
  const recent = legacyPage(list.slice(0, 900))!
  const previous = mergePages(recent, legacyPage(list, { before: recent.before! })!, 'before')
  const edited = { ...list[899], text: 'ready' }
  const page = withLiveTail(previous, [...list.slice(850, 899), edited, ...list.slice(900)], [])
  assert.equal(page.after, null)
  assert.equal(page.items.length, 250)
  assert.equal(page.items[199].text, 'ready')
  assert.equal(page.items.at(-1)?.id, 'm949')
  assert.equal(page.before, 'm700')
  const far = legacyPage(list, { around: 'm200' })!
  const detached = withLiveTail(far, list.slice(-PAGE_SIZE), [edited])
  assert.deepEqual(detached, far)
  assert.equal(withLiveTail(recent, list.slice(930), []).after, 'm899')
})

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
