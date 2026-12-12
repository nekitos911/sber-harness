import { test } from 'node:test'
import assert from 'node:assert/strict'
import { multipleTasks } from './commitAdvice.ts'

test('совет разделить коммит требует двух разных задач у выбранных файлов', () => {
  const a = { path: 'a', group: 'available', blocked: null, ownerIds: ['one'] }
  const b = { ...a, path: 'b', ownerIds: ['two'] }
  const sessions = [{ id: 'one', taskId: 'A' }, { id: 'two', taskId: 'B' }]
  const paths = ['a', 'b']
  assert.ok(multipleTasks([a, b], paths, sessions))
  assert.ok(!multipleTasks([a, b], ['a'], sessions))
  assert.ok(!multipleTasks([a, b], paths, sessions.map(s => ({ ...s, taskId: 'A' }))))
  assert.ok(!multipleTasks([a, b], paths, [sessions[0], { id: 'two', taskId: null }]))
  for (const patch of [
    { ownerIds: [] }, { ownerIds: ['two', 'one'] }, { ownerIds: ['other'] }, { blocked: 'занят' },
    { group: 'unknown' }, { group: 'reserved' }, { group: 'artifact' }, { group: 'conflict' },
  ]) assert.equal(multipleTasks([a, { ...b, ...patch }], paths, sessions), false)
})
