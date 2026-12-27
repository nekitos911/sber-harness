import type { ExecutionBudget, Session, SessionPlan } from '../types'
import { answerWaitLabel, isSettledTeamPlan, PLAN_STATE, type IndicatorState } from './sessionState.ts'
import { admissionLabel } from './admission.ts'

export { isSettledTeamPlan }

type Node = SessionPlan['nodes'][number]
const GROUPS = {
  attention: 'Ждут решения', blocked: 'Заблокированы', failed: 'Ошибки', unknown: 'Без подтверждения',
  running: 'Работают', peer: 'Ждут ответа коллеги', starting: 'Запускаются', verifying: 'На проверке', reported: 'Отчёт получен',
  dependency: 'Ожидают зависимостей', slot: 'Ожидают слота', resource: 'Ожидают ресурса', pending: 'Ожидают запуска',
  recovering: 'Восстанавливаются', interrupted: 'Прерваны', stopped: 'Остановлены', cancelled: 'Отменены', accepted: 'Приняты',
} as const

type Group = keyof typeof GROUPS
const fact = (group: Group, icon: IndicatorState, label: string) => ({ group, icon, label })
const resourceLabels = { build: 'ожидает слота проверки', memory: 'ожидает свободной памяти',
  paused: 'запуски приостановлены', slot: 'ожидает слота', provider: 'ожидает подключения агента' }

function requiredConnection(node: Node) {
  const missing = node.mcpRequirements?.find(item => item.state === 'denied')
  if (!missing) return 'ожидает обязательного MCP'
  const name = missing.tool ? missing.server + '/' + missing.tool : missing.server
  const reasons: Record<string, string> = {
    globally_disabled: 'отключён в приложении', session_disabled: 'отключён в чате', source_disabled: 'отключён в настройках',
    session_restricted: 'недоступен в этом режиме', project_excluded: 'отключён в проекте', team_excluded: 'недоступен команде',
    user_excluded: 'отключён пользователем', profile_excluded: 'недоступен профилю', role_excluded: 'недоступен роли',
    no_validation_grant: 'нет назначения для проверки файла',
  }
  return name + ' · ' + (reasons[missing.permissionReason ?? ''] ?? 'ожидает доступа к MCP')
}

function confirmedRunning(s: Session) {
  return s.status === 'running' && !s.waitingFor && !s.openQuestionCount && !s.stalled && !s.turnClosing &&
    !s.interrupted && !s.executionQueued && !s.startWait && s.phase !== 'starting' && s.phase !== 'auth' && !s.report &&
    (s.workerLiveness ? s.workerLiveness.state === 'verified_running' : !!s.pid)
}

export function nodeFacts(node: Node, s?: Session, wait?: ExecutionBudget['waitReasons'][string], connected = true, awaitingPeer = false) {
  if (node.unknown) return fact('unknown', 'unknown', 'результат не подтверждён')
  if (node.waitReason === 'clarification') return fact('attention', 'waiting_answer', 'требуется уточнение')
  if (node.state === 'accepted' && node.mcpRequirements?.some(item => item.state === 'reported' && item.verdict === 'failed')) {
    return fact('accepted', 'reported', 'отчёт принят · проверка не пройдена')
  }
  if (node.state === 'accepted') return fact('accepted', 'done', PLAN_STATE.accepted)
  if (node.state === 'cancelled') return fact('cancelled', 'stopped', PLAN_STATE.cancelled)
  if (node.state === 'blocked') return fact('blocked', 'blocked', PLAN_STATE.blocked)
  if (node.state === 'failed') return fact('failed', 'error', PLAN_STATE.failed)
  if (node.state === 'recovering') return fact('recovering', 'interrupted', PLAN_STATE.recovering)
  if (node.state === 'pending') {
    if (node.waitReason === 'required_mcp') return fact('attention', 'waiting_permission', requiredConnection(node))
    if (node.waitReason === 'dependency') return fact('dependency', 'dependency', 'ожидает зависимости')
    if (node.waitReason === 'writer') return fact('resource', 'queued', 'ожидает освобождения области записи')
    if (node.waitReason === 'admission') return fact('resource', 'queued', 'ожидает допуска к запуску')
    if (node.waitReason === 'slot') return fact('slot', 'queued', 'ожидает слота')
  }
  if (node.state === 'running' && s) {
    if (s.waitingFor === 'permission') return fact('attention', 'waiting_permission', 'ждёт разрешения')
    if (s.waitingFor === 'answer' || s.openQuestionCount) return fact('attention', 'waiting_answer', answerWaitLabel(s) || 'ждёт ответа')
    if (s.waitingFor === 'auth' || s.phase === 'auth') return fact('attention', 'auth', 'требуется вход')
    if (s.interrupted || s.workerLiveness?.state === 'lost') return fact('interrupted', 'interrupted', 'попытка прервана')
    if (s.status === 'stopped' || s.report?.status === 'stopped') return fact('stopped', 'stopped', 'исполнитель остановлен')
    if (s.status === 'error' || s.status === 'failed' || ['failed', 'timeout'].includes(s.report?.status ?? '')) return fact('failed', 'error', 'ошибка исполнителя')
    if (s.report?.status === 'done') return fact('reported', 'reported', 'отчёт получен')
  }
  if (wait === 'memory_sample') return fact('starting', 'queued', admissionLabel(wait))
  if (wait) return fact(wait === 'slot' || wait === 'build' ? 'slot' : 'resource', 'queued', resourceLabels[wait])
  if (node.state === 'pending') return fact('pending', 'queued', PLAN_STATE.pending)
  if (node.state === 'dispatching') return fact('starting', 'starting', PLAN_STATE.dispatching)
  if (node.state === 'verifying') return fact('verifying', 'verifying', PLAN_STATE.verifying)
  if (node.state === 'running' && s) {
    if (s.executionQueued || s.startWait) return fact('slot', 'queued', 'в очереди на запуск')
    if (s.phase === 'starting') return fact('starting', 'starting', 'запускается')
    if (connected && s.status === 'idle' && !s.stalled && !s.interrupted) {
      if (s.nativeWorkflow?.phase === 'reviewing') return fact('verifying', 'verifying', 'на ревью')
      if (s.nativeWorkflow?.phase === 'verifying') return fact('verifying', 'verifying', 'проверка требований')
      if (s.nativeWorkflow?.phase === 'blocked') return fact('blocked', 'blocked', 'требует внимания')
    }
    if (connected && awaitingPeer) return fact('peer', 'dependency', 'Ждёт ответа коллеги')
    if (connected && confirmedRunning(s)) return fact('running', 'running', 'в работе')
  }
  return fact('unknown', 'unknown', 'процесс не подтверждён')
}

