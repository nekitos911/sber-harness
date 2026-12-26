import type { Session, SessionPlan } from '../types'

/** What a session is doing, as the UI shows it: every state has its own icon, colour and words. */
export type VisualState =
  | 'plan_incomplete' | 'turn_incomplete'
  | 'waiting_answer' | 'waiting_permission' | 'stalled' | 'auth' | 'queued' | 'starting' | 'running' | 'interrupted' | 'error' | 'stopped' | 'done' | 'exited' | 'terminal' | 'idle'

export type IndicatorState = VisualState | 'kids' | 'unknown' | 'verifying' | 'reported' | 'dependency' | 'blocked'

export function reconnectLabel(s: Pick<Session, 'acpConnection'>) {
  const progress = s.acpConnection?.reconnect
  return progress ? `Переподключение ${progress.attempt}/${progress.limit}` : ''
}

// pendingPlanQuestions also includes decisions reserved for the user.
export function answerWaitLabel(s: Pick<Session, 'waitingFor' | 'waitingForCoordinator'>, compact = true) {
  if (s.waitingFor !== 'answer') return ''
  if (!s.waitingForCoordinator) return 'Ждёт ответа'
  return compact ? 'Ждёт координатора' : 'На паузе · ждёт ответа координатора'
}

type StateInput = Pick<Session, 'status' | 'kind'> & Partial<Pick<Session,
  'deferredQuestionCount' | 'phase' | 'waitingFor' | 'stalled' | 'interrupted' | 'executionQueued' | 'startWait' |
  'turnCount' | 'incompleteTurn' | 'incompleteReason' | 'lastAcpTurn' | 'transport' | 'pid' | 'turnClosing' |
  'planProgress' | 'planOpen' | 'planNudged' | 'orchestrationPlan' | 'errorKind' | 'acpRecovery' | 'startBlocked' |
  'workerLiveness' | 'openQuestionCount' | 'report' | 'stopping' | 'parentId' | 'plan'>>

export const incompleteState = (state: VisualState) => state === 'plan_incomplete' || state === 'turn_incomplete'

export function needsPullReview(session: Pick<Session, 'interrupted' | 'pushReviewRevision'>) {
  return session.interrupted?.reason === 'unknown_result' && !session.pushReviewRevision &&
    /^(?:mcp__[\w.-]+__)?git_create_pull_request(?:\s|$)/i.test(session.interrupted.lastActivity ?? '')
}

// Old records do not distinguish a stale checklist from a failed operation. Name only the incomplete turn.
function legacyOpenPlan(s: StateInput) {
  const { lastAcpTurn: acp, planProgress: plan, orchestrationPlan: team } = s
  return s.incompleteReason == null && !s.parentId && !s.plan && s.transport === 'acp' && !s.pid && !s.phase &&
    !s.turnClosing && !s.stopping && acp?.turn === s.turnCount && acp?.stopReason === 'end_turn' && !acp.httpStatus &&
    plan && !plan.legacy && !plan.needsReview && plan.turn < acp.turn && !!s.planOpen?.length &&
    plan.steps.some(step => step.status === 'pending' || step.status === 'in_progress') && s.planNudged === s.planOpen.join('\n') &&
    team && isSettledTeamPlan(team) && team.nodes.every(n => n.state === 'accepted' && !n.mcpRequirements?.some(f => f.verdict === 'failed'))
}

export function missingReply(s: StateInput) {
  if (s.incompleteReason !== 'file_arguments' && s.incompleteReason !== 'tool_error') return
  return s.status === 'idle' && s.incompleteTurn != null && s.turnCount === s.incompleteTurn &&
    !s.waitingFor && !s.interrupted && !s.executionQueued && !s.startWait ? s.incompleteReason : undefined
}

