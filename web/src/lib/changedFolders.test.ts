import { test } from 'node:test'
import assert from 'node:assert/strict'
import { changedFolders } from './changedFolders.ts'

test('real directories separate identical basenames and preserve original order', () => {
  const files = ['src/api/schema/OpenApi.java', 'src/api/schema/Schema.java', 'src/inventory/schema/Schema.java', 'README.md']
  const groups = changedFolders(files.map((path) => ({ path })))
  assert.deepEqual(groups.map((g) => [g.dir, g.label, g.files.map((f) => f.path)]), [
    ['src/api/schema', 'src/…/api/schema', files.slice(0, 2)],
    ['src/inventory/schema', 'src/…/inventory/schema', files.slice(2, 3)],
    ['', 'В корне', files.slice(3)],
  ])
})
