import { useEffect, useMemo, useRef } from 'react'
import { api, errorText, isSystemFailure, qs, tryApi } from '../api'
import { activeTabOfView, containingWorktree, getState, openTab, setState, useStore, wtKey, type GitInfo, type RecordedEditRef } from '../store'
import type { GitStatus } from '../types'
import type { BranchCheck } from './branchFreshness'
import { parseDiff, type DiffFile } from './diff'
import { loadWorktreesOf } from '../ws'
import { useTranscriptContext } from './transcriptContext'
import { descendants } from './overview'
import { touchedRoots, type Root } from './toolRun'
import { basename, normPath } from './format'
import { isClipboardDirectory } from './attachments'

const inflight = new Map<string, Promise<void>>()
const again = new Set<string>()

// Focus and visibility usually arrive together. Batch the visible checkouts and expanded
// projects once, without an interval or a status probe for each linked tree.
const visibleGit = new Set<{ cwd: string | null; projects: string }>()
let returnTimer: number | undefined
function onReturn() {
  window.clearTimeout(returnTimer)
  if (document.visibilityState !== 'visible') return
  returnTimer = window.setTimeout(() => {
    const state = getState()
    if (state.conn !== 'open' || document.visibilityState !== 'visible' ||
        state.view.kind === 'screen' && state.view.screen === 'settings') return
    const sidebarVisible = window.matchMedia('(max-width: 999px)').matches ? state.sbOverlay : state.sidebar
    const folders = new Map<string, string>()
    const projects = new Set<string>()
    for (const watch of visibleGit) {
      if (watch.cwd) folders.set(wtKey(watch.cwd), watch.cwd)
      if (sidebarVisible && watch.projects) for (const id of watch.projects.split(',')) projects.add(id)
    }
    for (const [k, cwd] of folders) if (!inflight.has(k)) void refreshGit(cwd)
    void loadWorktreesOf([...projects])
  }, 120)
}

export function useGitOnReturn(cwd: string | null, projects = '') {
  useEffect(() => {
    if (!cwd && !projects) return
    const watch = { cwd, projects }
    visibleGit.add(watch)
    if (visibleGit.size === 1) {
      window.addEventListener('focus', onReturn)
      document.addEventListener('visibilitychange', onReturn)
    }
    return () => {
      visibleGit.delete(watch)
      if (visibleGit.size) return
      window.clearTimeout(returnTimer)
      window.removeEventListener('focus', onReturn)
      document.removeEventListener('visibilitychange', onReturn)
    }
  }, [cwd, projects])
}

export async function openChatFileDiff(cwd: string, path: string) {
  const target = await tryApi<{ cwd: string; path: string }>('GET', `/git/file-target${qs({ cwd, path })}`)
  if (target) openTab({ kind: 'diff', ...target })
}

/** A file the agent edited, in the harness's own viewer: in the worktree that holds it (outside Git: the chat's folder). */
export async function openChatFile(cwd: string, path: string) {
  const target = await api<{ cwd: string; path: string }>('GET', `/git/file-target${qs({ cwd, path, view: 'file' })}`).catch(() => null)
  openTab({ kind: 'file', ...(target ?? { cwd, path }) })
}

export async function openRecordedFileDiff(cwd: string, path: string, refs: RecordedEditRef[]) {
  const { sessions, workspaces, worktrees } = getState()
  const known = containingWorktree(path, [
    ...workspaces.filter((w) => w.isGit).map((w) => w.path),
    ...Object.values(worktrees).flatMap((list) => list.map((tree) => tree.path)),
    ...sessions.flatMap((s) => s.worktreePath ? [s.worktreePath] : []),
  ])
  const target = known ? null : await api<{ cwd: string }>('GET', `/git/file-target${qs({ cwd, path })}`).catch(() => null)
  openTab({ kind: 'recorded-diff', cwd: known ?? target?.cwd ?? cwd, path, refs })
}

