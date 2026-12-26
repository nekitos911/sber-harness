// Run: node --test web/src/lib/mention.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { catalogEntries, quickCommands, fileMention, mentionInsertion, tokenAt } from './mention.ts'

test('slash commands in this chat are available before the full catalogue', () => {
  const known = quickCommands({ contextCommand: '/context', compressCommand: '/compress' },
    ['tasks', '/context', '/tasks', 'context detail', '../not-a-command', 'x'.repeat(161)])
  assert.deepEqual(catalogEntries(known, '/', 'co').map(row => row.name), ['compress', 'context'])
  assert.deepEqual(catalogEntries(known, '/', 'de', 'context').map(row => row.name), ['detail'])
  assert.deepEqual(catalogEntries(known, '/', 'task').map(row => row.name), ['tasks'])
  assert.deepEqual(catalogEntries(known, '/', '').map(row => row.name), ['compress', 'context', 'tasks'])
  assert.deepEqual(catalogEntries(known, '$', ''), [])
  assert.deepEqual(quickCommands(undefined, undefined), { commands: [], skills: [] })
  assert.deepEqual(catalogEntries(quickCommands({ contextCommand: '/window' }, []), '/', 'co'), [])
  assert.deepEqual(catalogEntries(quickCommands({ tasksCommand: '/tasks' }), '/', 'tasks').map(row => row.name), ['tasks'])
})

test('OPSX autocomplete prefers an installed hyphenated command without inventing or executing it', () => {
  const known = quickCommands({}, ['opsx:verify', 'opsx-verify', 'opsx-apply', 'opsx:legacy', 'git:commit'])
  const names = (query: string) => catalogEntries(known, '/', query).map(row => row.name)
  assert.deepEqual(names('opsx:ve'), ['opsx-verify'])
  assert.deepEqual(names('opsx:apply'), ['opsx-apply'])
  assert.deepEqual(names('opsx'), ['opsx-verify', 'opsx-apply', 'opsx:legacy'])
  assert.deepEqual(names('opsx:archive'), [])
  assert.deepEqual(names('git:'), ['git:commit'])
})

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

test('после пробела распознаётся путь команды и начало слова у курсора', () => {
  const atEnd = (text: string) => tokenAt(text, text.length)
  assert.deepEqual(atEnd('/orbis '), { kind: '/', parent: 'orbis', query: '', start: 7 })
  const before = '/org:orbis.v2   sky_map\t  '
  assert.deepEqual(atEnd(before + '--hi'), { kind: '/', parent: 'org:orbis.v2 sky_map', query: '--hi', start: before.length })
  for (const text of [' /orbis x', 'note /orbis x', '/orbis\nx', '/orbis  x\ny', '/path/to x',
    '/orbis "f x', '/orbis --id=foo ', '/orbis; x', '/orbis @file ', '/orbis $skill ']) {
    assert.equal(atEnd(text), null, text)
  }
  assert.equal(atEnd('/orbis  @src')?.kind, '@')
  assert.equal(atEnd('/orbis $pack')?.kind, '$')
})

test('продолжения берутся только из явных путей текущего каталога и только на один уровень', () => {
  const commands = [
    'orbis sky_map --high', 'orbis sky_map --hidden', 'orbis sky_map', 'orbis sky_map --high',
    'orbis scan', 'orbis rescan', 'orbis-plus skip', 'other sky_map detail', 'orbis sky_map plugin:show.v2',
    'orbis  broken', 'orbis skip;run', 'orbis bad\nline', 'orbis /tmp', 'orbis ' + 'x'.repeat(160),
  ].map(name => ({ name, source: 'provider' as const, description: 'Подсказка ' + name }))
  const catalog = {
    commands: [...commands, { name: 'orbis', source: 'provider' as const, description: 'orbis invent' },
      { name: 'orbis forged', source: 'project' as const }],
    skills: [{ name: 'sky_skill', source: 'user' as const }],
  }
  const next = (parent: string, query = '') => catalogEntries(catalog, '/', query, parent)
  assert.deepEqual(next('orbis').map(row => row.name), ['sky_map', 'scan', 'rescan'])
  assert.equal(next('orbis')[0].description, 'Подсказка orbis sky_map')
  assert.equal(next('orbis')[0].more, true)
  assert.equal(next('other')[0].description, undefined)
  assert.deepEqual(next('orbis', 'SC').map(row => row.name), ['scan'])
  assert.deepEqual(next('orbis sky_map', '--h').map(row => row.name), ['--high', '--hidden'])
  assert.deepEqual(next('orbis sky_map', 'plugin:').map(row => row.name), ['plugin:show.v2'])
  assert.deepEqual(next('orbis sky_map --high'), [])
  assert.deepEqual(next('orbi'), [])
  assert.deepEqual(next('orbis', 'can'), [])
  assert.deepEqual(catalogEntries({ commands: [], skills: catalog.skills }, '/', '', 'orbis'), [])
})

test('объявленная команда с продолжениями занимает одну строку, навык с тем же именем остаётся отдельно', () => {
  const commands = ['iris lens wide', 'iris lens', 'iris', 'iris quick', 'irises view'].map(name => ({ name, source: 'provider' as const }))
  const catalog = { commands, skills: [{ name: 'iris', source: 'plugin' as const }] }
  const roots = catalogEntries(catalog, '/', 'iris')
  assert.deepEqual(roots.map(row => row.kind + row.name), ['/iris', '/irises view', '$iris'])
  assert.equal(roots[0].more, true)
  assert.deepEqual(catalogEntries(catalog, '/', 'quick').map(r => r.name), ['iris quick'])
  assert.deepEqual(catalogEntries(catalog, '/', '', 'iris').map(r => r.name), ['lens', 'quick'])
})

test('выбор заменяет только текущее слово, сохраняя пробелы, суффикс и перевод строки', () => {
  function apply(input: string, choice: string) {
    const caret = input.indexOf('|')
    const text = input.replace('|', '')
    const token = tokenAt(text, caret)
    assert.ok(token)
    const { start, end, value } = mentionInsertion(text, caret, token, choice)
    return text.slice(0, start) + value + '|' + text.slice(end)
  }
  assert.equal(apply('/orbis  sk|ip  tail', 'sky_map'), '/orbis  sky_map  |tail')
  assert.equal(apply('/orbis sky_map   --h|i', '--high'), '/orbis sky_map   --high |')
  assert.equal(apply('/orbis |wrong\targ', 'scan'), '/orbis scan\t|arg')
  assert.equal(apply('/orbis s|can, ещё', 'scan'), '/orbis scan|, ещё')
  assert.equal(apply('/orbis s|ky\nследующая строка', 'scan'), '/orbis scan|\nследующая строка')
})
