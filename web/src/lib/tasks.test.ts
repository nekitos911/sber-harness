import test from 'node:test'
import assert from 'node:assert/strict'
import { boardScope, cardKey, hidesOnDelete, inBoardScope, isImported, taskKey } from './tasks.ts'
import type { Task } from '../types.ts'

test('доска подключённого трекера отделяет локальное ревью, ручные ссылки и импорт', () => {
  const rows = [
    { id: 'T-1', externalId: 'DEMO-1', source: 'tracker', trackerMine: true },
    { id: 'T-2', externalId: 'DEMO-2', source: 'tracker' },
    { id: 'T-3', externalId: 'DEMO-3' },
    { id: 'T-4', review: { state: 'review_stopped' } },
  ] as Task[]
  const ids = (saved: unknown, connected = true) => rows.filter(t => inBoardScope(t, boardScope(saved, connected))).map(t => t.id)
  assert.deepEqual(ids(null), ['T-1', 'T-2'])
  assert.deepEqual(ids('invalid'), ids(null))
  assert.deepEqual(ids('mine'), ['T-1'])
  assert.deepEqual(ids('local'), ['T-3', 'T-4'])
  assert.deepEqual(ids('all'), rows.map(t => t.id))
  assert.deepEqual(ids(null, false), ids('all'))
  assert.deepEqual(ids('tracker', false), ids(null))
})

test('удаление скрывает только задачи с источником, даже если у локальной есть ключ трекера', () => {
  const linked = { id: 'T-3', externalId: 'DEMO-3', source: null } as Task
  assert.equal(cardKey(linked), 'DEMO-3')
  assert.equal(isImported(linked), true)
  assert.equal(hidesOnDelete(linked), false)
  assert.equal(hidesOnDelete({ ...linked, externalId: null }), false)
  assert.equal(hidesOnDelete({ ...linked, source: 'onework' }), true)
  assert.equal(hidesOnDelete({ ...linked, source: 'onework', externalId: null }), true)
})

test('подзадача показывает собственный номер, а ключ ветки остаётся общим', () => {
  const parent = { id: 'T-36' } as Task
  const child = { id: 'T-37', parentId: parent.id } as Task
  const byId = new Map([[parent.id, parent], [child.id, child]])
  assert.deepEqual([cardKey(parent), cardKey(child)], ['T-36', 'T-37'])
  assert.equal(taskKey(child, byId), 'T-36')
  parent.externalId = 'DEMO-1'
  assert.equal(taskKey(child, byId), 'DEMO-1')
  assert.equal(cardKey(child), 'T-37')
})
