import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parsePrDiff, withPrContext } from './pr-diff.ts'

test('PR context requires both original blob IDs, the same path and unchanged edits', () => {
  const prefix = 'diff --git a/a.txt b/a.txt\nindex 1234567..7654321 100644\n--- a/a.txt\n+++ b/a.txt\n'
  const [file] = parsePrDiff(prefix + '@@ -2 +2 @@\n-old\n+new\n')
  const full = prefix.replace('1234567..7654321', '123456789..765432100') + '@@ -1,3 +1,3 @@\n top\n-old\n+new\n end\n'
  assert.equal(withPrContext(file, full)?.lines[1].text, 'top')
  assert.equal(withPrContext(file, full)?.lines.at(-1)?.text, 'end')
  for (const mismatch of [full.replace('1234567', '4444444'), full.replace('7654321', '1111111'), full.replace('+new', '+wrong'),
    full.replaceAll('a.txt', 'b.txt'), full + full, full.replace('@@ -1,3', '@@ -4,3')]) {
    assert.equal(withPrContext(file, mismatch), null)
  }
})

test('PR preserves the operation and previous path for files without hunks', () => {
  const files = parsePrDiff([
    'diff --git a/deep/folder/empty.txt b/deep/folder/empty.txt',
    'deleted file mode 100644',
    'index e69de29..0000000',
    'diff --git a/blank.txt b/blank.txt',
    'new file mode 100644',
    'index 0000000..473a0f4',
    'diff --git a/first.txt b/deep/folder/second.txt',
    'similarity index 100%',
    'rename from first.txt',
    'rename to deep/folder/second.txt',
    'diff --git a/third.txt "b/deep/folder/\\303\\251.txt"',
    'rename from third.txt',
    'rename to "deep/folder/\\303\\251.txt"',
    'diff --git a/original.txt b/copy.txt',
    'similarity index 100%',
    'copy from original.txt',
    'copy to copy.txt',
  ].join('\n'))
  assert.deepEqual(files.map(f => [f.path, f.change.status, f.change.previousPath, f.change.counts]), [
    ['deep/folder/empty.txt', 'deleted', null, { added: 0, removed: 0 }],
    ['blank.txt', 'added', null, { added: 0, removed: 0 }],
    ['deep/folder/second.txt', 'renamed', 'first.txt', null],
    ['deep/folder/é.txt', 'renamed', 'third.txt', null],
    ['copy.txt', 'copied', 'original.txt', null],
  ])
})

test('PR preserves the order and path of 48 deep files with alternating operations', () => {
  const paths = Array.from({ length: 48 }, (_, index) => `area/${index % 8}/one/two/three/four/five/file-${index}.txt`)
  const patches = paths.flatMap((path, index) => {
    const header = `diff --git a/${path} b/${path}`
    if (index % 4 === 0) return [header, 'new file mode 100644', '--- /dev/null', `+++ b/${path}`, '@@ -0,0 +1 @@', '+new']
    if (index % 4 === 1) return [header, 'deleted file mode 100644', 'index e69de29..0000000']
    if (index % 4 === 2) return [
      `diff --git a/old/${path} b/${path}`, 'similarity index 100%', `rename from old/${path}`, `rename to ${path}`,
    ]
    return [header, `--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', '-old', '+new']
  })
  const files = parsePrDiff(patches.join('\n'))
  assert.deepEqual(files.map(f => f.path), paths)
  assert.deepEqual(files.map(f => f.change.status), paths.map((_, index) =>
    ['added', 'deleted', 'renamed', 'modified'][index % 4]))
  assert.equal(files[46].change.previousPath, `old/${paths[46]}`)
  assert.deepEqual(files[47].change.counts, { added: 1, removed: 1 })
})

test('PR keeps binary and incomplete counters unknown', () => {
  const files = parsePrDiff([
    'diff --git a/gone.bin b/gone.bin',
    'deleted file mode 100644',
    'index 1234567..0000000',
    'Binary files a/gone.bin and /dev/null differ',
    'diff --git a/logo.bin b/logo.bin',
    'index 1234567..7654321 100644',
    'GIT binary patch',
    'literal 5',
    'diff --git a/new.bin b/new.bin',
    'Binary files /dev/null and b/new.bin differ',
    'diff --git a/missing.txt b/missing.txt',
    'index 1234567..7654321 100644',
    'diff --git a/clipped.txt b/clipped.txt',
    '--- a/clipped.txt',
    '+++ b/clipped.txt',
    '@@ -1,2 +1,2 @@',
    '-old',
    '+new',
    '',
    'diff --git a/omitted.txt b/omitted.txt',
    '--- a/omitted.txt',
    '+++ b/omitted.txt',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    '…',
    'diff --git a/no-data.txt b/no-data.txt',
  ].join('\n'))
  assert.deepEqual(files.map(f => [f.change.status, f.change.binary, f.change.counts]), [
    ['deleted', true, null], ['binary', true, null], ['added', true, null], ['modified', false, null],
    ['modified', false, null], ['modified', false, null], ['unknown', false, null],
  ])
})

test('PR reads header-only unified format and preserves text resembling headers', () => {
  const files = parsePrDiff([
    '--- /dev/null',
    '+++ b/deep/new file.txt\t',
    '@@ -0,0 +1 @@',
    '++++ content',
    '\\ No newline at end of file',
    '--- a/deep/existing file.txt\t',
    '+++ b/deep/existing file.txt\t',
    '@@ -1 +1,2 @@',
    '--- contains old text',
    '+++ contains new text',
    '+also new',
    '--- a/deep/obsolete.txt\t',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-old',
  ].join('\r\n'))
  assert.deepEqual(files.map(f => [f.path, f.change.status, f.change.counts]), [
    ['deep/new file.txt', 'added', { added: 1, removed: 0 }],
    ['deep/existing file.txt', 'modified', { added: 2, removed: 1 }],
    ['deep/obsolete.txt', 'deleted', { added: 0, removed: 1 }],
  ])
  assert.equal(files[1].lines.find(line => line.kind === 'del')?.text, '-- contains old text')
  assert.equal(files[2].status, 'deleted')
})