/** The contract's priority order; fields an older server does not send count as absent. */
export function sessionVisualState(s: StateInput): VisualState {
  if (s.waitingFor === 'answer') return 'waiting_answer'
  if (s.waitingFor === 'permission') return 'waiting_permission'
  if (s.executionQueued || s.startWait) return 'queued'
  if (s.status === 'running' && s.stalled) return 'stalled'
  if (s.phase === 'auth' || s.waitingFor === 'auth') return 'auth'
  if (s.status === 'running' && s.phase === 'starting') return 'starting'
  if (s.status === 'running') return 'running'
  if (s.interrupted) return 'interrupted' // a restart cut its turn: resumable from the recovery dialog
  if (s.status === 'error' || s.status === 'failed') return 'error'
  if (s.status === 'stopped') return 'stopped'
  if (s.status === 'idle' && s.incompleteTurn != null && s.incompleteTurn === s.turnCount && s.incompleteReason !== 'plan_review') {
    if (s.workerLiveness?.state === 'lost') return 'interrupted'
    if (s.workerLiveness?.state === 'unverifiable' || s.errorKind || s.acpRecovery || s.startBlocked ||
      s.report && s.report.status !== 'done') return 'error'
    if (s.incompleteReason === 'plan_incomplete' || s.incompleteReason === 'turn_incomplete' || legacyOpenPlan(s)) {
      if (s.openQuestionCount || s.deferredQuestionCount) return 'waiting_answer'
      return s.incompleteReason === 'plan_incomplete' ? 'plan_incomplete' : 'turn_incomplete'
    }
    return 'error'
  }
  if (s.deferredQuestionCount) return 'waiting_answer'
  if (s.status === 'done') return 'done'
  if (s.status === 'exited') return 'exited'
  return s.kind === 'terminal' ? 'terminal' : 'idle'
}

/** A row has one indicator. A mirrored or nonblocking question can coexist with an executing turn. */
export function sessionIndicatorState(s: StateInput & Pick<Partial<Session>, 'openQuestionCount' | 'workerLiveness'>, background = false): VisualState | 'kids' {
  const state = sessionVisualState(s)
  if (state === 'waiting_permission' || state === 'waiting_answer') return state
  if (s.kind === 'chat' && s.openQuestionCount) return 'waiting_answer'
  if (state === 'starting' || state === 'queued') return state
  if (s.workerLiveness?.state === 'lost') return 'interrupted'
  if (s.workerLiveness?.state === 'unverifiable') return 'error'
  if (background && (state === 'idle' || state === 'done' || state === 'stopped')) return 'kids'
  return state
}

export const STATE_LABEL: Record<VisualState, string> = {
  plan_incomplete: 'План не завершён', turn_incomplete: 'Ход не завершён',
  waiting_answer: 'ждёт ответа', waiting_permission: 'ждёт разрешения', stalled: 'нет вывода', auth: 'нужен вход', starting: 'запуск', running: 'работает',
  queued: 'в очереди', interrupted: 'ход прерван', error: 'ошибка', stopped: 'остановлен', done: 'агент завершил работу', exited: 'завершён', terminal: 'запущен', idle: 'ответил',
}

const reviewLabels = {
  assessing: 'Оцениваем изменения',
  not_needed: 'Ревью не требуется',
  running: 'Ревью запущено',
  reported: 'Получен отчёт ревью',
  failed: 'Ревью не завершено',
}

export function failedReviewReason(s: Pick<Session, 'independentReview' | 'status' | 'report'>) {
  if (!s.independentReview || s.status !== 'failed' || s.report?.status !== 'failed') return null
  // Earlier versions stored the reason as the opening paragraph of the report.
  return s.report.reason || s.report.summary?.split(/\r?\n/, 1)[0].slice(0, 240) || 'Сверьте результат с исполнителем.'
}

export function changeReviewLabel(s: Partial<Pick<Session, 'turnCount' | 'changeReview'>>) {
  const record = s.changeReview
  return record && record.turn === s.turnCount && Object.hasOwn(reviewLabels, record.state) ? reviewLabels[record.state] : null
}

type Workflow = NonNullable<Session['nativeWorkflow']>
const WORKFLOW_PHASE: Record<Workflow['phase'], string> = {
  preparing: 'Разбор задачи', implementing: 'Реализация', verifying: 'Проверка требований',
  verified: 'Требования проверены', reviewing: 'На ревью', done: 'Задача выполнена',
  failed: 'Проверка не пройдена', blocked: 'Заблокировано',
}

