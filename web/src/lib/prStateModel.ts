import type { PrItem, PrKey, PrListState } from './prsMine'
import type { PrInfo, Task } from '../types'

export type PrMutation = 'pending' | 'unknown'
export interface PrObservation {
  pr: PrItem | null
  mutation?: PrMutation | null
  receipt?: { id: string; revision: string; operation: string }
  checking?: boolean
  observedAt?: number
  error?: string
}
export type PrObservations = Record<string, PrObservation | undefined>

export const prIdentity = (pr: Pick<PrItem, 'repo' | 'index'>) => `${pr.repo.toLowerCase()}#${pr.index}`
export function branchPrIdentity(pr: Pick<PrInfo, 'url' | 'index'>): string | null {
  const match = pr.url?.match(/\/([^/]+)\/([^/]+)\/(?:pulls|pull-requests)\/(\d+)(?:[/?#]|$)/i)
  return match && Number(match[3]) === pr.index ? prIdentity({ repo: `${match[1]}/${match[2]}`, index: pr.index }) : null
}

const newer = (a: PrItem, b: { updatedAt: number; state: unknown }) =>
  (a.updatedAt || 0) > (b.updatedAt || 0) ||
  ((a.updatedAt || 0) === (b.updatedAt || 0) && (a.state !== 'open' || b.state === 'open'))
const newest = (a: PrItem, b: PrItem) => newer(a, b) ? a : b

export function taskPulls(task: Pick<Task, 'id' | 'workspaceId' | 'branch' | 'targets'>, items: PrItem[]) {
  const result = new Map<string, PrItem>()
  for (const pr of items) {
    if (!task.branch || pr.head !== task.branch || !task.targets.includes(pr.base)) continue
    if (task.workspaceId ? pr.workspaceId !== task.workspaceId : pr.taskId !== task.id) continue
    const old = result.get(pr.base)
    if (!old || (old.state !== 'open' && pr.state === 'open') ||
        ((old.state === 'open') === (pr.state === 'open') && pr.updatedAt > old.updatedAt)) result.set(pr.base, pr)
  }
  return result
}

export function prActionBlock(it: PrItem, exact?: PrObservation) {
  const mutation = exact ? exact.mutation : it.mutation
  if (mutation === 'pending') return 'Операция выполняется.'
  if (mutation === 'unknown' || exact?.error) return 'Итог не подтверждён. Обновите статус PR.'
  if (exact?.checking) return 'Проверяем статус PR.'
  if (exact?.pr && (it.head !== exact.pr.head || it.base !== exact.pr.base)) return 'Ветки PR изменились. Обновите PR.'
  if (exact?.pr && newest(exact.pr, it).state !== 'open') return 'PR уже завершён.'
  return null
}

export function rejectedPrReceipt(it: PrItem, exact?: PrObservation) {
  if (!exact?.pr || exact.checking || exact.error || exact.mutation !== 'unknown' ||
      it.state !== 'open' || exact.pr.state !== 'open' || prIdentity(it) !== prIdentity(exact.pr)) return
  const receipt = exact.receipt
  if (receipt?.operation === 'merge-pr' || receipt?.operation === 'decline-pr') return receipt
}

/** Exact terminal observations cannot be rolled back by a stale open listing. */
const withExact = (item: PrItem, p: PrItem) => {
  const next = newest(p, item)
  return { ...item, ...next, url: next.url || item.url }
}

/** Positive observations only. An omitted item in any listing does not change it. */
export function latestPr(pr: PrItem, lists: Partial<Record<PrKey, PrListState>>, exact?: PrObservation) {
  let current = pr
  const key = prIdentity(pr)
  for (const list of Object.values(lists)) {
    if (!list || typeof list !== 'object' || !('items' in list)) continue
    for (const item of list.items) if (prIdentity(item) === key) current = newest(current, item)
  }
  return exact?.pr ? withExact(current, exact.pr) : current
}

export function projectPrList(list: PrListState, key: PrKey, exact: PrObservations): PrListState {
  if (!list || typeof list !== 'object' || !('items' in list)) return list
  const state = key.split('|')[1] ?? 'open'
  return { ...list, items: list.items.flatMap((original) => {
    const current = exact[prIdentity(original)]
    const p = current?.pr
    const item = p ? withExact(original, p) : original
    return state === 'all' || item.state === state ? [item] : []
  }) }
}

export function projectBranchPr<T>(pr: T, exact: PrObservations): T {
  if (!pr || typeof pr !== 'object' || !('state' in pr) || !('url' in pr) || !('index' in pr) ||
      typeof pr.url !== 'string' || typeof pr.index !== 'number') return pr
  const key = branchPrIdentity({ url: pr.url, index: pr.index })
  const next = key && exact[key]?.pr
  if (!next) return pr
  const updatedAt = 'updatedAt' in pr && typeof pr.updatedAt === 'number' ? pr.updatedAt : 0
  if (!newer(next, { updatedAt, state: pr.state })) return pr
  return { ...pr, ...next, url: next.url || pr.url }
}

export interface PrDetail {
  diff: { text?: string; error?: string; local?: boolean; hostError?: string | null }
  comments: { items?: { author: string | null; text: string; at: number | null; path: string | null; line: number | null }[]; error?: string }
}

export function mergePrDetail(previous: PrDetail | null, next: PrDetail): PrDetail {
  return {
    diff: next.diff.error ? { ...previous?.diff, ...next.diff } : next.diff,
    comments: next.comments.error ? { ...previous?.comments, ...next.comments } : next.comments,
  }
}
