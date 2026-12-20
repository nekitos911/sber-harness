import { test } from 'node:test'
import assert from 'node:assert/strict'
import { changedFolders, changesByKind } from './changedFolders.ts'

test('group by kind keeps every file and labels nested repositories separately', () => {
  const paths = ['server/git.js', 'docs/guide.txt', 'test.log', 'copy/', 'src/a.ts', 'readme.md']
  const groups = changesByKind(paths.map(path => ({ path })))
  assert.deepEqual(groups.map(g => g.files.map(f => f.path)), [
    ['server/git.js', 'src/a.ts'], ['docs/guide.txt', 'readme.md'], ['test.log'], ['copy/'],
  ])
})

test('real directories separate identical basenames and preserve original order', () => {
  const files = ['src/api/schema/OpenApi.java', 'src/api/schema/Schema.java', 'src/inventory/schema/Schema.java', 'README.md']
  const groups = changedFolders(files.map((path) => ({ path })))
  assert.deepEqual(groups.map((g) => [g.dir, g.label, g.files.map((f) => f.path)]), [
    ['src/api/schema', 'src/…/api/schema', files.slice(0, 2)],
    ['src/inventory/schema', 'src/…/inventory/schema', files.slice(2, 3)],
    ['', 'В корне', files.slice(3)],
  ])
})
