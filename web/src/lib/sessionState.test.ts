// Run: node --test web/src/lib/sessionState.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { answerWaitLabel, changeReviewLabel, cliLive, failedReviewReason, missingReply, sessionIndicatorState, sessionVisualState as v, teamProgress, stateSummary, STATE_LABEL, workflowStage } from './sessionState.ts'

test('a failed independent review shows its stored reason even when the previous receipt was delivery only', () => {
  const session = { independentReview: true, status: 'failed', report: { status: 'failed', at: 1, summary: 'Снимок устарел.\n\nТекст ревью' } } as const
  assert.equal(failedReviewReason(session), 'Снимок устарел.')
  assert.equal(failedReviewReason({ ...session, report: { ...session.report, reason: 'Поменялся индекс.' } }), 'Поменялся индекс.')
  assert.equal(failedReviewReason({ ...session, independentReview: false }), null)
  assert.equal(failedReviewReason({ ...session, status: 'running' }), null)
})

test('review does not imply final verification or override outstanding issues', () => {
  const workflow = { phase: 'implementing', profile: 'STRICT', required: 3, verified: 0, revision: 1, reviewRequired: true } as const
  const reviewProgress = { required: 2, models: ['A'] }
  assert.equal(workflowStage({ ...workflow, reviewProgress }), 'Реализация')
  reviewProgress.models.push('B')
  assert.equal(workflowStage({ ...workflow, reviewProgress }), 'Ревью пройдено · ожидается проверка')
  assert.equal(workflowStage({ ...workflow, reviewProgress, openIssues: 1 }), 'Исправление замечаний')
})

test('only an active coordination question pauses the worker in chat', () => {
  const waiting = { waitingFor: 'answer', waitingForCoordinator: true } as const
  assert.equal(answerWaitLabel(waiting, false), 'На паузе · ждёт ответа координатора')
  assert.equal(answerWaitLabel(waiting), 'Ждёт координатора')
  assert.equal(answerWaitLabel({ ...waiting, waitingFor: 'permission' }), '')
  assert.equal(answerWaitLabel({ ...waiting, waitingFor: null }), '')
  assert.equal(answerWaitLabel({ waitingFor: 'answer' }, false), 'Ждёт ответа')
})

test('only an observed review of this turn shows up, and a report is not an approval', () => {
  const review = { turn: 2, state: 'reported', at: 1, reviewerId: 'w' } as const
  assert.equal(changeReviewLabel({ turnCount: 2 }), null)
  assert.equal(changeReviewLabel({ turnCount: 3, changeReview: review }), null)
  assert.equal(changeReviewLabel({ turnCount: 2, changeReview: review }), 'Получен отчёт ревью')
  assert.equal(changeReviewLabel({ turnCount: 2, changeReview: { ...review, state: 'failed' } }), 'Ревью не завершено')
  assert.equal(changeReviewLabel({ turnCount: 2, changeReview: { ...review, state: 'not_needed' } }), 'Ревью не требуется')
})

test('a missing report stays visible only on the failed turn, before the next send', () => {
  const chat = { kind: 'chat', status: 'idle', turnCount: 2, incompleteTurn: 2, incompleteReason: 'file_arguments' } as const
  assert.equal(v(chat), 'error')
  assert.equal(missingReply(chat), 'file_arguments')
  assert.equal(missingReply({ ...chat, turnCount: 3 }), undefined)
  assert.equal(missingReply({ ...chat, waitingFor: 'answer' }), undefined)
  assert.equal(missingReply({ ...chat, status: 'running' }), undefined)
  assert.equal(missingReply({ ...chat, executionQueued: true }), undefined)
  assert.equal(missingReply({ ...chat, incompleteReason: undefined }), undefined)
})

test('only an explicitly unfinished personal plan is a warning on the current idle turn', () => {
  const chat = { kind: 'chat', status: 'idle', turnCount: 4, incompleteTurn: 4, incompleteReason: 'plan_incomplete' } as const
  assert.equal(v(chat), 'plan_incomplete')
  assert.equal(sessionIndicatorState(chat), 'plan_incomplete')
  assert.equal(missingReply(chat), undefined)
  assert.equal(v({ ...chat, incompleteReason: undefined }), 'error')
  assert.equal(v({ ...chat, incompleteReason: 'tool_error' }), 'error')
  assert.equal(v({ ...chat, status: 'failed' }), 'error')
  assert.equal(v({ ...chat, interrupted: { reason: 'unknown_result' } as never }), 'interrupted')
  assert.equal(v({ ...chat, waitingFor: 'permission' }), 'waiting_permission')
  assert.equal(v({ ...chat, deferredQuestionCount: 1 }), 'waiting_answer')
  assert.equal(sessionIndicatorState({ ...chat, openQuestionCount: 1 }), 'waiting_answer')
  assert.equal(sessionIndicatorState({ ...chat, workerLiveness: { state: 'lost', reason: 'gone', attemptId: 'a' } }), 'interrupted')
  assert.equal(v({ ...chat, turnCount: 5 }), 'idle')
})

