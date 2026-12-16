import test from 'node:test'
import assert from 'node:assert/strict'
import type { ToolCall } from '../types'
import { chatDiff } from './chatDiff.ts'
import { emphasis } from './diff.ts'

function edit(input: unknown, output: string | null = null, name = 'replace'): ToolCall {
  return { id: 'tool-1', name, status: 'ok', input, output }
}

// Exactly the representation produced by textOf in server/acp.js.
function snapshot(file: string, before: string, after: string) {
  const block = (text: string, sign: string) => text ? text.split('\n').map(l => sign + l) : []
  return ['--- ' + file, '+++ ' + file, ...block(before, '-'), ...block(after, '+')].join('\n')
}

test('ACP .gitignore: a three-line append keeps two context lines, not two copies', () => {
  const before = '.idea/\r\nnode_modules/\r\n# Иконки\r\nbuild/\r\n'
  const after = before + '\r\n# Настройки проекта\r\n.gigacode/\r\n'
  const result = chatDiff(edit({ file_path: '.gitignore', old_string: 'build/', new_string: 'build/\n\n# Настройки проекта\n.gigacode/' },
    snapshot('.gitignore', before, after)))!
  assert.equal(result.file, '.gitignore')
  assert.deepEqual([result.created, result.added, result.removed, result.replacesOutput], [false, 3, 0, true])
  assert.deepEqual(result.lines.map(l => [l.kind, l.text, l.old, l.new]), [
    ['ctx', '# Иконки', 3, 3], ['ctx', 'build/', 4, 4], ['add', '', null, 5],
    ['add', '# Настройки проекта', null, 6], ['add', '.gigacode/', null, 7],
  ])
})

test('far apart edits retain exact old and new positions and skip the unchanged middle', () => {
  const a = Array.from({ length: 6000 }, (_, i) => 'const n = ' + i)
  const b = [...a]
  b[5952] = 'const n = 8111'
  b.splice(8, 0, 'start')
  const result = chatDiff(edit({}, snapshot('main.ts', a.join('\n'), b.join('\n'))))!
  assert.deepEqual([result.added, result.removed], [2, 1])
  assert.ok(result.lines.length <= 12)
  assert.deepEqual(result.lines.find(l => l.kind === 'del'), { kind: 'del', text: a[5952], old: 5953, new: null })
  assert.equal(result.lines.find(l => l.text === b[5953])?.new, 5954)
  assert.equal(result.lines.filter(l => l.kind === 'hunk').length, 1)
  assert.equal(emphasis(result.lines).size, 2)
})

test('fragment inputs, multiple replacements and blank strings never invent line numbers', () => {
  const result = chatDiff(edit({ path: 'a', edits: [
    { old_string: '', new_string: 'inserted\n' }, { old_string: 'removed\n', new_string: '' },
  ] }, 'Записано с предупреждением', 'MultiEdit'))!
  assert.deepEqual([result.added, result.removed, result.replacesOutput], [1, 1, false])
  assert.ok(result.lines.every(l => l.old === null && l.new === null))
  assert.equal(chatDiff(edit({ path: 'a', old_string: 'same', new_string: 'same' })), null)
  const content = { absolute_path: 'file.txt', content: 'abc\n\ndef\n' }
  assert.equal(chatDiff(edit(content, null, 'write_file')), null)
  const created = chatDiff(edit(content, null, 'create_file'))!
  assert.equal(created.created, true)
  assert.deepEqual(created.lines.map(l => l.new), [1, 2, 3])
  assert.equal(chatDiff(edit({}, snapshot('file', '', 'abc\n')))?.created, true)
  const removed = chatDiff(edit({}, snapshot('file', 'abc\n', '')))!
  assert.deepEqual([removed.added, removed.removed, removed.lines[0].old], [0, 1, 1])
})

test('unified patch wins over a fragment, validates ranges and recognises /dev/null', () => {
  const patch = 'diff --git a/x.ts b/x.ts\nindex abc..def 100644\n--- a/x.ts\n+++ b/x.ts\n@@ -21,2 +23,2 @@\n before\n-const i = 1\n+const i = 87\n'
  const t = edit({ path: 'x.ts', old_string: '1', new_string: '87' }, patch)
  const result = chatDiff(t)!
  assert.deepEqual([result.replacesOutput, result.added, result.removed], [true, 1, 1])
  assert.equal(result.lines.find(l => l.kind === 'del')?.old, 22)
  assert.equal(result.lines.find(l => l.kind === 'add')?.new, 24)
  assert.equal(chatDiff(edit({}, '--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1 @@\n+one', 'apply_patch'))?.created, true)
  assert.equal(chatDiff(edit({ path: 'a.ts' }, '@@ -1 +1 @@\n-x\n+y'))?.lines.at(-1)?.new, 1)
  for (const other of [patch + 'warning: incomplete', 'diagnostics\n' + patch, patch + patch, patch.slice(0, -16),
    patch.replace('@@ -21,2', '@@ -21,7'), patch.replaceAll('x.ts', 'another.ts'),
    patch.replace('diff --git a/x.ts b/x.ts', 'diff --git failed unexpectedly')]) {
    assert.notEqual(chatDiff({ ...t, output: other })?.replacesOutput, true)
  }
})

