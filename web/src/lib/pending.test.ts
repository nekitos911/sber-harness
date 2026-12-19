import assert from 'node:assert/strict'
import test from 'node:test'
import type { Notification, Session, Task } from '../types.ts'
import { inboxRequests, pendingCount, questionIdentity, settledAsk, sidebarAttention, unreadCount } from './pending.ts'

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

test('a deferred decision survives work and dismissal, with exactly one address after escalation', () => {
  const worker = chat('child', [ref('child')], { parentId: 'owner', deferredQuestionCount: 1, dismissedAt: 60, lastActivityAt: 55 })
  for (const status of ['running', 'idle'] as const) {
    const sessions = [{ ...worker, status }]
    assert.equal(pendingCount(sessions, []), 1)
    assert.deepEqual(sidebarAttention(sessions, [], [], {}, 80).map(s => s.id), ['child'])
  }
  const owner = chat('owner', [ref('child')])
  const mixed = { ...worker, waitingFor: 'answer' as const, waitingForCoordinator: true, openQuestionCount: 2,
    openQuestionRefs: [ref('child'), { ...ref('child', 8), coordinatorOnly: true }] }
  assert.equal(pendingCount([mixed], []), 1)
  assert.deepEqual([...inboxRequests([mixed]).questionKeys.keys()], [questionIdentity(ref('child'))])
  const escalated = { ...worker, status: 'idle' as const, waitingFor: 'answer' as const, pendingPlanQuestions: ['limit'], dismissedAt: null }
  for (const sessions of [[owner, escalated], [escalated, owner]]) {
    assert.equal(pendingCount(sessions, []), 1)
    assert.deepEqual(sidebarAttention(sessions, [], [], {}, 80).map(s => s.id), ['owner'])
  }
})

test('failed checks and requested changes remain current after the process has exited', () => {
  const worker = chat('agent', [], { status: 'done', finishedAt: 80, lastActivityAt: 80 })
  const note = { id: 'notice', kind: 'failed', taskId: 't', sessionId: 'agent', at: 78, read: false } as Notification
  for (const failed of [{ checks: { state: 'failed', workerSessionId: worker.id } },
    { review: { state: 'changes_requested', workerSessionId: worker.id } }]) {
    const task = { id: 't', assigneeSessionId: worker.id, status: 'in_progress', ...failed } as Task
    assert.deepEqual(sidebarAttention([worker], [task], [note], {}, 90), [worker])
    assert.deepEqual(sidebarAttention([worker], [{ ...task, assigneeSessionId: 'new' }], [note], {}, 90), [])
    const old = { ...note, kind: 'escalation' as const, text: 'Повторный запуск', at: 40 }
    const messages = [old, { ...note, read: true }]
    assert.deepEqual(sidebarAttention([worker], [task], messages, {}, 90), [])
    assert.equal(pendingCount([worker], [task], messages), 0)
  }
})

test('sidebar lists the person who can answer once and leaves coordination and delegated permissions to the team', () => {
  const person = chat('person', [ref('person')], { parentId: 'owner', waitingFor: 'answer' })
  const owner = chat('owner', [ref('person')])
  const rows = [
    owner, person,
    chat('team', [ref('team')], { parentId: 'owner', waitingFor: 'answer', waitingForCoordinator: true }),
    chat('delegated', [], { parentId: 'owner', waitingFor: 'permission', delegatedPermissionId: 'ask-1' }),
    chat('auth', [], { waitingFor: 'auth' }),
    chat('permission', [], { waitingFor: 'permission' }),
    chat('auto', [], { status: 'error', startRetryAt: 300, lastActivityAt: 180 }),
    chat('failed', [], { status: 'error', lastActivityAt: 185 }),
    chat('verified', [], { status: 'error', lastActivityAt: 185, dismissedAt: 190 }),
    chat('unknown', [], { status: 'idle', startBlocked: 'reconciliation', lastActivityAt: 180 }),
  ]
  assert.deepEqual(sidebarAttention(rows, [], [], {}, 200).map(s => s.id), ['person', 'auth', 'permission', 'failed', 'unknown'])
  const assigned = { ...person, pendingPlanQuestions: ['limit'] }
  assert.deepEqual(sidebarAttention([owner, assigned], [], [], {}, 200).map(s => s.id), ['owner'])
  assert.deepEqual(sidebarAttention([assigned], [], [], {}, 200).map(s => s.id), ['person'])
  const partial = { ...person, openQuestionRefs: [] }
  assert.deepEqual(sidebarAttention([partial], [], [], {}, 200).map(s => s.id), ['person'])
  assert.equal(pendingCount([partial], []), 1)
})

