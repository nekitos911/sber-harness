import test from 'node:test'
import assert from 'node:assert/strict'
import { boardScope, cardKey, expectedBinding, hidesOnDelete, inBoardScope, isImported, settleTask, taskKey, trackerReference } from './tasks.ts'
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

test('устаревшая отметка назначения не переносит отвязанную карточку в трекер', () => {
  const task = { id: 'T-1', trackerMine: true, source: null, externalId: 'DEMO-2' } as Task
  assert.equal(inBoardScope(task, 'mine'), false)
  assert.equal(inBoardScope(task, 'tracker'), false)
  assert.equal(inBoardScope(task, 'local'), true)
  assert.equal(inBoardScope({ ...task, source: 'tracker', externalId: null }, 'mine'), false)
})

test('запоздавшее сохранение и откат не возвращают старое название, связь или удалённую задачу', () => {
  const task = { id: 'T-1', title: 'Старая', source: 'tracker', externalId: 'DEMO-2' } as Task
  const changed = { ...task, title: 'Новая', source: null, externalId: null }
  const edit = { ...task, labels: ['метка'] }
  assert.deepEqual(expectedBinding(task), { expectedSource: 'tracker', expectedExternalId: 'DEMO-2' })
  assert.deepEqual(expectedBinding(changed), { expectedSource: null, expectedExternalId: null })
  assert.deepEqual(settleTask([task], task, edit), [edit])
  assert.deepEqual(settleTask([changed], task, edit), [changed])
  assert.deepEqual(settleTask([changed], edit, task), [changed])
  assert.deepEqual(settleTask([], task, edit), [])
})

test('ссылка из трекера не открывает первую попавшуюся локальную карточку с таким же ключом', () => {
  const local = { id: 'T-1', externalId: 'DEMO-1', source: null } as Task
  const imported = { ...local, id: 'T-2', source: 'tracker' }
  const other = { ...imported, id: 'T-3', source: 'other' }
  const all = [local, other, imported]
  assert.equal(trackerReference(all, 'tracker', 'DEMO-1'), imported)
  assert.equal(trackerReference(all, null, 'DEMO-1'), undefined)
  assert.equal(trackerReference([local], 'tracker', 'DEMO-1'), undefined)
})
