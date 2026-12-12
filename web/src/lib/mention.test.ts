// Run: node --test web/src/lib/mention.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { catalogEntries, fileMention, mentionInsertion, tokenAt } from './mention.ts'

test('tokenAt finds @file anywhere and /command only as the first word', () => {
  assert.deepEqual(tokenAt('fix @src/su', 11), { kind: '@', query: 'src/su', start: 4 })
  assert.deepEqual(tokenAt('@', 1), { kind: '@', query: '', start: 0 })
  assert.deepEqual(tokenAt('/full', 5), { kind: '/', query: 'full', start: 0 })
  assert.equal(tokenAt('run /full', 9), null) // a slash command only works as the first word
  assert.equal(tokenAt('mail a@b', 8), null) // an e-mail is not a mention
  assert.equal(tokenAt('@src/a.js done', 14), null) // the caret left the token
})

test('commands begin the message, skills begin a word and code stays literal', () => {
  const atEnd = (s: string) => tokenAt(s, s.length)
  assert.deepEqual(atEnd('/SPACE:cmd.v1'), { kind: '/', query: 'SPACE:cmd.v1', start: 0 })
  assert.deepEqual(atEnd('$'), { kind: '$', query: '', start: 0 })
  const prefix = '[Изображение №1] '
  assert.deepEqual(atEnd(prefix + '$space:skill.v2'), { kind: '$', query: 'space:skill.v2', start: prefix.length })
  for (const text of ['a@example.test', 'a$kind', 'x /cmd', ' /test', '/etc/path', 'text `code $abc',
    '```ts\n@file', '~~~\n$plugin', '> $quote', 'value \\$name']) assert.equal(atEnd(text), null, text)
  assert.equal(atEnd('```\ncode\n```\n$tool')?.kind, '$')
  assert.equal(atEnd('x `code` @abc')?.kind, '@')
})

test('selection replaces the entire token without swallowing the next word', () => {
  const apply = (text: string, caret: number, name: string) => {
    const r = mentionInsertion(text, caret, tokenAt(text, caret)!, name)
    return text.slice(0, r.start) + r.value + text.slice(r.end)
  }
  assert.equal(apply('fix @old/file.ts now', 7, 'src/report.ts'), 'fix @src/report.ts now')
  assert.equal(apply('/ns:old.v1 test', 4, 'ns:new'), '/ns:new test')
  assert.equal(apply('run $abc.xy here', 7, 'team:sync'), 'run $team:sync here')
  assert.equal(apply('@', 1, 'data/a b.md'), '@"data/a b.md" ')
  assert.equal(apply('@"data/a b.md" ok', 8, 'data/b c.md'), '@"data/b c.md" ok')
  assert.equal(apply('@"data/a b.md" ok', 1, 'data/z.md'), '@data/z.md ok')
  assert.equal(apply('read @old.txt, please', 7, 'a.js'), 'read @a.js, please')
  assert.equal(fileMention('one.ts'), '@one.ts')
})

test('slash lists both groups and dollar lists only matching skills, with no arbitrary commands', () => {
  const catalog = {
    commands: [{ name: 'compact', source: 'provider' as const }, { name: 'bad\nname', source: 'user' as const }],
    skills: [{ name: 'org:compact.v1', source: 'plugin' as const }, { name: 'lint', source: 'project' as const }],
  }
  assert.deepEqual(catalogEntries(catalog, '/', 'COM').map(x => x.kind + x.name), ['/compact', '$org:compact.v1'])
  assert.deepEqual(catalogEntries(catalog, '$', 'ACT.V').map(x => x.name), ['org:compact.v1'])
  assert.deepEqual(catalogEntries(catalog, '$', 'missing'), [])
  assert.equal(catalogEntries({ commands: [], skills: [] }, '/', '').length, 0)
  const subcommands = ['memory show', 'memory; run', 'memory  show', 'memory\nshow'].map(name => ({ name, source: 'provider' as const }))
  assert.deepEqual(catalogEntries({ commands: subcommands, skills: subcommands }, '/', 'mem').map(row => row.name), ['memory show'])
})
