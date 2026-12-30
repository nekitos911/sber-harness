// Run: node --test web/src/lib/diff.test.ts  (Node 22.6+ strips the types)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { emphasis, parseDiff, splitDiffRows } from './diff.ts'
import { changeAt, compareRows } from './comparison.ts'

test('one full hunk yields individual navigable changes in both layouts', () => {
  const [file] = parseDiff(['--- a/example.ts', '+++ b/example.ts', '@@ -1,6 +1,6 @@',
    ' first', '-old', '-extra', '+new', ' same', '+insert', '+more', ' tail', '-remove'].join('\n'))
  for (const split of [false, true]) for (const folded of [false, true]) {
    const { rows, changes } = compareRows(file.lines, split, folded)
    assert.deepEqual(changes.map(b => [b.added, b.removed]), [[1, 2], [2, 0], [0, 1]])
    assert.equal(rows.length, (split ? 5 : 6) + (folded ? 0 : 3))
    for (const [i, block] of changes.entries()) {
      assert.equal(changeAt(changes, block.from), i)
      assert.equal(changeAt(changes, block.to), i)
    }
    assert.equal(changeAt(changes, 1000), 2)
    assert.equal(rows[changes[2].from].old, 9)
  }
})

test('split diff aligns replacements and retains original row indexes', () => {
  const [file] = parseDiff([
    'diff --git a/with spaces.txt b/with spaces.txt',
    '--- a/with spaces.txt',
    '+++ b/with spaces.txt' + '\t',
    '@@ -1,3 +1,2 @@', '-old', '-extra', '+new', ' same',
  ].join('\n'))
  assert.equal(file.path, 'with spaces.txt')
  assert.deepEqual(splitDiffRows(file.lines), [
    { old: 0, next: 0 }, { old: 1, next: 3 }, { old: 2, next: null }, { old: 4, next: 4 },
  ])
})

const sample = [
  'diff --git a/src/app.js b/src/app.js',
  'index 111..222 100644',
  '--- a/src/app.js',
  '+++ b/src/app.js',
  '@@ -10,3 +10,3 @@ function main() {',
  ' const a = 1',
  '--- not a header, a deleted line',
  '+++ not a header, an added line',
  ' return a',
  '\\ No newline at end of file',
  'diff --git a/new.txt b/new.txt',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/new.txt',
  '@@ -0,0 +1 @@',
  '+hello',
  'diff --git a/logo.png b/logo.png',
  'Binary files a/logo.png and b/logo.png differ',
  '',
].join('\n')

test('parses files, hunks, line numbers and tricky lines', () => {
  const files = parseDiff(sample)
  assert.equal(files.length, 3)

  const [app, added, bin] = files
  assert.equal(app.path, 'src/app.js')
  assert.equal(app.added, 1)
  assert.equal(app.removed, 1)
  const del = app.lines.find((l) => l.kind === 'del')!
  assert.equal(del.text, '-- not a header, a deleted line')
  assert.equal(del.old, 11)
  const add = app.lines.find((l) => l.kind === 'add')!
  assert.equal(add.new, 11)
  assert.equal(app.lines.at(-1)!.kind, 'note')

  assert.equal(added.status, 'added')
  assert.equal(added.path, 'new.txt')
  assert.deepEqual(added.lines.filter((l) => l.kind === 'add').map((l) => [l.text, l.new]), [['hello', 1]])

  assert.equal(bin.status, 'binary')
})

test('emphasis marks the changed middle of paired edit lines only', () => {
  const [f] = parseDiff([
    'diff --git a/x.js b/x.js',
    '--- a/x.js',
    '+++ b/x.js',
    '@@ -1,3 +1,3 @@',
    '-const limit = 1;',
    '+const limit = 42;',
    ' keep',
    '-old line entirely',
    '+zzz',
  ].join('\n'))
  const m = emphasis(f.lines)
  // lines: 0 hunk, 1 del, 2 add, 3 ctx, 4 del, 5 add
  assert.equal(f.lines[1].text.slice(...m.get(1)!), '1')
  assert.equal(f.lines[2].text.slice(...m.get(2)!), '42')
  assert.equal(m.has(4), false) // a full rewrite gets no emphasis
  assert.equal(m.has(5), false)
  assert.deepEqual([...emphasis(f.lines, 2)], [[1, m.get(1)]], 'pairs spanning the display cutoff keep the visible highlight')
})