async function load(cwd: string, preview?: (info: GitInfo) => void): Promise<GitInfo> {
  try {
    let raw = await api<GitStatus & { statsId?: string }>('GET', `/git/status${qs({ cwd, progressive: preview ? 1 : undefined })}`)
    const scanId = raw?.statsId
    if (preview && scanId && Array.isArray(raw.files)) {
      preview({ status: raw, files: [], error: null, scanId })
      raw = await api<GitStatus>('GET', `/git/status${qs({ cwd, statsId: scanId })}`)
    }
    const status: GitStatus = { branch: raw?.branch ?? null, upstream: raw?.upstream ?? null, ahead: raw?.ahead ?? 0, behind: raw?.behind ?? 0, files: Array.isArray(raw?.files) ? raw.files : [] }
    let files: DiffFile[] | null = []
    status.totals = raw?.totals
    status.webUrl = raw?.webUrl
    status.originId = raw?.originId
    if (!status.totals && status.files.length) {
      // Older servers return no line counts. Count only files eligible for commit.
      try { files = parseDiff(String((await api<{ diff: string }>('GET', `/git/diff${qs({ cwd })}`))?.diff ?? '')) } catch { files = null }
      const eligible = new Set(status.files.filter((f) => !f.service).map((f) => f.path))
      status.totals = files?.reduce((sum, f) => {
        if (eligible.has(f.path)) { sum.added += f.added; sum.removed += f.removed }
        return sum
      }, { added: 0, removed: 0 })
    }
    return { status, error: null, files, scanId }
  } catch (e) {
    return { status: null, error: errorText(e), files: null, accessBlocked: isSystemFailure(e) }
  }
}

/** Re-read Git status of a worktree; a request while one is running queues exactly one more. */
export function refreshGit(cwd: string, manual = false) {
  const k = wtKey(cwd)
  if (!manual && getState().git[k]?.accessBlocked) return
  if (!getState().loaded) return // workspaces unknown yet; the watchers run again once /state arrives
  // The projects folder and plain folders are not repositories: say so without asking git.
  if (isClipboardDirectory(cwd) || getState().workspaces.some((w) => (w.kind === 'root' || w.kind === 'folder') && wtKey(w.path) === k)) {
    if (!getState().git[k]) setState((s) => ({ git: { ...s.git, [k]: { status: null, error: 'не git-репозиторий', files: null } } }))
    return
  }
  const pending = inflight.get(k)
  if (pending) { again.add(k); return pending }
  const request = (async () => {
    do {
      again.delete(k)
      const info = await load(cwd, getState().git[k]?.status ? undefined : partial => {
        if (!again.has(k)) setState(s => ({ git: { ...s.git, [k]: partial } }))
      })
      setState((s) => {
        const check = s.gitChecks[k]
        let gitChecks = s.gitChecks
        if (check && (check.branch !== info.status?.branch || s.git[k]?.status && s.git[k].status?.originId !== info.status?.originId)) {
          gitChecks = { ...gitChecks }
          delete gitChecks[k]
        }
        return { git: { ...s.git, [k]: info }, gitChecks }
      })
      if (info.accessBlocked) { again.delete(k); break }
    } while (again.has(k))
  })().finally(() => inflight.delete(k))
  inflight.set(k, request)
  return request
}

export const useGit = (cwd: string | null) => useStore((s) => (cwd ? s.git[wtKey(cwd)] : undefined))
export const useGitPushes = (cwd: string | null) => useStore(s => cwd ? s.gitPushes[wtKey(cwd)] ?? 0 : 0)

export const branchCheckPeriod = 5 * 60_000
export function useBranchCheck(cwd: string, branch?: string | null) {
  const check = useStore(s => s.gitChecks[wtKey(cwd)])
  const pushes = useGitPushes(cwd)
  return check?.branch === branch && check?.pushes === pushes ? check : undefined
}