test('a legacy end_turn with an accepted team and an older nudged plan can only show a neutral notice', () => {
  const planOpen = ['Check', 'Compare', 'Publish']
  const legacy = {
    kind: 'chat' as const, status: 'idle' as const, transport: 'acp' as const, turnCount: 4, incompleteTurn: 4,
    pid: null, errorKind: null, phase: null, lastAcpTurn: { turn: 4, stopReason: 'end_turn' as const, toolCalls: 6 },
    planOpen, planNudged: planOpen.join('\n'),
    planProgress: { turn: 1, revision: 1, updatedAt: 1, steps: planOpen.map(text => ({ text, status: 'pending' as const })) },
    orchestrationPlan: { id: 'team', revision: 1, settledAt: 2, nodes: planOpen.map(id => ({ id, goal: id, state: 'accepted' as const })) },
  }
  assert.equal(STATE_LABEL[v(legacy)], 'Ход не завершён')
  assert.equal(missingReply(legacy), undefined)
  assert.equal(v({ ...legacy, interrupted: { at: 1, reason: 'unknown_result', lastActivity: null } }), 'interrupted')
  assert.equal(v({ ...legacy, waitingFor: 'answer' }), 'waiting_answer')
  for (const patch of [
    { incompleteReason: 'plan_blocked' as const }, { errorKind: 'turn' }, { planNudged: 'other' },
    { lastAcpTurn: { ...legacy.lastAcpTurn, stopReason: 'refusal' as const } },
    { orchestrationPlan: { ...legacy.orchestrationPlan, settledAt: null } },
    { orchestrationPlan: { ...legacy.orchestrationPlan, nodes: [{ id: 'a', goal: 'check', state: 'failed' as const }] } },
    { planProgress: { ...legacy.planProgress, needsReview: true } }, { startBlocked: 'reconciliation' },
  ]) assert.equal(v({ ...legacy, ...patch }), 'error')
})

test('a stale personal checklist alone is neither a failed run nor a missing reply', () => {
  const chat = { kind: 'chat', status: 'idle', turnCount: 3, incompleteTurn: 3, incompleteReason: 'plan_review' } as const
  assert.equal(v(chat), 'idle')
  assert.equal(missingReply(chat), undefined)
  assert.equal(v({ ...chat, status: 'error' }), 'error')
  assert.equal(v({ ...chat, incompleteReason: 'tool_error' }), 'error')
  assert.equal(v({ ...chat, incompleteReason: undefined }), 'error')
})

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

test('an idle chat with a collapsed past plan does not pass a red team warning to its row', () => {
  const owner = { kind: 'chat', status: 'idle' } as const
  const members = [
    { id: 'old', status: 'error', turnStartedAt: 1, finishedAt: 5, report: { status: 'failed', at: 5 } },
  ] as const
  const plan = { id: 'p', revision: 1, settledAt: 10, nodes: [
    { id: 'n', state: 'failed' as const, sessionId: 'old', goal: 'check' },
  ] }
  const historical = teamProgress([...members], plan)
  const row = teamProgress([...members], plan, { activeIssuesOnly: true })
  assert.equal(sessionIndicatorState(owner), 'idle')
  assert.equal(historical.issue, 'Ошибки узлов: 1 · Исполнителей с ошибкой: 1')
  assert.equal(row.issue, '')
  assert.equal(row.summary, historical.summary)
  const acceptedPlan = { ...plan, nodes: [{ ...plan.nodes[0], state: 'accepted' as const }] }
  assert.equal(teamProgress([...members], acceptedPlan).issue, 'Исполнителей с ошибкой: 1')
  assert.equal(teamProgress([...members], acceptedPlan, { activeIssuesOnly: true }).issue, '')
  assert.equal(sessionIndicatorState({ ...owner, status: 'error' }), 'error')
  assert.equal(sessionIndicatorState({ ...owner, openQuestionCount: 1 }), 'waiting_answer')
})

test('settled plans retain cancellations and failures without a chat, without reviving visible old failures', () => {
  const plan = { id: 'p', revision: 1, settledAt: 10, nodes: [
    { id: 'a', state: 'cancelled' as const, sessionId: 'hidden', goal: 'a' },
    { id: 'b', state: 'failed' as const, goal: 'b' },
    { id: 'c', state: 'failed' as const, sessionId: 'visible', goal: 'c' },
  ] }
  const row = teamProgress([{ id: 'visible', status: 'failed', finishedAt: 9 }], plan, { activeIssuesOnly: true })
  assert.equal(row.issue, 'Ошибки узлов: 1 · Отменено узлов: 1')
  assert.match(row.summary, /Ошибки узлов: 1/)
  assert.match(row.summary, /Отменено узлов: 1/)
  assert.equal(teamProgress([], { ...plan, nodes: [plan.nodes[0]] }, { activeIssuesOnly: true }).issue, 'Отменено узлов: 1')
  const visible = teamProgress([{ id: 'hidden', status: 'stopped' }], { ...plan, nodes: [plan.nodes[0]] }, { activeIssuesOnly: true })
  assert.equal(visible.issue, '')
  assert.equal(visible.summary, 'Принято 0 из 1 · Остановлено 1')
})