test('only a clean, finished edit can replace the tool output', () => {
  const input = { path: 'a.txt', old_string: 'old', new_string: 'new' }
  const output = snapshot(input.path, 'old', 'new')
  for (const other of [output + '\nwarning: file is read-only', 'extra\n' + output, output + '\n' + output, output.replaceAll('a.txt', 'b.txt')]) {
    assert.equal(chatDiff(edit(input, other))?.replacesOutput, false)
  }
  assert.equal(chatDiff({ ...edit(input, output), outputTruncated: true })?.replacesOutput, false)
  const multiple = snapshot('a.txt', 'old', '') + '\n' + snapshot('other.txt', '', 'new')
  assert.equal(chatDiff(edit(input, multiple))?.replacesOutput, false)
  for (const name of ['run_shell_command', 'Bash', 'read_file']) assert.equal(chatDiff(edit(input, output, name)), null)
  assert.equal(chatDiff({ ...edit(input, output), status: 'error' }), null)
  assert.equal(chatDiff({ ...edit(input, output), exitCode: 2 }), null)
  assert.equal(chatDiff(edit({ path: 'a', content: 'binary\0data' }, null, 'write')), null)
})

test('ACP accepts an absolute Windows path for a relative edit, not a suffix of a different path', () => {
  const input = { file_path: 'src/Example.ts', old_string: 'one', new_string: 'two' }
  const output = snapshot('C:\\work\\src\\example.ts', 'top\none', 'top\ntwo')
  const result = chatDiff(edit(input, output))!
  assert.equal(result.replacesOutput, true)
  assert.equal(result.lines.at(-1)?.new, 2)
  for (const file_path of ['rc/Example.ts', '../src/Example.ts', 'D:/work/src/example.ts']) {
    assert.equal(chatDiff(edit({ ...input, file_path }, output))?.replacesOutput, false)
  }
})

test('secrets are masked on both sides before cropping including a PEM block crossing the context edge', () => {
  const secret = '-----BEGIN PRIVATE KEY-----\nline1\nline2\nline3\noldPrivate\n-----END PRIVATE KEY-----\npassword=ALPHA'
  const updated = secret.replace('oldPrivate', 'newPrivate').replace('ALPHA', 'BETA')
  const result = chatDiff(edit({}, snapshot('secrets.txt', secret, updated)))!
  assert.doesNotMatch(JSON.stringify(result), /ALPHA|BETA|line[123]|oldPrivate|newPrivate/)
  assert.match(JSON.stringify(result), /скрыто|скрытый/)
  assert.equal(result.lines.find(l => l.kind === 'del')?.old, 5)
})

test('preview limits cannot expose a quoted credential or URL by dropping its terminator', () => {
  const long = 'a'.repeat(8000)
  const output = snapshot('patch.txt', 'x', 'password="privateValue' + long + '"\nhttps://user:privateValue' + long + '@local.test')
  const result = chatDiff(edit({}, output))!
  assert.doesNotMatch(JSON.stringify(result), /privateValue/)
  assert.equal(result.replacesOutput, false)
  assert.equal(result.lines.at(-1)?.kind, 'note')
  assert.ok(result.lines.every(l => l.text.length <= 2048))
  for (const content of ['password="' + long + '\nprivateValue"', long + ' --password\nprivateValue', long + 'token=\nprivateValue']) {
    const multi = chatDiff(edit({ path: 'a', content }, null, 'create_file'))!
    assert.ok(multi)
    assert.doesNotMatch(JSON.stringify(multi), /privateValue/)
  }
})

test('oversized and truncated payloads do not suppress the original or allocate a huge preview', () => {
  const huge = 'x\n'.repeat(30000)
  assert.equal(chatDiff(edit({}, snapshot('a', huge, 'x'))), null)
  const result = chatDiff(edit({}, snapshot('a', '', 'new\n'.repeat(2001))))!
  assert.equal(result.added, 2001)
  assert.equal(result.replacesOutput, false)
  assert.equal(result.lines.at(-1)?.kind, 'note')
  assert.ok(result.lines.length < 2001)
})

test('cache is private to the finished call and invalidated on replacement or changed status', () => {
  const tool = edit({ path: 'a', old_string: 'x', new_string: 'y' })
  const a = chatDiff(tool)!
  assert.ok(a)
  assert.equal(chatDiff(tool), a)
  assert.notEqual(chatDiff({ ...tool }), a)
  tool.input = { path: 'b', old_string: 'first', new_string: 'second' }
  const b = chatDiff(tool)!
  assert.equal(b.file, 'b')
  tool.output = snapshot('b', 'before', 'second')
  assert.equal(chatDiff(tool)?.removed, 1)
  tool.outputTruncated = true
  const clipped = chatDiff(tool)!
  assert.equal(clipped.replacesOutput, false)
  tool.status = 'running'
  assert.equal(chatDiff(tool), null)
  tool.status = 'ok'
  assert.notEqual(chatDiff(tool), clipped)
  const previous = chatDiff(tool)
  tool.id = 'tool-2'
  assert.notEqual(chatDiff(tool), previous)
  tool.stillRunning = true
  assert.equal(chatDiff(tool), null)
  tool.stillRunning = false
  assert.ok(chatDiff(tool))
  tool.name = 'read'
  assert.equal(chatDiff(tool), null)
})
