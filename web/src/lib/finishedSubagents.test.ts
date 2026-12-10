import assert from 'node:assert/strict'
import test from 'node:test'
import type { Session } from '../types.ts'
import { splitSubagents } from './finishedSubagents.ts'

const child = (id: string, extra: Partial<Session> = {}) => ({ id, parentId: 'parent', kind: 'chat', status: 'done', ...extra } as Session)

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
