import assert from 'node:assert/strict'
import test from 'node:test'
import type { RuntimeResources, Session } from '../types.ts'
import { groupLocation, processGroups, terminalTargets } from './resourceProcesses.ts'

const session = (id: string, extra: Partial<Session> = {}) => ({
  id, kind: 'terminal', status: 'idle', title: id, cwd: 'C:/Work/feature', ...extra,
} as Session)
const sessions = new Map([
  session('one', { title: 'Проверка' }), session('two', { cwd: 'c:\\work\\FEATURE' }),
  session('agent', { kind: 'chat' }), session('old', { status: 'exited' }),
].map(s => [s.id, s]))
const group: RuntimeResources['groups'][number] = {
  project: 'Service', worktree: 'C:/Work/feature', cpu: 18, bytes: 42, sessions: [
    { id: 'one', kind: 'terminal', cpu: 3, bytes: 12, stopToken: 'first' },
    { id: 'two', kind: 'terminal', cpu: 5, bytes: 10, stopToken: 'second' },
    { id: 'agent', kind: 'chat', cpu: 10, bytes: 20 },
  ],
}

test('terminal confirmation contains only matching sessions and their original stop tokens', () => {
  const [filtered] = processGroups([group], sessions, true, ' ПРОВЕР ', 'cpu')
  const targets = terminalTargets(filtered.sessions, sessions)
  assert.deepEqual(targets, [{ id: 'one', stopToken: 'first' }])
  assert.deepEqual([filtered.cpu, filtered.bytes], [3, 12])
  const [all] = processGroups([group], sessions, true, 'feature', 'cpu')
  assert.deepEqual(all.sessions.map(s => s.id), ['two', 'one'])
  assert.deepEqual([all.cpu, all.bytes], [8, 22])
  assert.deepEqual(processGroups([group], sessions, true, 'agent', 'bytes'), [])
  assert.deepEqual(group.sessions.map(s => s.id), ['one', 'two', 'agent'])
  const next = { ...group.sessions[0], stopToken: 'after-restart' }
  assert.notDeepEqual(terminalTargets([next], sessions), targets)
  assert.equal(targets[0].stopToken, 'first')
})

test('resources preserve totals, agents and unknown metrics while terminals exclude exited sessions', () => {
  const [resources] = processGroups([group], sessions, false, '', 'bytes')
  assert.deepEqual(resources.sessions.map(s => s.id), ['agent', 'one', 'two'])
  assert.deepEqual([resources.cpu, resources.bytes], [18, 42])
  const row = group.sessions[0]
  const [current] = processGroups([{ ...group, sessions: [{ ...row, cpu: null }, { ...row, id: 'old' }] }], sessions, true, '', 'cpu')
  assert.deepEqual([current.sessions.length, current.cpu, current.bytes], [1, null, 12])
})

test('a stale, foreign or unverified group cannot become a partial stop', () => {
  const [one, two, chat] = group.sessions
  for (const unsafe of [chat, { ...two, stopToken: undefined }, { ...two, id: 'old' },
    { ...two, id: 'missing' }, { ...two, id: 'agent' }]) {
    assert.deepEqual(terminalTargets([one, unsafe], sessions), [])
  }
  for (const extra of [{ archived: true }, { system: true }, { stopping: true }]) {
    assert.deepEqual(terminalTargets([one, two], new Map(sessions).set('two', session('two', extra))), [])
  }
  const unbound = { ...group, worktree: null }
  assert.equal(groupLocation(unbound, sessions), group.worktree)
  const nested = new Map(sessions).set('two', session('two', { cwd: 'C:/Work/feature/src' }))
  assert.equal(groupLocation(unbound, nested, ['C:/Work', 'C:/Work/feature']), group.worktree)
  assert.equal(groupLocation(unbound, new Map(sessions).set('two', session('two', { cwd: 'D:/other' }))), null)
})
