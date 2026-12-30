import type { AgentInfo, ContextWindow, Message, Session } from '../types.ts'

export interface ContextRow { label: string; tokens: number; display?: string; children?: ContextRow[] }

interface CachedBreakdown {
  at: number | null
  scope: 'active' | 'estimate' | 'unknown'
  detail: boolean
  stale?: boolean
  items: ContextRow[]
}

// Same lifetime as the server's cached breakdown. An open popover does not refetch in the background.
const reportLifetimeMs = 5 * 60_000
export function expiredContextReport(at: number, now: number) {
  return at > now || now - at >= reportLifetimeMs
}

export function contextPresentation(report: CachedBreakdown | null, liveAt: number | undefined, waiting: boolean, now?: number) {
  const rows = !!report?.items.length
  const stale = !!report?.stale || (rows && report?.at != null &&
    (liveAt != null && liveAt > report.at || now != null && expiredContextReport(report.at, now)))
  const active = rows && report?.scope === 'active'
  return {
    stale,
    local: !rows || stale || waiting && !active,
    reuse: !stale && (active || !!report?.detail && report.scope !== 'unknown'),
  }
}

export function contextBusy(session: Session) {
  return !!(session.status === 'running' || session.turnClosing || session.stopping || session.queued ||
    session.executionQueued || session.waitingFor || session.bgShells?.length || session.compression?.state === 'running')
}

export function contextBlocked(session: Session) {
  return !!(session.archived || session.interrupted || session.acpRecovery || session.virtual || session.startBlocked ||
    session.compression?.state === 'stopped' || session.compression?.state === 'failed')
}

export function profileBusy(sessions: Session[], agent: string) {
  return sessions.some(other => other.agent === agent && (other.status === 'running' || other.turnClosing || other.stopping))
}

// A settings change can arrive before either the next session frame or a new catalogue.
// This fallback is for display only. It never feeds the server's compaction policy.
export function displayWindow(session: ContextWindow | null, catalog: ContextWindow | null | undefined,
  fallback: number | null | undefined): ContextWindow | null {
  const windows = [session, catalog].filter(w => w && Number.isSafeInteger(w.limit) && w.limit > 0)
  const confirmed = windows.find(w => w && !w.stale && w.source !== 'global-fallback' && w.source !== 'catalogue-label')
  if (confirmed) return confirmed
  if (fallback != null && Number.isSafeInteger(fallback) && fallback > 0) {
    return { limit: fallback, source: 'global-fallback', precision: 'approximate' }
  }
  const others = windows.filter(w => w?.source !== 'global-fallback' || fallback === undefined)
  return others.find(w => !w?.stale) ?? others[0] ?? null
}

export function contextWindowRequest(window: Pick<ContextWindow, 'source' | 'stale'> | null | undefined, limit: number | null | undefined) {
  if (!window) return limit ? null : 'missing'
  if (window.source === 'configured') return null
  if (window.stale) return 'stale'
  return window.source === 'global-fallback' || window.source === 'catalogue-label' ? 'fallback' : null
}

// Do not start a new provider conversation, wake a worker or alter a task for a measurement.
export function chatDetailCommand(chat: Session, profile?: Pick<AgentInfo, 'launcher' | 'contextCommand' | 'contextDetailCommand'>) {
  if (chat.kind !== 'chat' || chat.transport !== 'acp' || !chat.warm || !chat.cliModel || !chat.externalSessionId ||
      chat.parentId || chat.taskId || chat.plan || chat.nativeWorkflow || chat.origin === 'cli' || chat.virtual || chat.archived) return null
  return profile?.launcher === 'gigacode' && profile.contextCommand === '/context' &&
    profile.contextDetailCommand === '/context -d' ? profile.contextDetailCommand : null
}

