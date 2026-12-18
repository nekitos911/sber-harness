import type { Message } from '../types.ts'
import { EDIT_TOOL } from '../../../server/chat-diff.js'

export const PAGE_SIZE = 100
export const WINDOW_SIZE = 300
// Tool groups can collapse hundreds of records to one line. Keep extra pages
// only until the reader has enough visible rows on both sides.
export const MAX_FOLDED_WINDOW = WINDOW_SIZE * 6

export function pageCapacity(count: number, incoming: number, height: number, viewport: number, protectedCount: number) {
  const short = viewport > 0 && height < viewport * 2.5
  const wanted = short ? count : Math.min(count, protectedCount)
  return Math.min(MAX_FOLDED_WINDOW, Math.max(WINDOW_SIZE, wanted + incoming))
}

export interface MessagePage {
  items: Message[]
  offset: number
  before: string | null
  after: string | null
}

/** Collapsed tool runs can occupy only one line per page. Continue forward
 * when there is no scroll range, without dropping the visible anchor. */
export function prefetchEdge(page: Pick<MessagePage, 'items' | 'before' | 'after'>,
  direction: 'before' | 'after', height: number, viewport: number, top: number) {
  const { before, after, items } = page
  if (!viewport || items.length >= MAX_FOLDED_WINDOW) return null
  if (items.length + PAGE_SIZE <= WINDOW_SIZE && height < viewport * 2) {
    if (before && after) return direction
    if (before) return 'before'
  }
  if (after && (height <= viewport + 1 ||
    direction === 'after' && height - viewport - top <= Math.min(viewport * .6, 750))) return 'after'
  return null
}

export interface TranscriptMeta {
  offset: number
  before: string | null
  first: Message | null
  refs: Message[]
  editRevision?: number
}

// A late tool result outside the socket window must still invalidate the edit snapshot.
export function beforeTranscriptTail(page: TranscriptMeta & { items: Message[] }, msg: Message, position?: number) {
  const before = position !== undefined ? position < page.offset : !!page.before && msg.at < (page.items[0]?.at ?? 0)
  if (before && msg.kind === 'tool' && msg.tool && msg.tool.status !== 'running' && EDIT_TOOL.test(msg.tool.name)) {
    page.editRevision = (page.editRevision ?? 0) + 1
  }
  return before
}

export function withLiveTail(page: MessagePage, tail: Message[], refs: Message[], following = false): MessagePage {
  const live = new Map([...refs, ...tail].map(m => [m.id, m]))
  const items = page.items.map(m => live.get(m.id) ?? m)
  // A collapsed page can fit completely on screen while the reader is
  // hundreds of messages away from the live end. Preserve its server cursor.
  if (page.after) return { ...page, items }
  const edge = items.at(-1)?.id
  const index = tail.findIndex(m => m.id === edge)
  // Only a shared message proves continuity. Don't evict the top of a page someone is reading.
  const capacity = Math.max(WINDOW_SIZE, items.length)
  if (index < 0 || !following && items.length + tail.length - index - 1 > capacity) {
    return { ...page, items, after: page.after ?? edge ?? null }
  }
  if (index === tail.length - 1) return { ...page, items, after: null }
  return mergePages({ ...page, items }, { items: tail.slice(index + 1), offset: page.offset + items.length, before: null, after: null }, 'after', capacity)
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

export function mergePages(current: MessagePage, incoming: MessagePage, direction: 'before' | 'after', capacity = WINDOW_SIZE): MessagePage {
  if (!incoming.items.length) return current
  const first = direction === 'before' ? incoming : current
  const last = direction === 'before' ? current : incoming
  const items = [...new Map([...first.items, ...last.items].map((m) => [m.id, m])).values()]
  const start = direction === 'before' ? 0 : Math.max(0, items.length - capacity)
  const end = Math.min(items.length, start + capacity)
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
