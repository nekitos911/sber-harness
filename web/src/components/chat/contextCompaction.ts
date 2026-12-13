import type { Root } from 'hast'
import type { Message, Session } from '../../types'

const notice = /^IMPORTANT: This conversation approached the input token limit for ([\w][\w./:-]*)\.\s+A compressed context will be sent for future messages \(compressed from: (\d+) to (\d+) tokens\)\.$/
const compressed = /^(?:Compressing context\.\.\.[ \t]*(?:\r?\n)?)?Context compressed \(~([1-9]\d*) -> ~([1-9]\d*)\)\.$/
const numbers = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })

function counts(start: string, end: string) {
  const before = Number(start)
  const after = Number(end)
  return Number.isSafeInteger(before) && Number.isSafeInteger(after) && after > 0 && before > after ? { before, after } : null
}

export function readContextCompaction(text: string) {
  const match = notice.exec(text)
  if (!match) return null
  const [, model, start, end] = match
  const tokens = counts(start, end)
  return tokens && { model, ...tokens }
}

/** Only root-level plain paragraphs with the exact source text can be CLI notices. */
export function markContextCompactions() {
  return (root: Root, file: { value: string | Uint8Array }) => {
    if (typeof file.value !== 'string') return
    for (const node of root.children) {
      if (node.type !== 'element' || node.tagName !== 'p' || node.children.length !== 1) continue
      const child = node.children[0]
      if (child.type !== 'text' || !node.position) continue
      const raw = file.value.slice(node.position.start.offset, node.position.end.offset)
      if (raw === child.value && readContextCompaction(raw)) node.tagName = 'aside'
    }
  }
}

export function compactionSummary(before: number, after: number) {
  const short = (n: number) => n >= 1000 ? `${numbers.format(n / 1000)} тыс.` : numbers.format(n)
  const start = short(before), end = short(after)
  return start === end ? `${numbers.format(before)} → ${numbers.format(after)} токенов` : `${start} → ${end} токенов`
}

export const compactionWaitLabel = 'В очереди · ждёт сжатия контекста'

export function isContextCompacting(session?: { status: string; phase?: string | null; compression?: Session['compression'] }) {
  return session?.compression ? session.compression.state === 'running'
    : session?.status === 'running' && session.phase === 'compacting'
}

export function compactionModelNote(message: Message) {
  return message.kind === 'system' && !message.link && /^Модель: \S+(?: · MCP: [^,\r\n✓✗]+ ✓(?:, [^,\r\n✓✗]+ ✓)*)?$/.test(message.text)
}

const queueOutcome = /\. Очередь сохранена и ждёт вашего решения\.$/

function errorIdentity(message: Message) {
  const [heading, ...stderr] = message.text.trimEnd().replace(queueOutcome, '').split('\n\nstderr:\n')
  const details = stderr.join('\n\nstderr:\n').trim()
  return { heading: heading.replace(queueOutcome, ''), details: details || message.runInfo ? JSON.stringify([details, message.runInfo]) : '' }
}

export type ContextCommandResult = { before: number; after: number } | 'no-report' | 'completed'
type QuietCompaction = { request: Message; hasOutcome: boolean; errors: Message[]; repeats: Map<string, Message>; result?: ContextCommandResult }

function groupRepeatedErrors(turn: QuietCompaction) {
  if (turn.errors.length < 2) return
  const groups = new Map<string, Map<string, Message>>()
  for (const message of turn.errors) {
    const { heading, details } = errorIdentity(message)
    const group = groups.get(heading) ?? new Map<string, Message>()
    group.set(details, message)
    groups.set(heading, group)
  }
  for (const message of turn.errors) {
    const { heading, details } = errorIdentity(message)
    const group = groups.get(heading)!
    const richer = !details && group.size > 1 ? [...group.entries()].find(([detail]) => detail)?.[1] : undefined
    const retained = richer ?? group.get(details)!
    if (retained !== message) turn.repeats.set(message.id, retained)
  }
}

// Только в ленте чата. Не превращаем пример в Markdown, цитату или письмо в служебный статус.
function plainMessage(m: Message) {
  return !m.imported && !m.reply && !m.answerTo && !m.command && !m.deliveryVia && !m.agentMessage && !m.outgoingMessage
    && !m.teamIntent && !m.planTasks?.length && !m.tool && !m.question && !m.permission && !m.action && !m.link
    && !m.options?.length && (!m.errorCode || m.kind === 'error') && (m.displayText == null || m.displayText === m.text)
}

function commandResult(output: Message[], detail: boolean): ContextCommandResult | undefined {
  if (!output.every(m => m.kind === 'assistant' || m.kind === 'system')) return
  if (detail) return output.length === 1 && output[0].text.trimEnd() === 'Command executed successfully.' ? 'no-report' : undefined
  // Строка прогресса может прийти отдельно. Не склеиваем произвольные фрагменты ответа.
  const split = output.length === 2 && output[0].text.trimEnd() === 'Compressing context...'
  if (!split && output.length !== 1) return
  const match = compressed.exec(output.map(m => m.text.trimEnd()).join('\n'))
  if (match) return counts(match[1], match[2]) ?? undefined
}

function knownOutcome(message: Message) {
  return message.kind === 'error' || (message.kind === 'system' && message.text === 'Остановлено пользователем')
    || ((message.kind === 'assistant' || message.kind === 'system') && !!readContextCompaction(message.text.trimEnd()))
}

/** Check the whole unfiltered turn before suppressing even one message. */
export function quietCompactionTurns(messages: Message[], command = '/compress') {
  const turns = new Map<number, QuietCompaction>()
  const groups = new Map<number, Message[]>()
  for (const message of messages) {
    const group = groups.get(message.turn)
    if (group) group.push(message)
    else groups.set(message.turn, [message])
  }
  for (const [number, group] of groups) {
    const request = group[0]
    const detail = request.text === '/context detail'
    if (!Number.isSafeInteger(number) || number < 1 || request.kind !== 'user' || (request.from && request.from !== 'user')
      || (!detail && (!command || request.text !== command)) || !plainMessage(request)) continue
    const rest = group.slice(1)
    if (rest.some(m => m.sessionId !== request.sessionId || (m.from && m.from !== 'harness') || !plainMessage(m))) continue
    const output = rest.filter(m => !compactionModelNote(m) && !(m.kind === 'assistant' && !m.text.trim()))
    const result = commandResult(output, detail)
    if (result && request.deliveryState && request.deliveryState !== 'completed') continue
    if (!result && (detail || !output.every(knownOutcome))) continue
    const turn: QuietCompaction = { request, hasOutcome: !!output.length, result, errors: output.filter(m => m.kind === 'error'), repeats: new Map() }
    groupRepeatedErrors(turn)
    turns.set(number, turn)
  }
  return turns
}
