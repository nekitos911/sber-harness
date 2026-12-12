import assert from 'node:assert/strict'
import test from 'node:test'
import type { Notification, Session, Task } from '../types.ts'
import { inboxRequests, pendingCount, questionIdentity, settledAsk, unreadCount } from './pending.ts'

const ref = (sessionId: string, turn = 3) => ({ sessionId, questionId: 'limit', turn })

test('reading both missing reports keeps decisions until closed, continued or accepted', () => {
  const sessions = ['a', 'b'].map(id => chat(id, [], { status: 'idle', finishedAt: 10 }))
  const tasks = sessions.map(s => ({ id: s.id, assigneeSessionId: s.id, status: 'in_progress', agentState: 'waiting' } as Task))
  const notes = sessions.map(s => ({ id: s.id, sessionId: s.id, taskId: s.id, at: 10, read: true, kind: 'escalation', text: 'закончил ход без отчёта' } as Notification))
  assert.equal(unreadCount(notes, sessions), 0)
  assert.equal(pendingCount(sessions, tasks, notes), 2)
  assert.equal(pendingCount(sessions, tasks, notes, { a: 10 }), 1)
  assert.equal(pendingCount(sessions, tasks, [...notes, { ...notes[0], at: 11 }], { a: 10 }), 2)
  sessions[0].finishedAt = 12
  assert.equal(pendingCount(sessions, tasks, notes), 1)
  tasks[1].status = 'review'
  assert.equal(pendingCount(sessions, tasks, notes), 0)
})
const chat = (id: string, refs: NonNullable<Session['openQuestionRefs']>, extra: Partial<Session> = {}) => ({
  id, kind: 'chat', openQuestionRefs: refs, openQuestionCount: refs.length, ...extra,
} as Session)

test('one addressed question counts once, with separate questions for other sessions and turns', () => {
  const first = ref('worker')
  const second = ref('sibling')
  const later = ref('worker', 4)
  const parent = chat('parent', [first, second, later], { waitingFor: 'permission' })
  const worker = chat('worker', [first, later], { parentId: 'parent', waitingFor: 'answer' })
  const sibling = chat('sibling', [second], { parentId: 'parent', waitingFor: 'answer' })
  const sessions = [parent, worker, sibling]
  const model = inboxRequests(sessions)
  assert.equal(pendingCount(sessions, [], []), 4, 'three questions plus the independent permission')
  assert.equal(model.waiting.find(r => r.session.id === 'parent')?.other, true)
  assert.equal(model.waiting.find(r => r.session.id === 'parent')?.questionKeys?.size, 0)
  assert.deepEqual([...model.questionKeys.values()].map(row => row.session.id), ['worker', 'sibling', 'worker'])
})

test('a read question notification leaves the request pending until its source and mirror are settled', () => {
  const open = ref('worker')
  const parent = chat('parent', [open])
  const worker = chat('worker', [open], { parentId: 'parent', waitingFor: 'answer' })
  const note = { kind: 'question', read: true, sessionId: 'worker', questionId: 'limit', expectedTurn: 3 } as Notification
  assert.equal(settledAsk(note, [worker]), false)
  assert.equal(unreadCount([note], [worker]), 0)
  assert.equal(pendingCount([parent, worker], [], [note]), 1)
  const cleared = chat('worker', [], { parentId: 'parent' })
  assert.equal(settledAsk(note, [cleared]), true)
  assert.equal(pendingCount([chat('parent', []), cleared], [], [note]), 0)
})

test('a coordinator mirror remains actionable when the source has no waiting row', () => {
  const open = ref('technical')
  const parent = chat('parent', [open])
  const technical = chat('technical', [open], { parentId: 'parent', waitingFor: 'answer', pendingPlanQuestions: ['limit'] })
  const { waiting } = inboxRequests([technical, parent])
  assert.deepEqual(waiting.map(row => row.session.id), ['parent'])
  assert.equal(waiting[0].questionKeys?.has(questionIdentity(open)), true)
})

test('a worker asking its coordinator only enters the user inbox after escalation', () => {
  const worker = chat('worker', [ref('worker')], { parentId: 'owner', waitingFor: 'answer', waitingForCoordinator: true })
  assert.equal(pendingCount([worker], []), 0)
  assert.equal(pendingCount([{ ...worker, waitingForCoordinator: false }], []), 1)
})