export function nodeStatus(node: Node, session?: Session, wait?: ExecutionBudget['waitReasons'][string]) {
  return nodeFacts(node, session, wait).label
}

export function groupPlanNodes(plan: SessionPlan, sessions: Session[], waits: ExecutionBudget['waitReasons'] | undefined, connected: boolean) {
  const members = new Map(sessions.map(s => [s.id, s]))
  const bySession = new Map(plan.nodes.map(n => [n.sessionId, n]))
  const now = Date.now()
  function currentAttempt(session: Session | undefined, node: Node | undefined, attempt: string) {
    return !!session?.plan && !!plan.owner && session.parentId === plan.owner && !session.archived && !session.stopping &&
      !session.report && !session.interrupted && !session.acpRecovery && (session.status === 'idle' || session.status === 'running') &&
      node?.state === 'running' && !node.unknown && !node.recovery && node.sessionId === session.id &&
      session.plan.nodeId === node.id && session.plan.planId === plan.id && session.plan.revision === node.attemptRevision &&
      !!attempt && session.plan.attemptId === attempt
  }
  const buckets = new Map<Group, { node: Node; status: ReturnType<typeof nodeFacts> }[]>()
  for (const node of plan.nodes) {
    const session = node.sessionId ? members.get(node.sessionId) : undefined
    const wait = (node.sessionId && waits?.[node.sessionId]) || waits?.[`plan:${plan.id}:${node.id}`]
    const peer = session?.peerWait
    const awaitingPeer = !!peer?.required && peer.deadlineAt > now && !plan.settledAt && peer.planId === plan.id &&
      peer.revision === node.attemptRevision && peer.peerId !== node.sessionId &&
      currentAttempt(session, node, peer.attemptId) &&
      currentAttempt(members.get(peer.peerId), bySession.get(peer.peerId), peer.peerAttemptId)
    const status = nodeFacts(node, session, wait, connected, awaitingPeer)
    const rows = buckets.get(status.group) ?? []
    rows.push({ node, status })
    buckets.set(status.group, rows)
  }
  // Fixed group order and the scheduler's node order. Activity timestamps never sort the list.
  return (Object.keys(GROUPS) as Group[]).flatMap(key => {
    const rows = buckets.get(key)
    return rows ? [{ key, label: GROUPS[key], rows }] : []
  })
}

export function planCounts(plan: SessionPlan) {
  const accepted = plan.nodes.filter(n => n.state === 'accepted' && !n.unknown && n.waitReason !== 'clarification').length
  const complete = plan.nodes.length > 0 && accepted === plan.nodes.length
  const settled = complete || (!!plan.settledAt && !plan.nodes.some(n => n.unknown || n.waitReason === 'clarification'))
  return { accepted, complete, settled }
}

export function planLiveCount(sessions: Session[], runningIds: Set<string | undefined>) {
  return sessions.filter(s => runningIds.has(s.id) && confirmedRunning(s)).length
}

export function coordinatorPlanStatus(session?: Pick<Session, 'status' | 'waitingFor' | 'interrupted' | 'orchestrationPlan' | 'openQuestionCount'>) {
  const plan = session?.orchestrationPlan
  if (!plan || !session || session.status !== 'idle' || session.waitingFor || session.openQuestionCount || session.interrupted) return ''
  if (plan.nodes.some(n => n.waitReason === 'clarification')) return 'Требуется уточнение плана'
  if (plan.nodes.some(n => n.unknown)) return 'Результат требует сверки'
  if (isSettledTeamPlan(plan) || planCounts(plan).complete) return ''
  if (plan.nodes.some(n => n.state === 'blocked' || n.state === 'failed')) return 'План требует внимания'
  if (plan.nodes.some(n => n.state === 'verifying')) return 'Ожидает проверки результатов'
  if (plan.nodes.some(n => n.state === 'running')) return 'Ожидает исполнителей'
  if (plan.nodes.some(n => n.state === 'pending' && n.waitReason === 'required_mcp')) return 'План ожидает обязательного MCP'
  if (plan.nodes.some(n => n.state === 'pending' || n.state === 'dispatching')) return 'Ожидает запуска исполнителей'
  if (plan.nodes.some(n => n.state === 'cancelled')) return 'Есть отменённые шаги'
  return ''
}
