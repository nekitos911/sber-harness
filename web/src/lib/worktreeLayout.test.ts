import { test } from 'node:test'
import assert from 'node:assert/strict'
import { worktreeLayout } from './workContext.ts'
import type { Worktree } from '../types.ts'

const sha = 'deadbeef'.repeat(5)
function row(name: string, branch: string | null, base?: string, parentWorktree?: string) {
  const path = 'C:/Work/' + name
  const wt: Worktree = { path, branch, head: sha, main: name === 'root', meta: {
    ...(base && { createdFrom: { ref: base, commit: sha } }),
    ...(parentWorktree && { parentWorktree })
  } }
  return { path, wt }
}

test('show linked spaces only under a confirmed checked-out parent, independently of sort order', () => {
  const parent = row('root', 'trunk')
  const a = row('alpha', 'a', 'refs/heads/trunk')
  const b = row('beta', 'b', undefined, 'c:\\work\\ROOT')
  const c = row('gamma', 'c', 'refs/heads/b')
  const tree = worktreeLayout([c, parent, b, a])
  assert.deepEqual(tree.roots, [parent])
  assert.deepEqual(tree.children.get(parent), [b, a])
  assert.deepEqual(tree.children.get(b), [c])
  assert.deepEqual(tree.ancestors(c), [b, parent])
})

test('detached, missing, remote, duplicated and stale bases stay separate, even at the same HEAD', () => {
  const parent = row('root', 'main')
  const other = row('other', 'main')
  const list = [parent, other, row('detached', null, 'refs/heads/main'), row('unknown', 'u'), row('direct', 'd', sha),
    row('gone', 'g', 'refs/heads/trunk'), row('ambiguous', 'a', 'refs/heads/main'), row('remote', 'r', 'refs/remotes/origin/main'),
    row('stale', 's', 'refs/heads/main', 'C:/Work/gone-missing')]
  list[3].wt.comparisonBase = 'main'
  assert.deepEqual(worktreeLayout(list).roots, list)
  assert.deepEqual(worktreeLayout([list[4], list[5]]).roots, [list[4], list[5]])
  assert.deepEqual(worktreeLayout([parent, list[2]]).roots, [parent, list[2]])
})

test('a cycle, a changed parent branch and an unavailable worktree never hide any row', () => {
  const x = row('x', 'one', 'refs/heads/two')
  const y = row('y', 'two', 'refs/heads/one')
  const c = row('child', 'three', 'refs/heads/one')
  const unavailable = row('lost', 'missing', 'refs/heads/one')
  unavailable.wt.available = false
  const orphan = row('removed', 'old', 'refs/heads/one')
  orphan.wt.orphan = true
  const tree = worktreeLayout([x, y, c, unavailable, orphan])
  assert.deepEqual(tree.roots, [x, y, unavailable, orphan])
  assert.deepEqual(tree.children.get(x), [c])
  x.wt.branch = 'another'
  assert.deepEqual(worktreeLayout([x, c]).roots, [x, c])
})
