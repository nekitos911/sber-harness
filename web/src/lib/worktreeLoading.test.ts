import assert from 'node:assert/strict'
import test from 'node:test'
import type { Worktree } from '../types'
import { createWorktreeLoader } from './worktreeLoading.ts'

const checkout: Worktree = { path: '/synthetic/repo', branch: 'main', head: 'abcd', main: true }

function fixture() {
  const requests: { id: string; enrich: boolean; resolve: (rows: Worktree[]) => void; reject: () => void }[] = []
  const lists: Record<string, Worktree[]> = {}
  const updates: Record<string, Worktree[]>[] = []
  const loader = createWorktreeLoader(
    (id, enrich) => new Promise((resolve, reject) => requests.push({ id, enrich, resolve, reject })),
    id => lists[id],
    changes => { updates.push(changes); Object.assign(lists, changes) },
  )
  return { requests, lists, updates, loader }
}

test('fast and enriched reads share one sequence per project and publish independently', async () => {
  const { requests, lists, loader } = fixture()
  const slow = loader.load('slow', 'fast')
  const fast = loader.load('quick', 'fast')
  const sidebar = loader.load('quick', 'sidebar')
  assert.equal(loader.load('quick', 'enrich'), sidebar)
  assert.equal(loader.load('quick', 'fast'), fast)
  assert.deepEqual(requests.map(r => [r.id, r.enrich]), [['slow', false], ['quick', false]])

  requests[1].resolve([checkout])
  await fast
  assert.deepEqual(lists.quick, [checkout])
  assert.equal(lists.slow, undefined)
  assert.equal(requests[2].enrich, true)

  const refreshed = loader.load('quick', 'fast')
  assert.equal(loader.load('quick', 'fast'), refreshed)
  assert.equal(requests.length, 3)
  requests[2].resolve([{ ...checkout, dirty: 3 }])
  await sidebar
  assert.equal(requests[3].enrich, false)
  requests[3].resolve([{ ...checkout, head: 'new-head' }])
  await refreshed
  assert.equal(lists.quick[0].head, 'new-head')
  assert.equal(lists.quick[0].dirty, undefined)
  requests[0].resolve([])
  await slow
})

test('failed cold reads are retryable, and a successful empty list needs no enrichment', async () => {
  const { requests, lists, loader } = fixture()
  const first = loader.load('repo', 'sidebar')
  requests[0].reject()
  await first
  assert.equal(loader.failed('repo'), true)
  assert.equal(lists.repo, undefined)
  assert.equal(requests.length, 1)

  const retry = loader.load('repo', 'sidebar')
  assert.equal(loader.failed('repo'), false)
  requests[1].resolve([])
  await retry
  assert.deepEqual(lists.repo, [])
  assert.equal(requests.length, 2)
})

test('nearby completions publish together and unchanged data or failed refreshes keep the list', async () => {
  const { requests, lists, updates, loader } = fixture()
  const first = loader.load('one', 'fast')
  const second = loader.load('two', 'fast')
  requests[0].resolve([checkout])
  requests[1].resolve([])
  await Promise.all([first, second])
  assert.equal(updates.length, 1)
  assert.deepEqual(Object.keys(updates[0]), ['one', 'two'])

  const enriched = loader.load('one', 'enrich')
  await Promise.resolve()
  requests[2].resolve([{ ...checkout, dirty: 2 }])
  await enriched
  const previous = lists.one
  const same = loader.load('one', 'fast')
  requests[3].resolve([checkout])
  await same
  const failed = loader.load('one', 'fast')
  requests[4].reject()
  await failed
  assert.equal(lists.one, previous)
  assert.equal(updates.length, 2)
  assert.equal(loader.failed('one'), false)
})
