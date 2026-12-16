// Run: node --test web/src/lib/sessionState.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cliLive, sessionIndicatorState, sessionVisualState as v, teamProgress, stateSummary } from './sessionState.ts'

test('priority: waiting answer beats stalled beats starting beats running', () => {
  assert.equal(v({ kind: 'chat', status: 'running', waitingFor: 'answer', stalled: true }), 'waiting_answer')
  assert.equal(v({ kind: 'chat', status: 'running', waitingFor: 'permission', stalled: true }), 'waiting_permission')
  assert.equal(v({ kind: 'chat', status: 'running', stalled: true, phase: 'starting' }), 'stalled')
  assert.equal(v({ kind: 'chat', status: 'running', phase: 'auth' }), 'auth')
  assert.equal(v({ kind: 'chat', status: 'running', phase: 'starting' }), 'starting')
  assert.equal(v({ kind: 'chat', status: 'running' }), 'running')
  assert.equal(v({ kind: 'chat', status: 'idle', interrupted: { at: 1 } as never }), 'interrupted')
  assert.equal(v({ kind: 'chat', status: 'running', interrupted: { at: 1 } as never }), 'running') // resumed
  assert.equal(v({ kind: 'chat', status: 'failed' }), 'error')
  assert.equal(v({ kind: 'chat', status: 'idle', stalled: true }), 'idle') // stalled only means something while running
  assert.equal(v({ kind: 'terminal', status: 'idle' }), 'terminal')
})

test('summary: attention first, plurals, calm states and terminals not counted', () => {
  const s = stateSummary([
    { kind: 'chat', status: 'running' }, { kind: 'chat', status: 'running', phase: 'starting' },
    { kind: 'chat', status: 'error' }, { kind: 'chat', status: 'failed' }, { kind: 'chat', status: 'running', waitingFor: 'answer' },
    { kind: 'chat', status: 'idle' }, { kind: 'terminal', status: 'running' },
  ])
  assert.deepEqual(s.map((x) => x.text), ['1 ждёт ответа', '2 ошибки', '2 работают'])
})

test('one visible status prioritizes addressed questions, permissions and errors over background work', () => {
  assert.equal(sessionIndicatorState({ kind: 'chat', status: 'running', openQuestionCount: 1 }, true), 'waiting_answer')
  assert.equal(sessionIndicatorState({ kind: 'chat', status: 'running', waitingFor: 'permission', openQuestionCount: 1 }, true), 'waiting_permission')
  assert.equal(sessionIndicatorState({ kind: 'chat', status: 'failed' }, true), 'error')
  assert.equal(sessionIndicatorState({ kind: 'chat', status: 'running' }, true), 'running')
  assert.equal(sessionIndicatorState({ kind: 'chat', status: 'idle' }, true), 'kids')
})

test('external CLI ownership depends on the native ID and origin', () => {
  assert.equal(cliLive({ origin: 'cli', externalSessionId: 'native-id' }), true)
  assert.equal(cliLive({ origin: null, externalSessionId: 'native-id' }), false)
  assert.equal(cliLive({ origin: 'cli', externalSessionId: null }), false)
})

test('a replaced attempt does not keep a successful team in an error state', () => {
  const summary = teamProgress([
    { id: 'old', status: 'failed', plan: { planId: 'p', nodeId: 'n', attemptId: 'first', revision: 1, access: 'write' } },
    { id: 'new', status: 'done', plan: { planId: 'p', nodeId: 'n', attemptId: 'second', revision: 2, access: 'write' } },
  ], { id: 'p', revision: 2, nodes: [{ id: 'n', state: 'accepted', sessionId: 'new', goal: 'report' }] })
  assert.equal(summary.issue, '')
  assert.equal(summary.accepted, 1)
})

test('three stopped workers, retained output and a failed report accept zero plan nodes', () => {
  const progress = teamProgress([
    { status: 'stopped' },
    { status: 'stopped', report: { status: 'stopped', summary: 'Правки сохранены', at: 1 } },
    { status: 'stopped', report: { status: 'failed', summary: 'Ошибка', at: 1 } },
  ], { id: 'plan', revision: 1, nodes: [
    { id: 'a', goal: 'a', state: 'cancelled' }, { id: 'b', goal: 'b', state: 'blocked' }, { id: 'c', goal: 'c', state: 'failed' },
  ] })
  assert.deepEqual([progress.stopped, progress.failed, progress.blocked, progress.reported, progress.accepted], [3, 1, 1, 0, 0])
  assert.equal(progress.issue, 'Заблокировано узлов: 1 · Ошибки узлов: 1 · Исполнителей с ошибкой: 1')
  assert.equal(teamProgress([{ status: 'done' }]).summary, '')
})