export function workflowStage(workflow: Workflow) {
  if (workflow.phase === 'implementing' && !workflow.openIssues && workflow.reviewProgress &&
    workflow.reviewProgress.models.length === workflow.reviewProgress.required) return 'Ревью пройдено · ожидается проверка'
  return workflow.phase === 'implementing' && workflow.openIssues ? 'Исправление замечаний' : WORKFLOW_PHASE[workflow.phase]
}

export const PLAN_STATE: Record<SessionPlan['nodes'][number]['state'], string> = {
  pending: 'ожидает запуска', dispatching: 'запускается', running: 'в работе', verifying: 'проверяется',
  accepted: 'результат принят', blocked: 'заблокировано', failed: 'ошибка', cancelled: 'отменено', recovering: 'восстанавливается',
}

export function isSettledTeamPlan(plan: SessionPlan) {
  // A retained settlement timestamp alone cannot resolve an unfinished step.
  return !!plan.settledAt && plan.nodes.length > 0 && plan.nodes.every(node =>
    !node.unknown && !node.waitReason && node.integrationOutcome?.kind !== 'unknown' &&
    (node.state === 'accepted' || node.state === 'blocked' || node.state === 'failed' || node.state === 'cancelled'))
}

type TeamMember = Pick<Session, 'status' | 'report'> &
  Partial<Pick<Session, 'plan' | 'id' | 'parentId' | 'orchestrationPlan' | 'turnStartedAt' | 'finishedAt'>>

const failedStatus = (w: TeamMember) => w.status === 'failed' || w.status === 'error'
const failedReport = (w: TeamMember) => w.report?.status === 'failed' || w.report?.status === 'timeout'

function planSettlement(plan?: SessionPlan) {
  return plan && isSettledTeamPlan(plan) ? plan.settledAt : null
}

export function activeWorkerIssue(worker: TeamMember, plan: SessionPlan | undefined, settledAt = planSettlement(plan)) {
  const assignment = worker.plan
  const node = worker.id == null ? undefined : plan?.nodes.find(n => n.sessionId === worker.id &&
    (!assignment || n.id === assignment.nodeId))
  if (plan && assignment && (assignment.planId !== plan.id || !node ||
    (node.attemptRevision != null && node.attemptRevision !== assignment.revision))) return false

  const started = worker.turnStartedAt
  const report = worker.report
  const freshReport = report && failedReport(worker) && (started == null || report.at >= started)
  if (settledAt != null) {
    // The turn of a bound attempt can finish after the scheduler archives its result.
    const statusAt = started ?? worker.finishedAt ?? report?.at
    const reportAt = started ?? report?.at
    return (failedStatus(worker) && (statusAt != null ? statusAt > settledAt : !node)) ||
      (freshReport && reportAt != null && reportAt > settledAt)
  }
  if (node?.state === 'accepted' && !node.unknown && !node.waitReason && node.integrationOutcome?.kind !== 'unknown') {
    // Acceptance resolves the report. The current chat status can still show a failure.
    return failedStatus(worker)
  }
  return failedStatus(worker) || !!freshReport
}

