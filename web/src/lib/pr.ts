import { useEffect } from 'react'
import { api, ApiError, errorText, qs } from '../api'
import { getState, hasFeature, openScreen, setState, useFeature, useStore, wtKey } from '../store'
import type { PrInfo } from '../types'
import { reviewKind } from './format'
import { projectBranchPr } from './prStateModel'

/** null = no PR for this branch; 'off' = PR integration disabled; error = could not ask. */
export type PrState = PrInfo | null | 'off' | { error: string }

const inflight = new Map<string, Promise<void>>()

export function loadPr(cwd: string, force = false) {
  if (!hasFeature('pr-status')) return
  const k = wtKey(cwd)
  const pending = inflight.get(k)
  if (pending) return pending
  if (!force && k in getState().prs) return
  const request = api<{ pr: PrInfo | null; error?: string }>('GET', `/git/pr-status${qs({ cwd })}`)
    .then((r): PrState => (r.error && !r.pr ? { error: r.error } : r.pr ?? null))
    .catch((e): PrState => (e instanceof ApiError && (e.status === 501 || e.status === 404) ? 'off' : { error: errorText(e) }))
    .then((v) => setState((s) => ({ prs: { ...s.prs, [k]: projectBranchPr(v, s.prsExact) } })))
    .finally(() => inflight.delete(k))
  inflight.set(k, request)
  return request
}

/** PR of the branch checked out in `cwd`; re-asked when the git state there changes (commit, push, checkout). */
export function usePr(cwd: string | null) {
  const git = useStore((s) => (cwd ? s.git[wtKey(cwd)] : undefined))
  const on = useFeature('pr-status')
  const pr = useStore((s) => (cwd ? s.prs[wtKey(cwd)] : undefined))
  const open = !!pr && typeof pr === 'object' && 'state' in pr && pr.state === 'open'
  useEffect(() => { if (cwd && on) loadPr(cwd, true) }, [cwd, git, on])
  useEffect(() => {
    if (!cwd || !on || !open) return
    const refresh = () => { if (document.visibilityState === 'visible') loadPr(cwd, true) }
    const timer = window.setInterval(refresh, 60_000)
    document.addEventListener('visibilitychange', refresh)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh) }
  }, [cwd, on, open])
  return pr
}

export const PR_STATE: Record<PrInfo['state'], string> = { open: 'открыт', merged: 'влит', declined: 'отклонён' }

/** «на ревью 1/2»: approvals out of reviewers. */
export function reviewText(pr: Pick<PrInfo, 'reviewers' | 'state'>) {
  const all = pr.reviewers?.length ?? 0
  if (!all || pr.state !== 'open') return ''
  const ok = pr.reviewers.filter((r) => reviewKind(r.status) === 'approved').length
  return `на ревью ${ok}/${all}`
}

/** Settings → «Pull requests». */
export function openPrSettings() {
  setState({ settingsCategory: 'pr-connection' })
  openScreen('settings')
}
