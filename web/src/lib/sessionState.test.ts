// Run: node --test web/src/lib/sessionState.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cliLive, sessionIndicatorState, sessionVisualState as v, stateSummary } from './sessionState.ts'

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

test('cliLive: a CLI chat GigaCode wrote in the last 3 min, unless the harness itself runs it', () => {
  const at = 1_000_000
  assert.equal(cliLive({ origin: 'cli', status: 'idle', cliLiveAt: at }, at + 60_000), true)
  assert.equal(cliLive({ origin: 'cli', status: 'idle', cliLiveAt: at }, at + 180_000), false)
  assert.equal(cliLive({ origin: 'cli', status: 'running', cliLiveAt: at }, at), false)
  assert.equal(cliLive({ origin: null, status: 'idle', cliLiveAt: at }, at), false)
  assert.equal(cliLive({ origin: 'cli', status: 'idle', cliLiveAt: null }, at), false)
})
