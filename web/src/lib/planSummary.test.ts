import test from 'node:test'
import assert from 'node:assert/strict'
import type { Message, Session, SessionPlan } from '../types'
import { groupPlanNodes } from './planProgress.ts'
import { nativePlan, openPlanItems, planAlert, planSummary } from './planSummary.ts'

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

test('сводка показывает непройденные проверки отдельно от приёмки отчётов', () => {
  const report: SessionPlan = { ...plan, nodes: [
    { id: 'a', goal: 'Report', state: 'accepted', mcpRequirements: [
      { server: 'test', state: 'reported', verdict: 'failed' }, { server: 'second', state: 'reported', verdict: 'failed' },
    ] },
    { id: 'b', goal: 'Review', state: 'accepted' },
  ] }
  const summary = planSummary(groupPlanNodes(report, [], undefined, true), 0, true, 1)
  assert.equal(summary.progress, 'Принято 2 из 2')
  assert.match(summary.status, /Не пройдены проверки · 2/)
  assert.equal(summary.remaining, 0)
})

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

const published: NonNullable<Session['planProgress']> = {
  revision: 2, turn: 4, updatedAt: 123,
  steps: [
    { text: 'Проверить список', status: 'completed' },
    { text: 'Проверить список', status: 'pending' },
    { text: 'Сверить ' + 'результаты'.repeat(65), status: 'in_progress' },
    { text: 'Изменить формат', status: 'cancelled' },
  ],
}
const chat = { status: 'running', turnCount: 4, planOpen: ['Устаревший фрагмент'], planProgress: published } as Session

test('native counts only completed steps, preserving the full ordered list, including repeats and cancellations', () => {
  const view = nativePlan(chat, true)!
  assert.deepEqual(view.items.map(item => item.text), published.steps.map(step => step.text))
  assert.deepEqual(view.items.map(item => item.status), ['completed', 'pending', 'in_progress', 'cancelled'])
  assert.equal(view.progress, 'Готово 1 из 4')
  assert.equal(view.revision, 2)
  assert.equal(view.current, published.steps[2].text)
  assert.equal(view.remaining, 2)
})

test('a status update at the same revision moves the current marker, and a closed plan wins over stale open text', () => {
  const steps = published.steps.map(step => ({ ...step }))
  steps[1].status = 'in_progress'
  steps[2].status = 'completed'
  const updated = { ...chat, planProgress: { ...published, steps } }
  assert.equal(nativePlan(updated, true)?.current, steps[1].text)
  assert.equal(nativePlan(updated, true)?.progress, 'Готово 2 из 4')
  steps[1].status = 'cancelled'
  assert.equal(nativePlan(updated, true), null)
  assert.equal(nativePlan({ ...chat, planProgress: { ...published, steps: [] } }, true), null)
})

test('completed team results and an unfinished personal checklist keep separate counts', () => {
  const team: SessionPlan = { id: 'team', revision: 1, settledAt: 2, nodes: ['a', 'b', 'c'].map(id =>
    ({ id, goal: id, state: 'accepted' })) }
  const owner = { ...chat, status: 'idle', orchestrationPlan: team, incompleteReason: 'plan_incomplete', incompleteTurn: 4,
    planProgress: { ...published, steps: team.nodes.map(n => ({ text: n.id, status: 'pending' })) } } as Session
  const personal = nativePlan(owner, true)!
  assert.equal(personal.alongsideTeam, true)
  assert.equal(personal.progress, 'Осталось 3')
  assert.equal(personal.items.length, 3)
  assert.equal(planSummary(groupPlanNodes(team, [], undefined, true), personal.remaining, true, team.settledAt).progress, 'Принято 3 из 3')
})