// Chat owns the timer. The panel shares the last check, never the working tree report.
export async function checkBranches<T extends BranchCheck>(cwd: string, branch: string, automatic: boolean, base?: string | null, compare = false) {
  const key = wtKey(cwd)
  const state = getState()
  const pushes = state.gitPushes[key] ?? 0
  const last = state.gitChecks[key]
  if (last?.branch === branch && last.pushes === pushes) {
    if (last.busy || automatic && last.data && (!base || last.data.base?.branch === base) && Date.now() - last.started < branchCheckPeriod) return
  }
  const request = { branch, pushes, busy: true, started: Date.now() }
  setState(s => ({ gitChecks: { ...s.gitChecks, [key]: request } }))
  try {
    const report = await api<T>('POST', compare ? '/git/compare' : '/git/freshness', { cwd, branch, automatic })
    if (getState().gitChecks[key] !== request) return
    if (report.branch !== branch) throw new Error('Ветка изменилась. Обновите Git.')
    const { head, current, base } = report
    const local = getState().git[key]?.status
    if (compare || current?.state === 'verified' && local?.upstream === 'origin/' + current.branch &&
        (local.ahead !== current.ahead || local.behind !== current.behind)) await refreshGit(cwd)
    if (getState().gitChecks[key] !== request) return
    const data = { branch, head, current, base }
    setState(s => ({ gitChecks: { ...s.gitChecks, [key]: { ...request, busy: false, data } } }))
    return report
  } catch (e) {
    if (getState().gitChecks[key] === request)
      setState(s => ({ gitChecks: { ...s.gitChecks, [key]: { ...request, busy: false, error: errorText(e) } } }))
  }
}

/** Keep a worktree's git state fresh: on first look and whenever a session there changes status (a turn ends). */
export function useGitWatch(cwd: string | null) {
  const pushes = useGitPushes(cwd)
  const sig = pushes + ':' + useStore((s) => (cwd ? s.sessions.filter((x) => wtKey(x.worktreePath || x.cwd) === wtKey(cwd)).map((x) => x.id + x.status).join() : ''))
  const loaded = useStore((s) => s.loaded)
  // back from a terminal tab (a change made by hand) or from another window: the panel must not stay stale
  const tab = useStore(activeTabOfView)
  const previous = useRef<{ cwd: string | null; sig: string; loaded: boolean; tab: string | null } | null>(null)
  useEffect(() => {
    const before = previous.current
    previous.current = { cwd, sig, loaded, tab }
    if (!cwd || !loaded) return
    const navigationOnly = before?.cwd === cwd && before.sig === sig && before.loaded
    const fromTerminal = before?.tab?.startsWith('s:') && getState().sessions.some((s) => s.kind === 'terminal' && s.id === before.tab?.slice(2))
    // Files and diffs revalidate on activation. File saves refresh Git directly.
    const fromFile = before?.tab?.startsWith('d:') || before?.tab?.startsWith('f:')
    const toFile = tab?.startsWith('d:') || tab?.startsWith('f:')
    if (navigationOnly && !fromTerminal && (fromFile || toFile) && (inflight.has(wtKey(cwd)) || getState().git[wtKey(cwd)]?.status)) return
    if (!before?.cwd || before.cwd === cwd || !before.loaded) { refreshGit(cwd); return }
    // Ignore worktrees only passed through during a quick navigation.
    const timer = window.setTimeout(() => refreshGit(cwd), 50)
    return () => window.clearTimeout(timer)
  }, [cwd, sig, loaded, tab])
  useGitOnReturn(cwd)
}

export const diffOf = (files: DiffFile[] | null | undefined, path: string) => {
  const p = path.replace(/\\/g, '/')
  return files?.find((f) => f.path === p || f.oldPath === p)
}

export function splitPath(path: string) {
  const p = path.replace(/\\/g, '/')
  const cut = p.lastIndexOf('/')
  return { dir: cut > 0 ? p.slice(0, cut) : '', name: p.slice(cut + 1) }
}

