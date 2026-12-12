import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { GitFile } from '../../types'
import { groupStats, orderedChanges } from './changeOrder.ts'

const file = (path: string): GitFile => ({ path, status: 'M', x: ' ', y: 'M', added: 3, removed: 1 })

test('natural path order never reuses stale staging state or line counts', () => {
  const files = [file('a10'), file('a2')]
  assert.deepEqual(orderedChanges(files), [files[1], files[0]])
  const updated = { ...files[1], staged: true, x: 'M', added: 42 }
  assert.equal(orderedChanges([files[0], updated])[0], updated)
  assert.equal(orderedChanges([updated, files[0]])[0], updated)
  assert.equal(orderedChanges([file('a1'), updated])[0].path, 'a1')
  assert.deepEqual(orderedChanges([]), [])
})

test('mixed groups keep separate totals and only mark missing untracked counts as partial', () => {
  assert.deepEqual(groupStats([file('one')]), { added: 3, removed: 1, partial: false })
  const missing: GitFile = { path: 'new', x: '?', y: '?', status: '?' }
  assert.deepEqual(groupStats([file('two'), missing]), { added: 3, removed: 1, partial: true })
})
