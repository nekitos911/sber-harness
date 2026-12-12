import test from 'node:test'
import assert from 'node:assert/strict'
import { quickProject, readQuickCommands, terminalInput, visibleCommands, type QuickCommand } from './quickCommands.ts'

const cmd: QuickCommand = { id: '1', label: 'Версия', text: 'node -v', action: 'terminal', immediate: false, projectId: null }

test('вставка в PTY не отправляет Enter или управляющие последовательности', () => {
  assert.equal(terminalInput(cmd), 'node -v')
  for (const sep of ['\n', '\r', '\r\n', '\x1b', '\x03', '\t', '\u0085', '\u2028', '\u2029']) {
    const item = { ...cmd, text: 'first' + sep + 'second' }
    assert.throws(() => terminalInput(item))
    assert.throws(() => readQuickCommands(JSON.stringify([item])))
  }
})

test('Enter добавляется только явным запуском терминала, текст агента сохраняется целиком', () => {
  assert.equal(terminalInput({ ...cmd, immediate: true, text: 'first\r\nsecond\n' }), 'first\rsecond\r')
  const agent = { ...cmd, action: 'agent' as const, text: 'первая\nвторая' }
  assert.deepEqual(readQuickCommands(JSON.stringify([agent])), [agent])
  assert.throws(() => terminalInput(agent))
})

test('команда проекта видна в его дереве и вложенной папке, общая доступна и вне Git', () => {
  const projects = [{ id: 'repo', path: 'D:/repo' }, { id: 'folder', path: 'D:/docs' }]
  const trees = { repo: [{ path: 'D:/work/tree' }] }
  const commands = [cmd, { ...cmd, id: '2', projectId: 'repo' }, { ...cmd, id: '3', projectId: 'folder' }]
  const list = (cwd: string) => visibleCommands(commands, quickProject(cwd, projects, trees, null)).map(c => c.id)
  assert.deepEqual(list('D:/repo'), ['1', '2'])
  assert.deepEqual(list('d:\\WORK\\tree\\nested'), ['1', '2'])
  assert.deepEqual(list('D:/docs'), ['1', '3'])
  assert.deepEqual(list('D:/repo2'), ['1'])
})

test('ошибки локального списка не превращаются в автозапуск или глобальную команду', () => {
  assert.deepEqual(readQuickCommands(null), [])
  for (const value of [[cmd, cmd], [{ ...cmd, immediate: 'false' }], [{ ...cmd, projectId: undefined }], [{}]])
    assert.throws(() => readQuickCommands(JSON.stringify(value)))
})