/** Letters as editors show them: untracked is U (green), a merge conflict is C (red). */
export const gsLetter = (s: string) => (s === '?' ? 'U' : s === 'U' ? 'C' : s)

export function useRelatedWorktrees(cwd: string, focus: string | null) {
  const sessions = useStore((s) => s.sessions)
  const workspaces = useStore((s) => s.workspaces)
  const lists = useStore((s) => s.worktrees)
  // the chat on screen (and its helpers): the folder holds every chat's work, the panel shows this one's
  const here = useMemo(() => {
    const parent = focus && sessions.find((x) => x.id === focus)
    return parent ? [parent, ...descendants(sessions, parent.id).map((n) => n.s)] : sessions.filter((x) => normPath(x.cwd) === normPath(cwd))
  }, [sessions, focus, cwd])
  const transcripts = useTranscriptContext(here, !!focus)
  const messages = useMemo(() => here.flatMap((x) => transcripts[x.id] ?? []), [here, transcripts])
  const running = here.some((x) => x.status === 'running')
  // every project's worktrees (an agent makes its own, e.g. <repo>-worktrees\KEY): which of them its edits are in
  const gitIds = workspaces.filter((w) => w.isGit && (!w.kind || w.kind === 'repo')).map((w) => w.id)
  const missing = gitIds.filter(id => !lists[id]).join()
  const newPlacements = here.filter(s => s.workspaceId && s.worktreePath && lists[s.workspaceId] &&
    !lists[s.workspaceId].some(w => wtKey(w.path) === wtKey(s.worktreePath!)))
  const placementKey = JSON.stringify(newPlacements.map(s => [s.workspaceId, wtKey(s.worktreePath!)]).sort())
  useEffect(() => {
    const changed = (JSON.parse(placementKey) as [string, string][]).map(([id]) => id)
    void loadWorktreesOf([...new Set([...missing.split(',').filter(Boolean), ...changed])])
  }, [missing, placementKey])
  const rows = new Map<string, { path: string; branch: string | null; repo?: string; dirty?: number | null; edited?: boolean }>()
  for (const [wsId, list] of Object.entries(lists)) {
    for (const w of list) {
      const own = here.some((x) => x.id === w.meta?.createdBySession || wtKey(x.worktreePath || x.cwd) === wtKey(w.path))
      if (!own) continue
      rows.set(normPath(w.path), { path: w.path, branch: w.branch, repo: workspaces.find((x) => x.id === wsId)?.name, dirty: w.dirty })
    }
  }
  // what the agents here edit (also right in a project, without a worktree) and only read, from their steps
  const roots: Root[] = [
    ...workspaces.filter((w) => w.isGit && (!w.kind || w.kind === 'repo')).map((w) => ({ path: w.path, name: w.name })),
    ...Object.entries(lists).flatMap(([wsId, list]) => list.map((w) => ({ path: w.path, name: workspaces.find((x) => x.id === wsId)?.name ?? basename(w.path), branch: w.branch }))),
  ]
  const touched = touchedRoots(messages.filter((m) => m.tool?.status === 'ok'), roots, new Map(here.map((x) => [x.id, x.cwd])))
  for (const r of touched.edited) {
    const known = rows.get(normPath(r.path))
    const w = Object.values(lists).flat().find((x) => normPath(x.path) === normPath(r.path))
    rows.set(normPath(r.path), known ? { ...known, edited: true } : { path: r.path, branch: r.branch ?? w?.branch ?? null, repo: r.name, dirty: w?.dirty, edited: true })
  }
  // a fresh worktree of the agent is not in the lists yet: reload them when its edits land outside every known project
  useEffect(() => { if (touched.outside) void loadWorktreesOf(gitIds) }, [touched.outside]) // eslint-disable-line react-hooks/exhaustive-deps
  const list = [...rows.values()]
  return { here, messages, transcripts, list, running, workspaces, seen: touched.seen.filter((r) => !rows.has(normPath(r.path))) }
}