test('old acknowledged interruptions do not reappear unless actual queued work needs a decision', () => {
  const blocked = chat('blocked', [], { status: 'idle', startBlocked: 'reconciliation', lastActivityAt: 80 })
  const seen = { ...blocked, dismissedAt: 81 }
  const current = 86400100
  assert.deepEqual(sidebarAttention([blocked], [], [], {}, current), [])
  assert.deepEqual(sidebarAttention([seen], [], [], {}, 90), [])
  assert.equal(sidebarAttention([{ ...seen, queued: 1 }], [], [], {}, current).length, 1)
  const failed = { ...blocked, startBlocked: null, status: 'error' as const, startRetryAt: 81 }
  assert.equal(sidebarAttention([failed], [], [], {}, 100).length, 1)
})

test('a chat warning alone needs no user action, but real requests, holds and queues do', () => {
  const notice = chat('notice', [], { status: 'error', lastActivityAt: 50, finishedAt: 50,
    interrupted: { at: 50, reason: 'unknown_result', lastActivity: 'run_shell_command', noticeOnly: true } })
  const pr = { ...notice, id: 'pr', interrupted: { ...notice.interrupted!, lastActivity: 'git_create_pull_request' } }
  const rows = [notice, pr, { ...notice, id: 'queued', queued: 1 },
    { ...notice, id: 'blocked', startBlocked: 'reconciliation' as const },
    { ...notice, id: 'permission', waitingFor: 'permission' as const },
    { ...notice, id: 'legacy', interrupted: { ...notice.interrupted!, noticeOnly: undefined } }]
  assert.deepEqual(sidebarAttention(rows, [], [], {}, 80).map(s => s.id), ['queued', 'blocked', 'permission', 'legacy'])
  const note = { id: 'decision', sessionId: 'notice', kind: 'escalation', at: 60, text: 'Нужно решение', read: false } as Notification
  assert.deepEqual(sidebarAttention([notice], [], [note], {}, 80), [notice])
})

test('old reports, accepted tasks and closed escalations leave the sidebar while real reviews remain', () => {
  const sessions = ['child', 'review', 'done', 'closed', 'stale', 'new', 'pr'].map(id =>
    chat(id, [], { parentId: 'owner', status: 'done', lastActivityAt: 50, finishedAt: 50, report: { status: 'done', summary: 'ok', at: 50 } }))
  const notes = sessions.map(s => ({ id: s.id, sessionId: s.id, at: 50, taskId: s.id === 'child' ? null : s.id,
    kind: ['child', 'review'].includes(s.id) ? 'done' : 'escalation', read: false, text: 'закончил ход без отчёта' } as Notification))
  const tasks = sessions.slice(1).map(s => ({ id: s.id, assigneeSessionId: s.id, status: s.id === 'done' ? 'done' : 'in_progress',
    agentState: s.id === 'review' ? 'done' : 'waiting', ...(s.id === 'pr' && { pr: { state: 'open' } }) } as Task))
  notes.find(n => n.id === 'stale')!.at = 40
  assert.deepEqual(sidebarAttention(sessions, tasks, notes, { closed: 50 }, 70).map(s => s.id), ['review', 'new'])
  const staleNotice = { ...notes[2], text: 'Не удалось прочитать результат' }
  assert.equal(pendingCount(sessions, tasks, [...notes, staleNotice], { closed: 50 }), 2)
  assert.ok(notes.every(n => !n.read))
})
