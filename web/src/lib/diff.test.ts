// Run: node --test web/src/lib/diff.test.ts  (Node 22.6+ strips the types)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { emphasis, parseDiff, splitDiffRows } from './diff.ts'
import { comparisonText } from './comparison.ts'

test('editor documents and comment targets retain both sides and their final line endings', () => {
  const [file] = parseDiff(['--- a/file', '+++ b/file', '@@ -1,3 +1,2 @@', ' top',
    '-old', '-extra', '\\ No newline at end of file', '+new'].join('\n'))
  const { before, after } = comparisonText(file.lines)
  assert.equal(before.text, 'top\nold\nextra')
  assert.equal(after.text, 'top\nnew\n')
  assert.deepEqual(before.indices, [1, 2, 3])
  assert.deepEqual(after.indices, [1, 5])
  const [added] = parseDiff(['--- /dev/null', '+++ b/file', '@@ -0,0 +1 @@', '+', ''].join('\n'))
  assert.equal(comparisonText(added.lines).before.text, '')
  assert.equal(comparisonText(added.lines).after.text, '\n')
})

test('partial PRs separate disconnected hunks without inventing code in between', () => {
  const [file] = parseDiff(['--- a/file', '+++ b/file', '@@ -12 +12 @@', '-old', '+next',
    '@@ -300 +300 @@', '-second', '+last', '\\ No newline at end of file'].join('\n'))
  const { before, after } = comparisonText(file.lines, true)
  assert.equal(before.text, '@@ -12 +12 @@\nold\n@@ -300 +300 @@\nsecond\n')
  assert.equal(after.text, '@@ -12 +12 @@\nnext\n@@ -300 +300 @@\nlast')
  assert.equal(file.lines[after.indices[3]].new, 300)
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
