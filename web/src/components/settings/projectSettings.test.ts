import { test } from 'node:test'
import assert from 'node:assert/strict'
import { settingsProjects, terminalOptions, withTerminalProfile, toggleWorkArea } from './projectSettings.ts'
import { fields, withField } from '../../lib/settingsQueue.ts'

const profiles = [{ id: 'one', label: 'Первая' }, { id: 'two', label: 'Вторая' }]
const terminal = { defaultProfile: 'one', byWorkspace: { other: 'two', repo: 'one' } }

test('work area examples combine, preserve custom notes and can leave the field completely empty', () => {
  const custom = 'Работаю с API.\nБэкенд уточняю у команды.'
  const both = toggleWorkArea(toggleWorkArea(custom, 'Бэкенд'), 'Фронтенд')
  assert.equal(both, custom + '\nБэкенд\nФронтенд')
  assert.equal(toggleWorkArea(both, 'Бэкенд'), custom + '\nФронтенд')
  assert.equal(toggleWorkArea('Фронтенд', 'Фронтенд'), '')
  assert.equal(toggleWorkArea('', 'Бэкенд'), 'Бэкенд')
  assert.equal(toggleWorkArea('а'.repeat(999), 'Бэкенд'), 'а'.repeat(999))
})

test('directory keeps Git and ordinary projects, skipping the root and transient chat folders', () => {
  const ordinary = { id: 'a', name: 'Common', isGit: false, path: 'D:/a' }
  const repo = { ...ordinary, id: 'b', path: 'D:/b', isGit: true }
  assert.deepEqual(settingsProjects([{ ...ordinary, kind: 'root' }, ordinary, { ...ordinary, kind: 'folder' }, repo]), [ordinary, repo])
})

test('global and project terminal changes send only the selected field, with explicit null for inheritance', () => {
  const before = { terminal, git: { defaultBase: 'main' } }
  const patch = (value: string, id?: string) =>
    fields(before, { ...before, terminal: withTerminalProfile(terminal, value, id) }).reduce(withField, {})
  assert.deepEqual(patch('two'), { terminal: { defaultProfile: 'two' } })
  assert.deepEqual(patch(''), { terminal: { defaultProfile: null } })
  assert.deepEqual(patch('two', 'folder'), { terminal: { byWorkspace: { folder: 'two' } } })
  assert.deepEqual(patch('', 'repo'), { terminal: { byWorkspace: { repo: null } } })
  const inherited = withTerminalProfile(terminal, '', 'repo')
  assert.equal(terminalOptions(inherited, profiles, 'other').value, 'two')
  assert.equal(terminalOptions(inherited, profiles, 'repo').value, '')
  assert.match(terminalOptions(inherited, profiles, 'repo').options[0].label, /Первая/)
  assert.equal(terminal.byWorkspace.repo, 'one')
})

test('unavailable shells stay identified until explicitly reset', () => {
  const { options, value } = terminalOptions(terminal, [], 'repo')
  assert.equal(value, 'one')
  assert.deepEqual(options.at(-1), { value: 'one', label: 'one · недоступна', disabled: true })
  assert.equal(options[0].value, '')
})
