// Run: node --test web/src/lib/agentsBoard.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agentRows, agentStep, agentTaskKey, agentWorkTitle, archivable, countCats, groupRows, inFilter, resultLabel, reviewSources, rowMatches, searchRank } from './agentsBoard.ts'
import { sessionVisualState } from './sessionState.ts'
import type { Message, Notification, Session, Task } from '../types'

const s = (id: string, extra: Partial<Session> = {}) =>
  ({ id, parentId: null, kind: 'chat', title: id, cwd: 'C:\\p', branch: null, model: null, createdAt: 1, lastActivityAt: 1, status: 'idle', queued: 0, ...extra }) as Session
const rows = (all: Session[], archive = false) => agentRows(all, sessionVisualState, archive)

test('queued workers do not inflate the running count on a failed team', () => {
  const [team] = rows([s('a'), s('failed', { parentId: 'a', status: 'failed' }),
    s('active', { parentId: 'a', status: 'running' }), s('pending', { parentId: 'a', executionQueued: true }),
    s('waiting', { parentId: 'a', startWait: 2 })])
  assert.deepEqual([team.cat, team.busy, team.queued], ['fail', 1, 2])
})

test('a path cannot supply a missing word of a title, but remains searchable', () => {
  const list = rows([48, 49, 50].map(n => s('филиал ' + n, { cwd: '/temp/arch49' })))
  const fields = (item: Session) => [item.title]
  assert.deepEqual(list.filter(r => searchRank(r, 'филиал 49', fields)).map(r => r.s.id), ['филиал 49'])
  assert.equal(searchRank(list[0], 'arch49', fields)?.path, '/temp/arch49')
})

test('an external CLI task with a recorded subagent is visible without inventing a live process', () => {
  const parent = s('external', { origin: 'cli', externalSessionId: 'native' })
  const worker = s('virtual', { parentId: parent.id, virtual: true, cliRecorded: true, cliPending: true })
  const [active] = rows([parent, worker, s('old-cli', { origin: 'cli' })])
  assert.equal(active?.s.id, parent.id)
  assert.deepEqual(active?.kids.map(item => item.id), ['virtual'])
  assert.equal(active.busy, 0)
  assert.match(agentStep(worker, sessionVisualState(worker)), /CLI.*результат/)
  const [done] = rows([parent, { ...worker, cliPending: false, status: 'done' }])
  assert.equal(done?.s.id, parent.id)
  assert.equal(done?.cat, 'done')
  assert.equal(rows([parent, { ...worker, archived: true }]).length, 0)
})

test('one row per top-level chat; helpers fold in, virtual / system / untouched CLI history stay out', () => {
  const all = [
    s('a'), s('w1', { parentId: 'a', status: 'done' }), s('w2', { parentId: 'a', status: 'running' }),
    s('v', { parentId: 'a', virtual: true, status: 'done' }), s('sys', { system: true }),
    s('cli', { origin: 'cli' }), s('cli-run', { origin: 'cli', status: 'running' }), s('old', { archived: true }),
  ]
  const r = rows(all)
  assert.deepEqual(r.map((x) => x.s.id), ['a', 'cli-run'])
  assert.equal(r[0].kids.length, 3)
  assert.deepEqual(rows(all, true).map((x) => x.s.id), ['old'])
})

test('a chat whose turn is over while a helper (built-in or worker) still works counts as working, the helper named', () => {
  const r = rows([s('a'), s('v', { parentId: 'a', virtual: true, status: 'running', title: 'java-reviewer' })])
  assert.deepEqual([r[0].cat, r[0].who.id], ['run', 'v'])
  assert.equal(countCats(r).run, 1)
  assert.equal(rows([s('a'), s('v', { parentId: 'a', virtual: true, status: 'running', archived: true })])[0].cat, 'done', 'an archived helper does not count')
})

test('a chat whose turn is over while its background command runs counts as working, and is not archived in bulk', () => {
  const r = rows([s('a', { bgShells: ['m1'] })])
  assert.deepEqual([r[0].cat, r[0].who.id], ['run', 'a'])
  assert.equal(archivable(r[0], sessionVisualState), false)
  assert.equal(rows([s('a', { bgShells: [] })])[0].cat, 'done', 'the command ended: done again')
})

test('a worker whose parent is archived is a row of its own', () => {
  const r = rows([s('p', { archived: true }), s('w', { parentId: 'p' })])
  assert.deepEqual(r.map((x) => x.s.id), ['w'])
})

test('a helper waiting for the person lifts its parent into «Ждут вас»', () => {
  const all = [s('a', { status: 'running' }), s('w', { parentId: 'a', status: 'running', waitingFor: 'answer' })]
  const [r] = rows(all)
  assert.equal(r.cat, 'you')
  assert.equal(r.who.id, 'w')
  assert.ok(inFilter(r, 'you') && !inFilter(r, 'run'))
})

