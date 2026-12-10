import type { Message } from '../types.ts'

export const PAGE_SIZE = 100
export const WINDOW_SIZE = 300

export interface MessagePage {
  items: Message[]
  offset: number
  before: string | null
  after: string | null
}

export interface TranscriptMeta {
  offset: number
  before: string | null
  first: Message | null
  refs: Message[]
}

export type PageTarget = { before?: string; after?: string; around?: string }
export interface TranscriptSearch { ids: string[]; total: number }

export function legacyPage(list: Message[], target: PageTarget = {}): MessagePage | null {
  const anchor = target.before ?? target.after ?? target.around
  const i = anchor === undefined ? list.length : list.findIndex((m) => m.id === anchor)
  if (i < 0) return null
  const tail = Math.max(0, list.length - PAGE_SIZE)
  const offset = target.before !== undefined ? Math.max(0, i - PAGE_SIZE)
    : target.after !== undefined ? i + 1
    : target.around !== undefined ? Math.min(tail, Math.max(0, i - Math.floor(PAGE_SIZE / 2)))
    : tail
  const end = target.before !== undefined ? i : Math.min(list.length, offset + PAGE_SIZE)
  return {
    items: list.slice(offset, end), offset,
    before: offset > 0 && offset < end ? list[offset].id : null,
    after: end < list.length && offset < end ? list[end - 1].id : null,
  }
}

export function mergePages(current: MessagePage, incoming: MessagePage, direction: 'before' | 'after'): MessagePage {
  if (!incoming.items.length) return current
  const first = direction === 'before' ? incoming : current
  const last = direction === 'before' ? current : incoming
  const items = [...new Map([...first.items, ...last.items].map((m) => [m.id, m])).values()]
  const start = direction === 'before' ? 0 : Math.max(0, items.length - WINDOW_SIZE)
  const end = Math.min(items.length, start + WINDOW_SIZE)
  return {
    items: items.slice(start, end), offset: first.offset + start,
    before: first.before || start > 0 ? items[start].id : null,
    after: last.after || end < items.length ? items[end - 1].id : null,
  }
}

export const isHistoryAsk = (m: Message) =>
  m.tool?.status !== 'error' && /^(mcp__)?harness(\.|__)ask$/.test(m.tool?.name ?? '') &&
  !!String((m.tool?.input as { question?: unknown } | null)?.question ?? '').trim()

export function pendingMessage(m: Message): boolean {
  const q = m.question
  const p = m.permission
  return !!((q && !(q.answer || q.answered)) || (p && !(p.resolved || p.choice || p.answered)))
}
