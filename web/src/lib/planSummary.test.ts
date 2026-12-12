import test from 'node:test'
import assert from 'node:assert/strict'
import type { Session, SessionPlan } from '../types'
import { groupPlanNodes } from './planProgress.ts'
import { openPlanItems, planAlert, planSummary } from './planSummary.ts'

test('кнопка плана различает вопросы, сбои и неизвестный статус', () => {
  assert.equal(planAlert('attention'), 'ask')
  assert.equal(planAlert('failed'), 'error')
  assert.equal(planAlert('unknown'), 'unknown')
  for (const key of ['running', 'accepted', 'pending', 'dependency', 'slot', 'cancelled'] as const) {
    assert.equal(planAlert(key), undefined)
  }
})

const plan: SessionPlan = { id: 'team', revision: 1, nodes: [
  { id: 'a', goal: 'API', state: 'running', sessionId: 's' },
  { id: 'b', goal: 'UI', state: 'accepted' },
  { id: 'c', goal: 'Docs', state: 'cancelled' },
  { id: 'd', goal: 'Tests', state: 'pending', waitReason: 'dependency' },
] }
const sessions = [{ id: 's', status: 'running', pid: 123 }] as Session[]

test('only confirmed work gets a current title, native items do not change team totals', () => {
  const groups = groupPlanNodes(plan, sessions, undefined, true)
  assert.deepEqual(planSummary(groups, 7, true, null), {
    progress: 'Принято 1 из 4', remaining: 2, status: 'В работе 1', current: 'API',
  })
})

test('disconnected workers are not presented as running', () => {
  const result = planSummary(groupPlanNodes(plan, sessions, undefined, false), 0, false, null)
  assert.equal(result.current, undefined)
  assert.match(result.status, /Нет связи/)
  assert.doesNotMatch(result.status, /В работе/)
})

test('unknown acceptance and clarification still need attention', () => {
  const changed: SessionPlan = { ...plan, nodes: [
    { ...plan.nodes[1], unknown: true },
    { ...plan.nodes[3], waitReason: 'clarification' },
  ] }
  const result = planSummary(groupPlanNodes(changed, [], undefined, true), 0, true, null)
  assert.equal(result.progress, 'Принято 0 из 2')
  assert.equal(result.status, 'Требуют внимания 2')
  assert.equal(result.remaining, 2)
})

test('native plan preserves repeated and long entries without inferring an active step', () => {
  const items = openPlanItems([' ', ' A ', 'A', ...Array(150).fill('B'), 'token=secret ghp_abcdefghijklmnopqrstuvwxyz'])
  assert.equal(items.length, 153)
  assert.deepEqual(items.slice(0, 2), [{ index: 1, text: 'A' }, { index: 2, text: 'A' }])
  assert.doesNotMatch(items.at(-1)!.text, /secret|ghp_/)
  assert.equal(planSummary([], items.length, true, null).progress, 'Осталось 153')
  assert.equal(planSummary([], items.length, true, null).current, undefined)
  assert.deepEqual(openPlanItems(), [])
})