/** Process termination, worker reports and scheduler acceptance are independent facts. */
export function teamProgress(members: TeamMember[], plan?: SessionPlan, { activeIssuesOnly = false } = {}) {
  // An old attempt stays in history. Its report is not a failure of the replacement.
  const workers = plan ? members.filter(w => w.plan?.planId !== plan.id ||
    plan.nodes.some(n => n.id === w.plan?.nodeId && n.sessionId === w.id)) : members
  const stopped = workers.filter(w => w.status === 'stopped' || w.report?.status === 'stopped').length
  const reported = workers.filter(w => w.report?.status === 'done').length
  const failed = workers.filter(w => failedStatus(w) || failedReport(w)).length
  const nodes = plan?.nodes ?? []
  const accepted = nodes.filter(n => n.state === 'accepted' && !n.unknown && n.waitReason !== 'clarification').length
  const verifying = nodes.filter(n => n.state === 'verifying').length
  const blocked = nodes.filter(n => n.state === 'blocked').length
  const settledAt = planSettlement(plan)
  let issueWorkers = failed
  if (activeIssuesOnly) {
    const parents = new Map(members.map(w => [w.id, w.orchestrationPlan]))
    issueWorkers = workers.filter(w => {
      const nested = w.parentId ? parents.get(w.parentId) : undefined
      return nested && w.plan?.planId === nested.id
        ? activeWorkerIssue(w, nested)
        : activeWorkerIssue(w, plan, settledAt)
    }).length
  }
  // Only surface settled outcomes whose worker row cannot explain them.
  const visible = settledAt == null ? null : new Set(workers.map(w => w.id))
  const hidden = visible ? nodes.filter(n => !n.sessionId || !visible.has(n.sessionId)) : []
  const outcomes = activeIssuesOnly && visible ? hidden : nodes
  const blockedNodes = outcomes.filter(n => n.state === 'blocked').length
  const failedNodes = outcomes.filter(n => n.state === 'failed').length
  const hiddenFailures = hidden.filter(n => n.state === 'failed').length
  const cancelled = hidden.filter(n => n.state === 'cancelled').length
  const issue = [blockedNodes && `Заблокировано узлов: ${blockedNodes}`,
    failedNodes && `Ошибки узлов: ${failedNodes}`,
    cancelled && `Отменено узлов: ${cancelled}`,
    issueWorkers && `Исполнителей с ошибкой: ${issueWorkers}`].filter(Boolean).join(' · ')
  const summary = [
    plan && `Принято ${accepted} из ${nodes.length}`, hiddenFailures && `Ошибки узлов: ${hiddenFailures}`,
    cancelled && `Отменено узлов: ${cancelled}`, stopped && `Остановлено ${stopped}`,
    failed && `С ошибкой ${failed}`, verifying && `На проверке ${verifying}`,
    blocked && `Заблокировано ${blocked}`, reported && `Сдали отчёт ${reported}`,
  ].filter(Boolean).join(' · ')
  return { accepted, stopped, failed, verifying, blocked, reported, summary, issue }
}

/** 40 с · 7 мин · 3 ч */
export function dur(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s} с`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m} мин` : `${Math.floor(m / 60)} ч`
}

/** States that need a person come first in summaries. */
const SUMMARY: [VisualState[], (n: number) => string][] = [
  [['waiting_answer'], (n) => (n === 1 ? 'ждёт ответа' : 'ждут ответа')],
  [['waiting_permission'], (n) => (n === 1 ? 'ждёт разрешения' : 'ждут разрешения')],
  [['auth'], () => 'нужен вход'],
  [['stalled'], () => 'без вывода'],
  [['plan_incomplete', 'turn_incomplete'], n => n === 1 ? 'требует внимания' : 'требуют внимания'],
  [['error'], (n) => (n % 10 === 1 && n % 100 !== 11 ? 'ошибка' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'ошибки' : 'ошибок')],
  [['running', 'starting'], (n) => (n === 1 ? 'работает' : 'работают')],
  [['queued'], () => 'в очереди'],
]

/** «1 ждёт ответа · 2 работают» over chat sessions: only non-zero groups, attention first; calm states are not counted. */
export function stateSummary(list: StateInput[]): { state: VisualState; text: string }[] {
  const n = new Map<VisualState, number>()
  for (const s of list) if (s.kind === 'chat') { const v = sessionVisualState(s); n.set(v, (n.get(v) ?? 0) + 1) }
  const out: { state: VisualState; text: string }[] = []
  for (const [states, word] of SUMMARY) {
    const c = states.reduce((a, st) => a + (n.get(st) ?? 0), 0)
    if (c) out.push({ state: states[0], text: `${c} ${word(c)}` })
  }
  return out
}

export const cliLive = (s: Partial<Pick<Session, 'origin' | 'externalSessionId'>>) =>
  s.origin === 'cli' && !!s.externalSessionId
