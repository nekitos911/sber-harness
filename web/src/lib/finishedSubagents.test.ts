import assert from 'node:assert/strict'
import test from 'node:test'
import type { Session } from '../types.ts'
import { canKeepWorker, splitSubagents } from './finishedSubagents.ts'

const child = (id: string, extra: Partial<Session> = {}) => ({ id, parentId: 'parent', kind: 'chat', status: 'done', ...extra } as Session)

test('only assigned workers with server support can be kept, even without a task id', () => {
  const worker = child('worker', { role: 'worker', workerKeepOpen: false, persistent: true })
  assert.ok(canKeepWorker(worker))
  assert.ok(canKeepWorker({ ...worker, role: 'reviewer', workerAutoClosed: true }))
  for (const patch of [{ workerKeepOpen: undefined }, { parentId: null }, { role: 'subagent' }, { role: 'coordinator' },
    { virtual: true }, { archived: true }, { system: true }, { origin: 'cli' }, { kind: 'terminal' },
    { continuedTo: 'next' }, { continuityRootId: 'original' }] as Partial<Session>[]) {
    assert.equal(canKeepWorker({ ...worker, ...patch }), false)
  }
})

test('kept, counting down and locally protected workers stay in the visible group until hidden', () => {
  const rows = [child('keep', { workerKeepOpen: true }), child('timer', { workerClosesAt: 123 }),
    child('draft', { workerAutoClosed: true, sidebarHidden: true })]
  assert.deepEqual(splitSubagents(rows, new Map(), false), { active: rows, finished: [] })
})

test('finished workers fold while failures, independent chats and persistent workers stay visible', () => {
  const done = child('done')
  const active = [
    child('failed', { status: 'failed' }),
    child('persistent', { persistent: true }),
    child('independent', { parentId: null }),
    child('waiting', { openQuestionCount: 1 }),
  ]
  assert.deepEqual(splitSubagents([done, ...active], new Map(), false), { active, finished: [done] })
})

test('a finished parent remains visible when a nested worker needs attention', () => {
  const done = child('done')
  const nested = child('nested', { parentId: done.id, waitingFor: 'permission' })
  assert.deepEqual(splitSubagents([done], new Map([[done.id, [nested]]]), false), { active: [done], finished: [] })
})