test('the owner keeps the result of a settled plan when its failed worker row is hidden', () => {
  const plan = { id: 'p', revision: 1, settledAt: 10, nodes: [
    { id: 'n', state: 'failed' as const, sessionId: 'w', goal: 'write' },
  ] }
  assert.equal(teamProgress([], plan, { activeIssuesOnly: true }).issue, 'Ошибки узлов: 1')
})

test('a new plan counts current failures among the same children and retains earlier outcomes in its summary', () => {
  const members = [
    { id: 'old', status: 'failed', plan: { planId: 'old-plan', nodeId: 'n', attemptId: 'old', revision: 1, access: 'read' as const } },
    { id: 'retry', status: 'failed', plan: { planId: 'new-plan', nodeId: 'n', attemptId: 'retry', revision: 1, access: 'read' as const } },
    { id: 'current', status: 'error', plan: { planId: 'new-plan', nodeId: 'n', attemptId: 'current', revision: 2, access: 'read' as const } },
  ]
  const plan = { id: 'new-plan', revision: 3, nodes: [
    { id: 'n', goal: 'check', state: 'running' as const, sessionId: 'current', attemptRevision: 2 },
  ] }
  const row = teamProgress(members, plan, { activeIssuesOnly: true })
  assert.equal(row.issue, 'Исполнителей с ошибкой: 1')
  assert.equal(row.summary, teamProgress(members, plan).summary)
})

test('a retained settlement timestamp does not clear warnings while the plan still needs action', () => {
  const failed = { id: 'failed', state: 'failed' as const, goal: 'check' }
  const step = { id: 'step', state: 'accepted' as const, goal: 'review' }
  for (const unresolved of [
    { ...step, unknown: true },
    { ...step, waitReason: 'clarification' as const },
    { ...step, integrationOutcome: { kind: 'unknown' as const } },
    { ...step, state: 'pending' as const, waitReason: 'required_mcp' as const },
  ]) {
    const plan = { id: 'p', revision: 1, settledAt: 10, nodes: [failed, unresolved] }
    assert.equal(teamProgress([], plan, { activeIssuesOnly: true }).issue, 'Ошибки узлов: 1')
  }
})

test('question reports and failures from earlier turns do not count as current errors', () => {
  const question = { kind: 'chat', status: 'idle', report: { status: 'asked', at: 21 }, openQuestionCount: 1 } as const
  const previousFailure = { status: 'idle', turnStartedAt: 20, report: { status: 'timeout', at: 10 } }
  assert.equal(teamProgress([question, previousFailure], undefined, { activeIssuesOnly: true }).issue, '')
  assert.equal(sessionIndicatorState(question), 'waiting_answer')
  assert.equal(teamProgress([{ ...previousFailure, status: 'failed' }], undefined, { activeIssuesOnly: true }).issue,
    'Исполнителей с ошибкой: 1')
})

test('a past plan does not swallow failures in later worker turns', () => {
  const plan = { id: 'p', revision: 1, settledAt: 10, nodes: [
    { id: 'n', state: 'accepted' as const, sessionId: 'worker', goal: 'check' },
  ] }
  const members = [
    { id: 'worker', status: 'error', turnStartedAt: 12, finishedAt: 13 },
    { id: 'legacy', status: 'error', finishedAt: 9 },
  ]
  assert.equal(teamProgress(members, plan, { activeIssuesOnly: true }).issue, 'Исполнителей с ошибкой: 1')
  assert.equal(teamProgress([{ ...members[0], turnStartedAt: 8 }], plan, { activeIssuesOnly: true }).issue, '')
})

test('a current nested plan can contribute a worker error to its ancestor row', () => {
  const nestedPlan = { id: 'nested', revision: 1, nodes: [
    { id: 'n', state: 'running' as const, sessionId: 'helper', goal: 'check' },
  ] }
  const plan = { id: 'outer', revision: 1, nodes: [
    { id: 'n', state: 'running' as const, sessionId: 'parent', goal: 'review' },
  ] }
  const members = [
    { id: 'parent', status: 'idle', orchestrationPlan: nestedPlan },
    { id: 'helper', parentId: 'parent', status: 'error',
      plan: { planId: 'nested', nodeId: 'n', attemptId: 'helper', revision: 1, access: 'read' as const } },
  ]
  assert.equal(teamProgress(members, plan, { activeIssuesOnly: true }).issue, 'Исполнителей с ошибкой: 1')
})
