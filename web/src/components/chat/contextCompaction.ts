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

export function compressionActivity(c: Session['compression'], now = Date.now()) {
  if (c?.freshContext) return 'Переносит задачу в новый контекст'
  if (!c?.retryAttempt || !c.retryLimit) return 'Сжимает контекст'
  const seconds = Math.max(0, Math.ceil(((c.retryAt ?? now) - now) / 1000))
  const attempt = `повтор ${c.retryAttempt} из ${c.retryLimit}`
  return seconds ? `Сжатие контекста · ${attempt} через ${seconds} с` : `Сжимает контекст · ${attempt}`
}

export function compressionDetail(c: Session['lastCompression']) {
  if (!c) return null
  if (c.freshContext) return `Повторов сжатия: ${c.attempts} · работа продолжена в новом контексте`
  if (c.state === 'completed' && c.before && c.after) return `${compactionSummary(c.before, c.after)} · повторов ${c.attempts}`
  const labels = {
    exhausted: 'Повторы исчерпаны', interrupted: 'Повтор пропущен · требуется сверка',
    unconfirmed: 'Сжатие не подтверждено', retry_later: 'Сервис просит подождать дольше минуты',
    stopped: 'Сжатие остановлено', rejected: 'Сжатие отклонено',
  }
  const blockers = {
    pending_tool: 'Нет результата вызова инструмента', unmatched_tool: 'Не удалось сопоставить вызов и ответ',
    tool_failed: 'Инструмент завершился с ошибкой. Нужно сверить результат', session_changed: 'Сеанс изменился или остановлен',
    session_busy: 'Состояние чата не позволяет сжать контекст', permission: 'Не решён вопрос о доступе или действие отклонено',
    unsettled_request: 'Остался незавершённый запрос ACP',
  }
  const label = (c.blocker && blockers[c.blocker]) || (c.reason ? labels[c.reason] : 'Сжатие не завершилось')
  const count = c.attempts > 0 ? `${c.attempts} из ${c.retryLimit ?? 2}` : null
  return [label, count, c.httpStatus && `HTTP ${c.httpStatus}`].filter(Boolean).join(' · ')
}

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

export type ContextCommandResult = { before: number; after: number; model?: string; attempts?: number } | 'no-report' | 'completed'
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

/** Only complete provider paragraphs count. A preview omits them, the transcript keeps the first copy in place. */
export function compactionView(m: Message, seen?: Set<string>) {
  if ((m.kind !== 'assistant' && m.kind !== 'system') || !m.text.includes('IMPORTANT: This conversation') ||
      (m.from && m.from !== 'harness') || !plainMessage(m)) return null
  const first = (event: NonNullable<ReturnType<typeof readContextCompaction>>) => {
    if (!seen) return false
    if (!m.sessionId || !Number.isSafeInteger(m.turn) || m.turn < 1) return true
    const key = JSON.stringify([m.sessionId, m.turn, event.model, event.before, event.after])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }
  return compactionText(m.text, first)
}

export function compactionText(raw: string, first: (event: NonNullable<ReturnType<typeof readContextCompaction>>) => boolean = () => true) {
  const source = raw.replace(/^(?:\r?\n)+/, '')
  const standalone = readContextCompaction(source.trimEnd())
  if (standalone) return { notice: first(standalone) ? standalone : null, text: '' }
  // Keep the original Markdown and line endings, including examples inside fenced code.
  let fence = ''
  let found = false
  const text = source.split(/((?:\r?\n){2,})/).map(paragraph => {
    const event = !fence && readContextCompaction(paragraph.trimEnd())
    if (event) {
      found = true
      return first(event) ? paragraph : ''
    }
    for (const match of paragraph.matchAll(/^ {0,3}(\x60{3,}|~{3,})/gm)) {
      if (!fence) fence = match[1]
      else if (match[1].startsWith(fence)) fence = ''
    }
    return paragraph
  }).join('')
  return found ? { notice: null, text: text === source ? raw : text } : null
}

export function previewAnswer(m: Message) {
  return compactionView(m)?.text.trim() ?? m.displayText ?? m.text
}

function commandResult(output: Message[], detail: boolean): ContextCommandResult | undefined {
  if (!output.every(m => m.kind === 'assistant' || m.kind === 'system')) return
  if (detail) return output.length === 1 && output[0].text.trimEnd() === 'Command executed successfully.' ? 'no-report' : undefined
  const receipt = output.length === 1 && output[0].kind === 'system' && output[0].compressionReceipt
  if (receipt && (receipt.attempts === 1 || receipt.attempts === 2)) {
    const tokens = counts(String(receipt.before), String(receipt.after))
    if (tokens) return { ...tokens, attempts: receipt.attempts }
  }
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
    if (message.kind === 'system' && message.recoveryInfo?.status === 'completed') continue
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