export function contextCommandBlock(session: Session, options: {
  connected: boolean; allowed: boolean; profileRunning: boolean; pendingDelivery: boolean; pendingStop: boolean; executionWaiting: boolean
}) {
  if (!options.allowed || session.userInputRestriction || session.readOnly) return 'Отправка команды недоступна.'
  if (!options.connected) return 'Дождитесь подключения к Harness.'
  if (session.status === 'stopped' || session.stopping || options.pendingStop) return 'Чат остановлен или останавливается.'
  if (contextBlocked(session) || session.continuedTo || session.sandboxBlocked || session.system ||
      session.kind !== 'chat' || session.parentId || session.plan || session.role === 'worker' ||
      session.role === 'reviewer' || session.role === 'subagent' || session.cliRecorded ||
      (session.origin === 'cli' && session.externalSessionId) ||
      (session.ownership && session.ownership.state !== 'harness')) return 'В этом чате команда недоступна.'
  if (options.pendingDelivery) return 'Дождитесь подтверждения сообщения.'
  if (options.executionWaiting || contextBusy(session) || session.queue?.length || session.openQuestionCount || session.deferredQuestionCount ||
      session.waitingForCoordinator || session.pendingPlanQuestions?.length || session.startWait ||
      session.startRetryAt || session.acpConnection?.waiting || session.phase === 'starting' || session.phase === 'auth' ||
      session.workRoute?.state === 'selection_required') return 'Дождитесь завершения текущей работы в чате.'
  if (options.profileRunning) return 'Дождитесь завершения работы этого профиля.'
  if (!session.turnCount || (session.status !== 'idle' && session.status !== 'done')) return 'Команда доступна после завершённого хода.'
  return null
}

// Messages are replaced on stream updates. Cache counts only, never the serialized tool arguments.
const sizes = new WeakMap<Message, { input: number; output: number }>()
const encoder = new TextEncoder()
function messageSize(message: Message) {
  const cached = sizes.get(message)
  if (cached) return cached
  const tool = message.kind === 'tool' && message.tool
  const input = tool ? tool.name + (tool.input == null ? '' : JSON.stringify(tool.input)) : message.displayText ?? message.text
  const size = { input: encoder.encode(input).length, output: tool && tool.output ? encoder.encode(tool.output).length : 0 }
  sizes.set(message, size)
  return size
}

/** Estimate only the loaded transcript. The model window and CLI usage are independent measurements. */
export function estimateChatContext(messages: readonly Message[], sessionId: string, compressedThrough?: number) {
  const groups = new Map<string, Map<string, number>>()
  let truncated = false
  function add(label: string, size: number, name = '') {
    if (!size) return
    const parts = groups.get(label) ?? new Map<string, number>()
    parts.set(name, (parts.get(name) ?? 0) + size)
    groups.set(label, parts)
  }
  for (const msg of messages) {
    if (msg.sessionId !== sessionId || (compressedThrough != null && msg.turn <= compressedThrough)) continue
    if (msg.deliveryState && msg.deliveryState !== 'cli_activity' && msg.deliveryState !== 'completed') continue
    if (msg.kind === 'user') add(msg.from && msg.from !== 'user' ? 'Сообщения команды' : 'Ваши сообщения', messageSize(msg).input)
    if (msg.kind === 'assistant') add('Ответы агента', messageSize(msg).input)
    if (msg.kind === 'tool' && msg.tool) {
      const { input, output } = messageSize(msg)
      add('Вызовы инструментов', input, msg.tool.name)
      add('Результаты инструментов', output, msg.tool.name)
      if (msg.tool.outputTruncated || msg.tool.inputDeferred) truncated = true
    }
  }
  const rows: ContextRow[] = []
  for (const [label, parts] of groups) {
    const children = [...parts].map(([name, bytes]) => ({ label: name, tokens: Math.ceil(bytes / 4) }))
    const tokens = children.reduce((sum, item) => sum + item.tokens, 0)
    rows.push({ label, tokens, ...(parts.has('') ? {} : { children }) })
  }
  return { rows, total: rows.reduce((sum, item) => sum + item.tokens, 0), truncated }
}
