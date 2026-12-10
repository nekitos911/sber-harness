import type { PrItem, PrKey, PrListState } from './prsMine'
import type { PrInfo } from '../types'

export type PrMutation = 'pending' | 'unknown'
export interface PrObservation {
  pr: PrItem | null
  mutation?: PrMutation | null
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

const newest = (a: PrItem, b: PrItem) => (a.updatedAt || 0) > (b.updatedAt || 0) ? a
  : (a.updatedAt || 0) < (b.updatedAt || 0) ? b
    : a.state === 'open' && b.state !== 'open' ? b : a

/** Exact terminal observations cannot be rolled back by a stale open listing. */
const withExact = (item: PrItem, p: PrItem) => {
  const next = p.state === 'open' && item.state !== 'open' ? newest(item, p) : p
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
  return next && !(pr.state !== 'open' && next.state === 'open') ? { ...pr, ...next, url: next.url || pr.url } : pr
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