test('groups: urgent first; search spans the helpers', () => {
  const all = [
    s('ok', { lastActivityAt: 9, workspaceId: 'x' }), s('bad', { status: 'error', workspaceId: 'y' }),
    s('ask', { waitingFor: 'permission', workspaceId: 'x', lastActivityAt: 2 }),
    s('w', { parentId: 'ok', branch: 'feature/SOWA-7' }),
  ]
  const r = rows(all)
  const proj = (x: Session) => x.workspaceId ?? ''
  assert.deepEqual(groupRows(r, 'none', proj)[0].rows.map((x) => x.s.id), ['ask', 'bad', 'ok'])
  assert.deepEqual(groupRows(r, 'project', proj).map((g) => [g.label, g.rows.map((x) => x.s.id)]), [['x', ['ask', 'ok']], ['y', ['bad']]])
  assert.deepEqual(groupRows(r, 'status', proj).map((g) => g.label), ['Ждут вас', 'Ошибки', 'Без активности'])
  assert.deepEqual(countCats(r), { you: 1, fail: 1, run: 0, review: 0, done: 1 })
  const fields = (x: Session) => [x.title, x.branch]
  assert.deepEqual(r.filter((x) => rowMatches(x, 'sowa-7', fields)).map((x) => x.s.id), ['ok'])
  assert.equal(r.filter((x) => rowMatches(x, '  ', fields)).length, 3)
})

test('bulk archive takes only settled rows with nothing pending', () => {
  const all = [
    s('idle'), s('queued', { queued: 1 }), s('run', { status: 'running' }), s('closing', { turnClosing: true }),
    s('busy-kid'), s('k', { parentId: 'busy-kid', status: 'running' }), s('err', { status: 'error' }),
  ]
  assert.deepEqual(rows(all).filter((r) => archivable(r, sessionVisualState)).map((r) => r.s.id), ['idle'])
})

test('linked work and an explicit continuation share one primary row without double-counting children', () => {
  const all = [
    s('old', { status: 'error', taskId: 'task-1', continuedTo: 'next' } as Partial<Session>),
    s('next', { status: 'running', createdAt: 4 }),
    s('other', { taskId: 'task-1', status: 'done' }),
    s('child', { parentId: 'old', status: 'running', waitingFor: 'answer' }),
  ]
  const [work, extra] = agentRows(all, sessionVisualState, false, { preferred: new Map([['task-1', 'next']]) })
  assert.equal(extra, undefined)
  assert.equal(work.s.id, 'next')
  assert.equal(work.taskId, 'task-1')
  assert.deepEqual(work.kids.map((k) => k.id), ['child'])
  assert.deepEqual(work.related.map((k) => k.id).sort(), ['old', 'other'])
  assert.equal(work.who.id, 'child')
})

test('a continuation title alone cannot hide another chat from the same directory', () => {
  const all = [s('old', { title: 'Анализ', status: 'error', agent: 'mock' }), s('next', {
    title: 'Продолжение · Анализ', createdAt: 2, agent: 'mock',
  }), s('elsewhere', { title: 'Анализ', cwd: 'C:/other', agent: 'mock' })]
  assert.deepEqual(rows(all).map((r) => r.s.id).sort(), ['elsewhere', 'next', 'old'])
  all[1].continuityRootId = 'old'
  assert.deepEqual(rows(all).map((r) => r.s.id).sort(), ['elsewhere', 'old'])
})

test('a live helper error is surfaced and a queued helper makes archival unsafe', () => {
  const [work] = rows([s('a', { status: 'running' }), s('bad', { parentId: 'a', status: 'error' })])
  assert.equal(work.cat, 'fail')
  assert.equal(work.who.id, 'bad')
  const [queued] = rows([s('b'), s('q', { parentId: 'b', queued: 2 })])
  assert.equal(archivable(queued, sessionVisualState), false)
})

test('only an actual owner wait takes priority, and review is filterable', () => {
  const all = [s('a', {status: 'running'}), s('q', {parentId: 'a', status: 'running', waitingFor: 'permission', delegatedPermissionId: 'delegated'}),
    s('done', {taskId: 'work', status: 'done'})]
  const [active, ready] = agentRows(all, sessionVisualState, false, {reviewTasks: new Set(['work'])})
  assert.equal(active.cat, 'run')
  assert.equal(inFilter(active, 'review'), false)
  assert.equal(inFilter(ready, 'review'), true)
  assert.equal(inFilter(ready, 'done'), false)
  assert.equal(archivable(ready, sessionVisualState), false)
})

