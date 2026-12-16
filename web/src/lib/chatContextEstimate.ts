import type { Message, Session } from '../types.ts'

export interface ContextRow { label: string; tokens: number; display?: string; children?: ContextRow[] }

interface CachedBreakdown {
  at: number | null
  scope: 'active' | 'estimate' | 'unknown'
  detail: boolean
  stale?: boolean
  items: ContextRow[]
}

export function contextPresentation(report: CachedBreakdown | null, liveAt: number | undefined, waiting: boolean) {
  const rows = !!report?.items.length
  const stale = !!report?.stale || (rows && report?.at != null && liveAt != null && liveAt > report.at)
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