test('a later answer can put an accepted team first but never completes the personal checklist', () => {
  const team: SessionPlan = { owner: 'lead', id: 'team', revision: 1, settledAt: 200, nodes: ['a', 'b'].map(id =>
    ({ id, goal: id, state: 'accepted' })) }
  const plan = { ...published, steps: published.steps.slice(0, 3), needsReview: true }
  const owner = { ...chat, id: team.owner, turnCount: 6, status: 'idle', orchestrationPlan: team, planProgress: plan,
    lastAcpTurn: { turn: 6, stopReason: 'end_turn', toolCalls: 0 } } as Session
  const question = { kind: 'question', id: 'q', at: 150, turn: 5, question: {
    text: 'Ждать оба отчёта?', answered: true, answeredBy: 'user', answerDelivery: 'completed',
  } } as Message
  const answer = { kind: 'user', from: 'user', answerTo: 'q', turn: 6, at: 210, text: 'Подведи итоги.' } as Message
  const result = { kind: 'assistant', turn: 6, at: 220, text: 'Два вывода по отчётам.' } as Message
  const log = [question, answer, result]
  const view = nativePlan(owner, true, log)!
  assert.equal(view.alongsideTeam, true)
  assert.equal(view.historical, true)
  assert.equal(view.remaining, 2)
  assert.equal(view.current, undefined)
  assert.deepEqual(view.items.map(item => item.status), ['completed', 'pending', 'open'])
  assert.match(view.notice, /Без подтверждения 2 шага/)
  assert.doesNotMatch(view.progress, /Готово|3 из 3|1 из 3/)
  assert.equal(nativePlan({ ...owner, incompleteTurn: 6, incompleteReason: 'plan_review' }, true, log)?.historical, true)
  assert.equal(nativePlan(owner, false, log)?.historical, false)
  const delayed = { ...owner, planProgress: { ...plan, turn: 1, updatedAt: 205 } }
  const waiting = { ...question, turn: 1, question: { ...question.question!, source: 'harness' } }
  const delayedLog = [waiting, { ...answer, turn: 2 }, result]
  const delayedView = nativePlan(delayed, true, delayedLog)!
  assert.equal(delayedView.historical, true)
  assert.equal(delayedView.remaining, 2)
  assert.equal(nativePlan(delayed, true, [{ ...waiting, turn: 2 }, answer, result])?.historical, false)
  assert.equal(nativePlan(delayed, true, [waiting, { ...answer, at: 204 }, result])?.historical, false)
  assert.equal(nativePlan(delayed, true, [waiting, { ...answer, text: 'Уточни срок.' }, result])?.historical, false)
  for (const history of [[], [question, answer], [answer, result], [...log, { ...answer, answerTo: undefined, at: 230 }, result],
    [question, answer, { ...result, text: 'Какие данные уточнить?' }],
    [question, answer, { ...result, text: 'Уточните, нужно ли дополнить итог.' }],
    [question, answer, { ...result, text: 'Жду вашего подтверждения.' }],
    [question, { ...answer, text: 'Уточни дату второго отчёта.' }, result],
    [question, answer, { ...result, at: 190 }],
    [{ ...question, question: { ...question.question!, resolved: 'skipped' } }, answer, result],
    [{ ...question, question: { ...question.question!, answerDelivery: 'unknown_delivery' as const } }, answer, result]]) {
    assert.equal(nativePlan(owner, true, history)?.count, 'Нужна сверка')
  }
  for (const patch of [
    { queued: 1 }, { openQuestionCount: 1 }, { waitingFor: 'answer' }, { turnClosing: true }, { status: 'running' },
    { planProgress: { ...plan, updatedAt: 201 } }, { lastAcpTurn: { ...owner.lastAcpTurn, stopReason: 'max_tokens' } },
    { orchestrationPlan: { ...team, nodes: [{ ...team.nodes[0], unknown: true }] } },
    { orchestrationPlan: { ...team, nodes: [{ ...team.nodes[0], waitReason: 'clarification' }] } },
    { orchestrationPlan: { ...team, nodes: [{ ...team.nodes[0], mcpRequirements: [{ verdict: 'failed' }] }] } },
  ]) assert.equal(nativePlan({ ...owner, ...patch } as Session, true, log)?.historical, false)
})

test('unconfirmed plans retain their entries without claiming work in progress', () => {
  const pending = { ...chat, planProgress: { ...published, needsReview: true } }
  assert.match(nativePlan(pending, true)!.notice, /после уточнения/)
  assert.equal(nativePlan(pending, true)!.count, 'Нужна сверка')
  const latest = nativePlan({ ...pending, status: 'idle', incompleteTurn: 4, incompleteReason: 'plan_review' }, true)!
  assert.equal(latest.count, '1 из 4')
  assert.equal(latest.current, undefined)
  assert.equal(latest.remaining, 2)
  assert.match(latest.notice, /после уточнения/)
  assert.match(nativePlan(pending, true)!.progress, /^Было готово/)
  for (const view of [nativePlan(pending, true), nativePlan(chat, false), nativePlan({ ...chat, status: 'stopped' }, true),
    nativePlan({ ...chat, turnClosing: true }, true), nativePlan({ ...chat, waitingFor: 'answer' }, true)]) {
    assert.equal(view?.current, undefined)
    assert.equal(view?.items.length, 4)
    assert.ok(view?.items.every(step => step.status !== 'in_progress'))
  }
})

test('legacy plans show only the known remainder and both representations mask secrets', () => {
  const legacy = nativePlan({ ...chat, planProgress: undefined, planOpen: ['A', 'A', 'token=secret'] }, true)!
  assert.equal(legacy.progress, 'Осталось 3')
  assert.equal(legacy.current, undefined)
  assert.ok(legacy.items.every(step => step.status === 'open'))
  assert.doesNotMatch(JSON.stringify(legacy), /secret/)
  const view = nativePlan({ ...chat, planProgress: { ...published, revision: 1, steps: [
    { text: 'Проверить token=secret и ghp_abcdefghijklmnopqrstuvwxyz', status: 'in_progress' },
  ] } }, true)!
  assert.doesNotMatch(JSON.stringify(view), /secret|ghp_/)
  assert.equal(view.revision, undefined)
})

test('a legacy remainder marked for review stays a remainder until the agent publishes its own steps', () => {
  const steps = [{ text: 'Проверить фильтр', status: 'pending' as const }]
  const legacy = { ...published, steps, needsReview: true, legacy: true, revision: 1 }
  const view = nativePlan({ ...chat, planProgress: legacy }, true)!
  assert.equal(view.count, 'Осталось 1')
  assert.equal(view.progress, 'Осталось 1')
  assert.match(view.notice, /после уточнения/)
  assert.equal(view.items[0].status, 'open')
  const confirmed = nativePlan({ ...chat, planProgress: { ...published, steps } }, true)!
  assert.equal(confirmed.progress, 'Готово 0 из 1')
  assert.equal(confirmed.notice, '')
})
