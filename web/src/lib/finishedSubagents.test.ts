import assert from 'node:assert/strict'
import test from 'node:test'
import type { Session } from '../types.ts'
import { canKeepWorker, selectChildren, splitSubagents } from './finishedSubagents.ts'

const child = (id: string, extra: Partial<Session> = {}) => ({ id, parentId: 'parent', kind: 'chat', status: 'done', ...extra } as Session)

test('a late draft or pending delivery protects the reviewer and its author, but not a finished sibling', () => {
  const chats = [child('author', { turnCount: 1 }), child('review', { parentId: 'author', turnCount: 2 }),
    child('sibling', { turnCount: 3, sidebarHidden: true })]
  const requested = chats.map(({ id, turnCount }) => ({ id, turnCount }))
  const local = { drafts: {}, jobs: [] }
  const expected = { keep: ['review', 'author'], children: [requested[2]] }
  assert.equal(selectChildren(chats, requested, local, new Set()).children.length, 3)
  assert.deepEqual(selectChildren(chats, requested, local, new Set(['review'])), expected)
  assert.deepEqual(selectChildren(chats, requested, { ...local, drafts: { review: 'draft' } }, new Set()), expected)
  const contents = { files: [{ path: '/draft/file', name: 'file', image: false }], reply: null, pasteIds: {} }
  assert.deepEqual(selectChildren(chats, requested, { ...local, draftContents: { review: contents } }, new Set()), expected)
  chats[1].turnCount++
  assert.deepEqual(selectChildren(chats, requested, local, new Set()).children, [requested[2]])
})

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
