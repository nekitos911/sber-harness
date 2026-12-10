import { api, ApiError, errorText, qs } from '../api'
import { getState, hasFeature, setState, toast } from '../store'
import { loadPr } from './pr'
import { prIdentity, projectBranchPr, projectPrList, type PrMutation, type PrObservation } from './prStateModel'

/** GET /api/prs (feature prs-mine): every open PR of the person across repositories, or those behind tasks. */
export type PrScope = 'mine' | 'tracked' | 'review' | 'all' // review / all and states other than open: feature prs-filters
export type PrState = 'open' | 'merged' | 'declined' | 'all'
/** The store key of one list: the open lists keep their old keys ('mine', 'tracked'). */
export type PrKey = PrScope | `${PrScope}|${Exclude<PrState, 'open'>}`
export const prsKey = (scope: PrScope, state: PrState = 'open'): PrKey => (state === 'open' ? scope : `${scope}|${state}`)
export interface PrItem {
  workspaceId: string | null; repo: string; project?: string | null; index: number; title: string
  state: 'open' | 'merged' | 'declined'; url: string; head: string; base: string; author?: string | null
  reviewers: { name: string; status: string }[]; mergeable: boolean | null; updatedAt: number; createdAt?: number
  taskId?: string | null; taskKey?: string | null; sessionId?: string | null; byAgent?: boolean; mutation?: PrMutation
}
// meSource: where my login came from — 'os' is a guess by the OS account name (Settings → PR → «Ваш логин» fixes it)
export interface PrList { me?: string | null; meSource?: 'config' | 'tool' | 'os' | null; items: PrItem[]; errors: { repo: string | null; error: string }[]; at: number; refreshError?: string }
/** null = loading; 'off' = no PR server on this machine; { error } = could not ask. */
export type PrListState = PrList | null | 'off' | { error: string }

const queuedRefreshes = new Set<PrKey>()

export function loadPrsMine(scope: PrScope, refresh = false, state: PrState = 'open') {
  const key = prsKey(scope, state)
  if (!hasFeature('prs-mine')) return
  if (getState().prsLoading[key]) { if (refresh) queuedRefreshes.add(key); return }
  if (!refresh && getState().prsMine[key] !== undefined) return
  const started = Date.now()
  setState((s) => ({ prsLoading: { ...s.prsLoading, [key]: true } }))
  api<PrList>('GET', `/prs${qs({ scope, state: state === 'open' ? undefined : state, refresh: refresh ? 1 : undefined })}`)
    .then((r): PrListState => {
      if (!Array.isArray(r?.items)) throw new Error('В ответе сервера отсутствует список PR.')
      return { me: r.me ?? null, meSource: r.meSource, items: r.items, errors: Array.isArray(r.errors) ? r.errors : [], at: r.at ?? Date.now() }
    })
    .catch((e): PrListState => {
      if (e instanceof ApiError && (e.status === 501 || e.status === 404)) return 'off'
      const error = errorText(e)
      const previous = getState().prsMine[key]
      if (previous && typeof previous === 'object' && 'items' in previous && !(e instanceof ApiError && [401, 403].includes(e.status))) {
        return { ...previous, refreshError: error }
      }
      return { error }
    })
    .then((v) => {
      setState((s) => {
        const previous = s.prsMine[key]
        if (v && typeof v === 'object' && 'items' in v && previous && typeof previous === 'object' && 'items' in previous) {
          const failed = new Set(v.errors.flatMap((e) => e.repo ? [e.repo.toLowerCase()] : []))
          const keys = new Set(v.items.map(prIdentity))
          const keep = previous.items.filter((p) => !keys.has(prIdentity(p)) &&
            (failed.has(p.repo.toLowerCase()) || (s.prsExact[prIdentity(p)]?.observedAt ?? 0) >= started))
          if (keep.length) v = { ...v, items: [...v.items, ...keep] }
        }
        return { prsMine: { ...s.prsMine, [key]: projectPrList(v, key, s.prsExact) }, prsLoading: { ...s.prsLoading, [key]: false } }
      })
      if (queuedRefreshes.delete(key)) loadPrsMine(scope, true, state)
    })
}

/** After a merge / close: every list already shown is read again. */
export function reloadPrsMine() {
  for (const key of Object.keys(getState().prsMine) as PrKey[]) {
    const [scope, state] = key.split('|') as [PrScope, PrState | undefined]
    loadPrsMine(scope, true, state ?? 'open')
  }
}


type ExactReply = { pr: PrItem | null; mutation?: PrMutation | null; error?: string }
const exactReads = new Map<string, Promise<PrObservation | undefined>>()
const mutating = new Set<string>()

