import { test } from 'node:test'
import assert from 'node:assert/strict'
import { branchSummary, fastForwardTarget, publishedCopies, type BranchCheck } from './branchFreshness.ts'

test('a push invalidates the source and other copies of its origin, including repeated pushes with unchanged file names', () => {
  const git = { source: { status: null }, clone: { status: { originId: 'repo' } }, other: { status: { originId: 'other' } } }
  const first = publishedCopies({}, git, 'source', 'repo')
  assert.deepEqual(first, { source: 1, clone: 1 })
  assert.deepEqual(publishedCopies(first, git, 'source', 'repo'), { source: 2, clone: 2 })
  assert.deepEqual(publishedCopies({}, git, 'source', null), { source: 1 })
})

const current = { state: 'verified', branch: 'topic', ahead: 0, behind: 4, head: 'updated', checkedAt: 123 } as const
const data: BranchCheck = { branch: 'topic', head: 'old', current, base: { ...current, branch: 'develop', behind: 7 } }

test('a topic can only fast-forward to its own verified remote branch, never to its project base', () => {
  assert.equal(fastForwardTarget(data), 'updated')
  assert.match(branchSummary(data).label, /4/)
  for (const change of [{ state: 'offline' }, { state: 'auth' }, { state: 'changed' }, { ahead: 1 }, { behind: 0 }, { branch: 'develop' }] as const) {
    assert.equal(fastForwardTarget({ ...data, current: { ...current, ...change } }), null)
  }
  const unborn = { ...data, current: { ...current, state: 'missing' as const } }
  assert.equal(fastForwardTarget(unborn), null)
  assert.match(branchSummary(unborn).label, /[Бб]аза.*7/)
})

test('offline and diverged branches are distinct from up-to-date branches', () => {
  assert.match(branchSummary({ ...data, current: { ...current, state: 'offline' } }).label, /связи/)
  assert.match(branchSummary({ ...data, current: { ...current, ahead: 2 } }).label, /разошлись/i)
  assert.match(branchSummary({ ...data, current: { ...current, behind: 0 }, base: null }).label, /актуальна/i)
})