test('submitted and accepted tasks have separate groups regardless of unread reports', () => {
  const submitted = { id: 'a', status: 'in_progress', agentState: 'done' } as Task
  const accepted = { ...submitted, id: 'b', status: 'done' as const }
  const chats = [s('b', { taskId: 'b', status: 'done' }), s('a', { taskId: 'a', status: 'done' })]
  for (const read of [true, false]) {
    const notices = chats.map(c => ({ kind: 'done', sessionId: c.id, taskId: c.taskId, read } as Notification))
    const list = agentRows(chats, sessionVisualState, false, reviewSources([submitted, accepted], notices))
    assert.deepEqual(groupRows(list, 'status', () => '').map(g => [g.label, g.rows.map(r => r.s.id)]),
      [['На проверку', ['a']], ['Без активности', ['b']]])
    assert.deepEqual(countCats(list), { you: 0, fail: 0, run: 0, review: 1, done: 1 })
    assert.deepEqual(list.filter(r => inFilter(r, 'done')).map(r => r.s.id), ['b'])
    assert.deepEqual(list.filter(r => archivable(r, sessionVisualState)).map(r => r.s.id), ['b'])
  }
  assert.equal(resultLabel(submitted, 'done'), 'сдано на проверку')
  assert.equal(resultLabel(accepted, 'done'), 'задача принята')
  assert.equal(resultLabel(undefined, 'done'), 'агент завершил работу')
})

test('a chat without a task can still have an unread result; active workers take priority', () => {
  const sources = reviewSources([], [{ kind: 'done', sessionId: 'a', read: false } as Notification])
  const chat = s('a', { status: 'done' })
  assert.equal(agentRows([chat], sessionVisualState, false, sources)[0].cat, 'review')
  const worker = s('w', { parentId: 'a', waitingFor: 'answer', waitingForCoordinator: true })
  const [work] = agentRows([chat, worker], sessionVisualState, false, sources)
  assert.equal(work.cat, 'run')
  assert.deepEqual([work.busy, work.attention], [1, 0])
  assert.equal(agentStep(work.who, sessionVisualState(worker)), 'Ждёт координатора')
  const consent = { ...worker, waitingForCoordinator: false, pendingPlanQuestions: ['consent'] }
  assert.equal(agentStep(consent, sessionVisualState(consent)), 'Ждёт ответа')
  const sibling = s('independent', { parentId: 'a', status: 'running', lastEventKind: 'text_delta' })
  const [team] = rows([{ ...chat, status: 'error' }, worker, sibling])
  assert.deepEqual(team.kids.map(k => agentStep(k, sessionVisualState(k))).sort(), ['Ждёт координатора', 'Пишет ответ'])
  const [human] = rows([chat, { ...worker, waitingForCoordinator: false }])
  assert.deepEqual([human.cat, human.busy, human.attention], ['you', 0, 1])
})

test('a stale chat notice without taskId cannot put an accepted task back in review', () => {
  const chat = s('a', { taskId: 't', status: 'done' })
  const sources = reviewSources([{ id: 't', status: 'done', agentState: 'done' } as Task],
    [{ kind: 'done', sessionId: 'a', taskId: null, read: false } as Notification])
  assert.equal(agentRows([chat], sessionVisualState, false, sources)[0].cat, 'done')
})

test('agent context explains admission and current work without a transcript', () => {
  assert.equal(agentStep(s('q', { executionQueued: true }), 'queued', 'memory'), 'Ждёт свободной памяти')
  assert.match(agentStep(s('q', { startWait: 3 }), 'queued'), /3/)
  assert.equal(agentStep(s('r', { lastEventKind: 'text_delta' }), 'running'), 'Пишет ответ')
  assert.equal(agentStep(s('r', { lastEventKind: 'text_delta' }), 'idle'), '')
})

test('only show a cached running tool for its own turn', () => {
  const session = s('r', { status: 'running', turnCount: 2, lastEventKind: 'tool_running' })
  const last = { turn: 2, tool: { status: 'running', name: 'Read' } } as Message
  assert.equal(agentStep(session, 'running', undefined, last), 'Выполняет · Read')
  assert.doesNotMatch(agentStep(session, 'running', undefined, { ...last, turn: 1 }), /Read/)
})

test('a command title uses task context without repeating a tracker URL', () => {
  assert.equal(agentTaskKey('Продолжение · /full-task https://fixture.invalid/TASK-42 Проверить расчёт'), 'TASK-42')
  assert.equal(agentWorkTitle('/full-task https://fixture.invalid/TASK-42 Проверить расчёт'), 'Проверить расчёт')
  assert.equal(agentWorkTitle('/full-task https://fixture.invalid/tasks/all', {title:'Сверить тариф', key:'TASK-42'}), 'Сверить тариф')
  assert.equal(agentWorkTitle('/full-task https://fixture.invalid/tasks/all'), 'Задача без названия')
})

test('a blocked plan remains actionable even with stopped workers', () => {
  const plan = { id: 'plan', revision: 1, nodes: [{ id: 'step', goal: 'check', state: 'blocked' as const }] }
  const [row] = rows([s('lead', { orchestrationPlan: plan }), s('child', { parentId: 'lead', status: 'stopped' })])
  assert.ok(inFilter(row, 'blocked'))
  assert.equal(archivable(row, sessionVisualState), false)
})

test('two routed teams remain independent even when assigned the same tracker task', () => {
  const result = rows([s('a', { taskId: 't', routingId: 'one' }), s('b', { taskId: 't', routingId: 'two' })])
  assert.deepEqual(result.map(r => r.s.id), ['a', 'b'])
})