function publishPr(key: string, value: PrObservation) {
  setState((s) => {
    const current = value.pr
    const exact = { ...s.prsExact, [key]: value }
    const lists = { ...s.prsMine }
    if (current) {
      // A cached scope that already contained this PR keeps its membership as it moves between filters.
      const scopes = new Set(Object.entries(lists).flatMap(([cache, list]) =>
        list && typeof list === 'object' && 'items' in list && list.items.some((p) => prIdentity(p) === key)
          ? [cache.split('|')[0]] : []))
      for (const [cache, list] of Object.entries(lists) as [PrKey, PrListState][]) {
        const [scope, state = 'open'] = cache.split('|')
        if (list && typeof list === 'object' && 'items' in list && scopes.has(scope) &&
            (current.state === state || state === 'all') && !list.items.some((p) => prIdentity(p) === key)) {
          lists[cache] = { ...list, items: [...list.items, current] }
        }
        lists[cache] = projectPrList(lists[cache]!, cache, exact)
      }
    }
    const prs = current ? Object.fromEntries(Object.entries(s.prs).map(([cwd, pr]) => [cwd, projectBranchPr(pr, exact)])) : s.prs
    return { prsExact: exact, prsMine: lists, prs }
  })
}

export function loadPrExact(it: PrItem): Promise<PrObservation | undefined> {
  const key = prIdentity(it)
  if (!it.workspaceId || !hasFeature('pr-exact-status') || mutating.has(key)) return Promise.resolve(undefined)
  const pending = exactReads.get(key)
  if (pending) return pending
  const previous = getState().prsExact[key]
  publishPr(key, { ...previous, pr: previous?.pr ?? null, checking: true })
  const request = api<ExactReply>('GET', `/prs/status${qs({ workspaceId: it.workspaceId, repo: it.repo, index: it.index })}`)
    .then((r): PrObservation => {
      if (!r?.pr || prIdentity(r.pr) !== key || !['open', 'merged', 'declined'].includes(r.pr.state)) {
        return { pr: previous?.pr ?? null, mutation: r?.mutation ?? previous?.mutation, error: r?.error || 'Статус этого PR не подтверждён.' }
      }
      return { pr: { ...it, ...r.pr, url: r.pr.url || it.url }, mutation: r.mutation }
    })
    .catch((e): PrObservation => ({ pr: previous?.pr ?? null, mutation: previous?.mutation, error: errorText(e) }))
    .then((result) => {
      if (exactReads.get(key) !== request) return
      publishPr(key, { ...result, observedAt: Date.now() })
      return result
    })
    .finally(() => { if (exactReads.get(key) === request) exactReads.delete(key) })
  exactReads.set(key, request)
  return request
}

export function prActionBlock(it: PrItem, exact?: PrObservation) {
  if (exact?.mutation === 'pending') return 'Операция выполняется.'
  if (exact?.mutation === 'unknown' || exact?.error) return 'Итог не подтверждён. Обновите статус PR.'
  if (exact?.checking) return 'Проверяем статус PR.'
  if (!exact && it.mutation) return it.mutation === 'pending' ? 'Операция выполняется.' : 'Итог не подтверждён. Обновите статус PR.'
  if (exact?.pr?.state && exact.pr.state !== 'open') return 'PR уже завершён.'
  return null
}

export async function changePrState(it: PrItem, action: 'merge' | 'decline') {
  const key = prIdentity(it)
  if (!hasFeature('pr-exact-status') || getState().conn !== 'open' || mutating.has(key) || !it.workspaceId ||
      prActionBlock(it, getState().prsExact[key])) return
  const previous = getState().prsExact[key]
  const current = previous?.pr ? previous : await loadPrExact(it)
  if (!current?.pr || current.pr.state !== 'open' || prActionBlock(it, current) || mutating.has(key)) {
    if (current?.pr && current.pr.state !== 'open') reloadPrsMine()
    toast(current ? prActionBlock(it, current) ?? 'PR уже завершён.' : 'Не удалось проверить статус PR.', 'info')
    return
  }
  mutating.add(key)
  exactReads.delete(key)
  publishPr(key, { pr: current.pr, mutation: 'pending' })
  const wanted = action === 'merge' ? 'merged' : 'declined'
  try {
    const r = await api<{ ok: boolean; state?: PrItem['state']; updatedAt?: number }>('POST', `/prs/${action}`,
      { workspaceId: it.workspaceId, repo: it.repo, index: it.index })
    if (!r || (r.state !== 'merged' && r.state !== 'declined')) throw new Error('Сервис пока не подтвердил итог операции.')
    publishPr(key, { pr: { ...current.pr, state: r.state, updatedAt: r.updatedAt || current.pr.updatedAt }, observedAt: Date.now() })
    if (r.ok && r.state === wanted) toast(action === 'merge' ? `PR #${it.index} влит` : `PR #${it.index} закрыт`, 'ok')
    else toast(`Сервис подтвердил другое итоговое состояние PR #${it.index}.`, 'info')
  } catch (e) {
    publishPr(key, { pr: current.pr, mutation: 'unknown', error: errorText(e) })
    if (!(e instanceof ApiError && e.status === 401)) toast(errorText(e), 'error')
  } finally {
    mutating.delete(key)
    await loadPrExact(it)
    reloadPrsMine()
    const { workspaces, worktrees } = getState()
    const workspace = workspaces.find((w) => w.id === it.workspaceId)
    for (const cwd of [workspace?.path, ...(worktrees[it.workspaceId] ?? []).filter((w) => w.branch === it.head).map((w) => w.path)]) {
      if (cwd) void loadPr(cwd, true)
    }
  }
}
