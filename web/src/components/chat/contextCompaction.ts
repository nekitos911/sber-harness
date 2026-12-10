import type { Root } from 'hast'
import type { Message, Session } from '../../types'

const notice = /^IMPORTANT: This conversation approached the input token limit for ([\w][\w./:-]*)\.\s+A compressed context will be sent for future messages \(compressed from: (\d+) to (\d+) tokens\)\.$/
const numbers = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })

export function readContextCompaction(text: string) {
  const match = notice.exec(text)
  if (!match) return null
  const [, model, start, end] = match
  const before = Number(start)
  const after = Number(end)
  if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after) || after <= 0 || before <= after) return null
  return { model, before, after }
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
  if (after >= 1000) return `${numbers.format(before / 1000)} тыс. → ${numbers.format(after / 1000)} тыс. токенов`
  return `${numbers.format(before)} → ${numbers.format(after)} токенов`
}

export const compactionWaitLabel = 'В очереди · ждёт сжатия контекста'

export function isContextCompacting(session?: { status: string; phase?: string | null; compression?: Session['compression'] }) {
  return session?.compression ? session.compression.state === 'running'
    : session?.status === 'running' && session.phase === 'compacting'
}

export function compactionModelNote(message: Message) {
  return message.kind === 'system' && !message.link && /^Модель: \S+(?: · MCP: [^\r\n]+)?$/.test(message.text)
}

const queueOutcome = /\. Очередь сохранена и ждёт вашего решения\.$/

function errorIdentity(message: Message) {
  const [heading, ...stderr] = message.text.trimEnd().replace(queueOutcome, '').split('\n\nstderr:\n')
  const details = stderr.join('\n\nstderr:\n').trim()
  return { heading: heading.replace(queueOutcome, ''), details: details || message.runInfo ? JSON.stringify([details, message.runInfo]) : '' }
}

type QuietCompaction = { request: Message; hasOutcome: boolean; errors: Message[]; repeats: Map<string, Message> }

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

/** A standalone command and its own technical messages. Keep any turn with substantive output intact. */
export function quietCompactionTurns(messages: Message[], command = '/compress') {
  const turns = new Map<number, QuietCompaction>()
  const mixed = new Set<number>()
  for (const message of messages) {
    if (mixed.has(message.turn)) continue
    const turn = turns.get(message.turn)
    if (!turn) {
      if (message.kind === 'user' && (!message.from || message.from === 'user') && !message.imported
        && !message.answerTo && message.text.trim() === command) {
        turns.set(message.turn, { request: message, hasOutcome: false, errors: [], repeats: new Map() })
      } else {
        mixed.add(message.turn)
      }
    } else if (message.from && message.from !== 'harness') {
      turns.delete(message.turn)
      mixed.add(message.turn)
    } else if (message.kind === 'error'
      || (message.kind === 'system' && message.text === 'Остановлено пользователем')
      || ((message.kind === 'assistant' || message.kind === 'system') && readContextCompaction(message.text.trimEnd()))) {
      turn.hasOutcome = true
      if (message.kind === 'error' && !message.link && !message.action) turn.errors.push(message)
    } else if (!compactionModelNote(message)) {
      turns.delete(message.turn)
      mixed.add(message.turn)
    }
  }
  for (const turn of turns.values()) groupRepeatedErrors(turn)
  return turns
}
