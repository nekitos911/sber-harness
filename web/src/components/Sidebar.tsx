import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowUp, Bot, Check, CircleHelp, ClipboardCheck, ChevronDown, Ellipsis, Folder, FolderTree, GripVertical, TriangleAlert, GitCompareArrows, GitPullRequest, Pin, ChevronRight, FolderGit2, FolderPlus, GitBranch, House, Inbox, MessageCircle, MessageSquarePlus, Moon, Play, Search, Settings, SquareKanban, SquareTerminal, Sun, X } from 'lucide-react'
import { activeTabOfView, containingWorktree, getState, useFeature, openDialog, openScreen, openSession, openWorktree, setState, useActiveCwd, useStore, useThrottledStore, wtKey, type Screen } from '../store'
import { archiveSession, dismissSession, renameSession, sessionMenu, unseenDone, unseenReply } from '../lib/sessionActions'
import { loadWorktrees, sameJson } from '../ws'
import { api } from '../api'
import { runJob } from '../lib/jobs'
import { useCurrentTool, useStateLine } from '../lib/live'
import { dur, sessionIndicatorState, sessionVisualState } from '../lib/sessionState'
import { modelLabel, normModels, useSettings } from '../lib/agents'
import { sidebarModel, standaloneRegistryAgents } from '../lib/sidebarAgents'
import { isLegacyArchivedSubagent, showFinishedSubagents, splitSubagents } from '../lib/finishedSubagents'
import { basename, plural, relTime, subTitle, tokens } from '../lib/format'
import { loadDraft, saveDraft } from '../lib/draft'
import { newChat } from '../lib/actions'
import type { Session, SubAgent, Task, Workspace, Worktree } from '../types'
import { compareChats, compareRows, filteredOut, keepOrder, matchesProject, moveTo, orderProjects, pinnedChats, prGroup, PR_GROUPS, staleChat, statusGroup, STATUS_GROUPS, turnStarts, type SbPrefs, type SortBy, type TurnStarts } from '../lib/sidebarPrefs'
import type { VisualState } from '../lib/sessionState'
import { loadPr } from '../lib/pr'
import { setSbPrefs, useSbPrefs, WorkspaceParams } from './WorkspaceParams'
import { Skeleton, StatusIcon, SubStateIcon, statusText } from './bits'
import { Button, isMenuKey, Menu, Popover } from './ui'
import { ideEnabled, isUnread, projectMenu, worktreeMenu } from './WorktreeMenu'
import { useNow } from '../lib/useNow'
import { useRail } from '../lib/useMedia'
import { doneForReview, listedChat, pendingCount, unreadCount } from '../lib/pending'
import { loadPrsMine } from '../lib/prsMine'

const depth = (d: number) => ({ '--depth': d }) as CSSProperties
const APP_START = Date.now() // rows for sessions born after this animate in; the initial list does not
const CHAT_PREVIEW = 4
const CHAT_PAGE = 20
const isFolder = (ws: Workspace) => !ws.isGit || ws.kind === 'folder' || ws.kind === 'root'

const activate = (fn: () => void, menu?: () => void) => (e: KeyboardEvent) => {
  if (e.target !== e.currentTarget) return
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn() }
  if (menu && isMenuKey(e)) { e.preventDefault(); menu() }
}

export function Sidebar() {
  const workspaces = useStore((s) => s.workspaces)
  const sessions = useThrottledStore((s) => s.sessions, 500) // twice a second is enough for a list; not every streamed event
  const pending = useStore((s) => pendingCount(s.sessions, s.tasks, s.notifications)) // «Ждёт меня»
  const unread = useStore((s) => unreadCount(s.notifications, s.sessions))
  const now = useNow()
  const scheme = useStore((s) => s.scheme)
  const width = useStore((s) => s.sidebarWidth)
  const [query, setQuery] = useState('')
  const search = query.trim().toLowerCase()
  const filtering = !!search

  // the same set as the Agents screen: listed chats; «работают» = running, starting or silent
  const agents = sessions.filter(listedChat)
  const running = agents.filter((s) => BUSY.has(sessionVisualState(s)) || sessionVisualState(s) === 'stalled').length
  // my open PRs across repositories (GET /api/prs, feature prs-mine), else the open PRs of tasks
  const minePrs = useStore((s) => { const m = s.prsMine.mine; return m && typeof m === 'object' && 'items' in m ? m.items.filter((p) => p.state === 'open').length : null })
  const taskPrs = useStore((s) => s.tasks.filter((t) => t.pr?.state === 'open').length)
  const prsMineOn = useFeature('prs-mine')
  const settings = useSettings()
  const loadMine = prsMineOn && !!settings && settings.integrations?.pr?.active !== false
  useEffect(() => { if (loadMine) loadPrsMine('mine', true) }, [loadMine])
  const openPrs = (loadMine ? minePrs : null) ?? taskPrs
  // the same chats as «Ждут вас» below (a question, a permission, a login; failed or cut in the last day)
  const review = useReviewIds(sessions)
  // …minus a plain answer not opened yet («ответил»): «Агенты» does not count it as waiting (128 here, 0 there)
  const waiting = agents.filter((s) => { const v = sessionVisualState(s); return v !== 'stalled' && (!!WAITS[v] || review.has(s.id)) && needsYou(s, now, review) }).length
  const allWorktrees = useStore((s) => s.worktrees)
  const leaving = useLeaving(sessions)
  const sbp = useSbPrefs() // «Чаты из CLI», «Скрывать чаты старше» in the workspace parameters
  const openTab = useStore(activeTabOfView)
  const ageMinute = sbp.chatsMaxAgeDays ? Math.floor(now / 60000) : 0
  const turns = useRef<TurnStarts>(new Map())
  const tree = useMemo(() => {
    turns.current = turnStarts(turns.current, sessions) // idempotent: safe however often the memo runs
    return buildTree(sessions.filter((s) => !s.continuityRootId && (!s.archived || leaving.has(s.id)) && (sbp.showCli || s.origin !== 'cli') &&
      (filtering || openTab === `s:${s.id}` || !staleChat(sbp, s, ageMinute * 60000))), search, allWorktrees, workspaces, sbp.sort, turns.current,
    sessions.filter(isLegacyArchivedSubagent))
  }, [sessions, filtering, search, allWorktrees, workspaces, leaving, sbp, openTab, ageMinute])
  const rootWs = workspaces.find((w) => w.kind === 'root')
  const configuredRoot = settings?.workspaces?.root
  const chatRoot = configuredRoot && rootWs && wtKey(configuredRoot) === wtKey(rootWs.path) ? rootWs : undefined
  const projects = workspaces.filter((w) => w.kind !== 'root')
  const prefs = sbp
  // Nothing changes place under the pointer: the order catches up when it leaves the tree.
  const [hold, setHold] = useState(false)
  useMemo(() => noteWorktrees(allWorktrees), [allWorktrees])
  // The projects folder's agents make worktrees in any project: lists of folded projects too, read again when a turn
  // there starts or ends (the only way a new worktree shows before someone opens its project).
  const gitIds = projects.filter((w) => !isFolder(w)).map((w) => w.id).join()
  const runningFolders = tree.all.filter((s) => {
    if (!BUSY.has(sessionVisualState(s))) return false
    const owner = workspaces.find((w) => w.id === tree.owner(s))
    return owner && isFolder(owner)
  }).map((s) => s.id).sort().join()
  const previousFolderRuns = useRef('')
  useEffect(() => {
    if (runningFolders || previousFolderRuns.current) void refreshWorktrees(gitIds.split(',').filter(Boolean))
    previousFolderRuns.current = runningFolders
  }, [gitIds, runningFolders])
  // every row reads this context: a new Map on each worktree reload (a turn starting or ending) redrew all of them
  const made = Object.values(allWorktrees).flat().filter((w) => (w.meta?.createdBy ?? w.createdBy) === 'agent' && w.meta?.createdBySession)
  const madeKey = made.map((w) => `${w.meta?.createdBySession}>${w.path}>${w.meta?.label ?? ''}`).join('|')
  const madeBy = useMemo(() => {
    const m = new Map<string, Worktree[]>()
    for (const w of made) m.set(w.meta!.createdBySession!, [...(m.get(w.meta!.createdBySession!) ?? []), w])
    return m
  }, [madeKey]) // eslint-disable-line react-hooks/exhaustive-deps
  // by turn starts; a worktree's own time (git touches, read with the list) only where no chat is
  const lastOf = (ws: Workspace) => Math.max(0, ...tree.all.filter((x) => tree.owner(x) === ws.id).map(tree.turnAt), ...(allWorktrees[ws.id] ?? []).filter((w) => !w.sessions).map((w) => w.lastActivityAt ?? 0))
  const ordered = useHeld(orderProjects(projects, prefs, lastOf), (w) => w.id, hold && prefs.order !== 'manual') // a drag shows at once
  const listed = ordered.filter((w) => !prefs.hiddenProjects.includes(w.id) && (prefs.folders || !isFolder(w)))
  const searchHit = (ws: Workspace) => matchesProject(ws, search) || tree.roots.some((s) => tree.owner(s) === ws.id)
  const shownProjects = filtering ? listed.filter(searchHit) : listed
  const visibleProjectIds = new Set(listed.map((w) => w.id))
  if (rootWs && prefs.folders) visibleProjectIds.add(rootWs.id)
  const hiddenChats = !filtering && (!prefs.showCli || prefs.chatsMaxAgeDays) ? sessions.filter((s) => {
    if (s.kind !== 'chat' || s.archived || s.virtual || s.system) return false
    const owner = tree.owner(s)
    if (owner && !visibleProjectIds.has(owner)) return false
    return (!prefs.showCli && s.origin === 'cli') || (openTab !== `s:${s.id}` && staleChat(prefs, s, ageMinute * 60000))
  }).length : 0
  const grouped = prefs.group !== 'project' && !filtering
  // «Порядок проектов → Вручную»: drag the grip, or use Alt+↑/↓ on the title.
  const manual = prefs.order === 'manual' && prefs.group === 'project' && !filtering
  const ids = ordered.map((w) => w.id)
  const draggingProject = useRef<string | null>(null)
  const drag = (ws: Workspace) => {
    if (!manual || shownProjects.length < 2) return undefined
    const index = shownProjects.indexOf(ws)
    const canStep = (dir: -1 | 1) => !!shownProjects[index + dir]
    return {
      canStep,
      start: () => { draggingProject.current = ws.id },
      finish: () => { draggingProject.current = null },
      dropSide: () => {
        const from = ids.indexOf(draggingProject.current ?? '')
        const to = ids.indexOf(ws.id)
        return from === to || from < 0 ? null : from < to ? 'after' as const : 'before' as const
      },
      onMove: (id: string) => setSbPrefs({ projectOrder: moveTo(ids, id, ws.id) }),
      onStep: (dir: -1 | 1) => {
        if (canStep(dir)) setSbPrefs({ projectOrder: moveTo(ids, ws.id, shownProjects[index + dir].id) })
      },
    }
  }

  return (
    <nav className="sidebar" aria-label="Навигация">
      <div className="sb-search">
        <Search aria-hidden />
        <input className="input" type="search" placeholder="Поиск чатов и проектов" aria-label="Поиск по сессиям и проектам" value={query} onChange={(e) => setQuery(e.target.value)} />
        <WorkspaceParams projects={projects} />
      </div>

      <div className="nav">
        <SidebarNewChat root={chatRoot} />
        <NavItem screen="home" icon={<House />} label="Главная" />
        <NavItem screen="board" icon={<SquareKanban />} label="Задачи" />
        <NavItem
          screen="agents"
          icon={<Bot />}
          label="Агенты"
          end={(running > 0 || waiting > 0) && (
            <span className="nav-dots">
              {running > 0 && <SidebarCount nav tone="run" icon={<Play aria-hidden />} count={running} label={`Работают: ${running}`} />}
              {waiting > 0 && <SidebarCount nav tone="wait" icon={<CircleHelp aria-hidden />} count={waiting} label={`Ждут вас: ${waiting}`} />}
            </span>
          )}
        />
        <NavItem screen="prs" icon={<GitPullRequest />} label="Пулл-реквесты" end={openPrs > 0 && <SidebarCount nav icon={<GitPullRequest aria-hidden />} count={openPrs} label={minePrs !== null ? `Моих открытых PR: ${openPrs}` : `Открытых PR задач: ${openPrs}`} />} />
        <NavItem screen="inbox" icon={<Inbox />} label="Входящие" end={pending > 0 ? <SidebarCount nav tone="wait" icon={<CircleHelp aria-hidden />} count={pending} label={`Вопросы, разрешения и результаты во входящих: ${pending}`} />
          : unread > 0 && <SidebarCount nav icon={<MessageCircle aria-hidden />} count={unread} label={`Непрочитанные уведомления: ${unread}`} />} />
      </div>

      <SidebarSearch.Provider value={search}><MixedAgents.Provider value={new Set(tree.all.map((x) => x.agent)).size > 1}>
      <HoldOrder.Provider value={hold}><MadeBy.Provider value={madeBy}>
      <div className="tree" aria-label="Проекты и сессии" onPointerEnter={() => setHold(true)} onPointerLeave={() => setHold(false)}>
        <PinnedSection sessions={sessions} workspaces={workspaces} worktrees={allWorktrees} tree={tree} />
        {!filtering && <AttentionSection tree={tree} />}
        {!filtering && <WorkingSection tree={tree} sessions={sessions} />}
        {rootWs && prefs.folders && (!filtering || searchHit(rootWs)) && <ProjectNode key={rootWs.id} ws={rootWs} tree={tree} query={search} activeTab={openTab} />}
        <div className="sb-head">
          <span>Проекты <span className="num">· {projects.length}</span></span>
          <div className="sb-project-tools">
            {projects.some(w => w.isGit) && <button type="button" className="icon-btn icon-btn-sm" aria-label="Рабочие деревья" data-tip="Обзор рабочих деревьев"
              onClick={() => openDialog({ kind: 'wt-cleanup' })}><FolderTree aria-hidden /></button>}
            <button type="button" className="icon-btn icon-btn-sm" data-tip="Добавить проект" aria-label="Добавить проект" onClick={() => openDialog({ kind: 'workspace' })}>
              <FolderPlus />
            </button>
          </div>
        </div>
        {grouped ? (
          <>
            <GroupedWorktrees projects={listed.filter((w) => !isFolder(w))} tree={tree} />
            {listed.filter(isFolder).map((ws) => <ProjectNode key={ws.id} ws={ws} tree={tree} query={search} activeTab={openTab} />)}
          </>
        ) : shownProjects.map((ws) => <ProjectNode key={ws.id} ws={ws} tree={tree} query={search} activeTab={openTab} drag={drag(ws)} />)}
        {filtering && shownProjects.length === 0 && <div className="tree-note">Проекты не найдены</div>}
        {tree.loose.length > 0 && <OutsideProjects tree={tree} activeTab={openTab} />}
        {tree.system.length > 0 && <SystemGroup sessions={tree.system} />}
        {workspaces.length === 0 && (
          <div className="sb-empty">
            <p>Добавьте папку проекта: агенты работают в её рабочих деревьях.</p>
            <button type="button" className="btn btn-sm" onClick={() => openDialog({ kind: 'workspace' })}>
              <FolderPlus />
              Добавить проект
            </button>
          </div>
        )}
        {hiddenChats > 0 && <button type="button" className="tree-row tree-more" style={depth(0)}
          onClick={() => setSbPrefs({ showCli: true, chatsMaxAgeDays: 0 })}>
          <Ellipsis aria-hidden /><span>Показать скрытые чаты ({hiddenChats})</span>
        </button>}
      </div>
      </MadeBy.Provider></HoldOrder.Provider>
      </MixedAgents.Provider></SidebarSearch.Provider>

      <div className="sb-foot">
        <NavItem screen="settings" icon={<Settings />} label="Настройки" />
        <span className="grow" />
        <button
          type="button"
          className="icon-btn"
          data-tip={scheme === 'dark' ? 'Светлая тема' : 'Тёмная тема'}
          aria-label={scheme === 'dark' ? 'Включить светлую тему' : 'Включить тёмную тему'}
          onClick={() => setState({ theme: scheme === 'dark' ? 'light' : 'dark' })}
        >
          {scheme === 'dark' ? <Sun /> : <Moon />}
        </button>
      </div>

      <button
        type="button"
        className="sb-resize"
        aria-label="Ширина боковой панели"
        data-tip="Потяните, чтобы изменить ширину"
        onPointerDown={(e) => {
          const startX = e.clientX
          const el = e.currentTarget
          el.setPointerCapture(e.pointerId)
          const move = (ev: PointerEvent) => setState({ sidebarWidth: clampWidth(width + ev.clientX - startX) })
          const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up) }
          el.addEventListener('pointermove', move)
          el.addEventListener('pointerup', up)
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') setState({ sidebarWidth: clampWidth(width - 16) })
          if (e.key === 'ArrowRight') setState({ sidebarWidth: clampWidth(width + 16) })
        }}
      />
    </nav>
  )
}

/** Sessions archived just now (by the server too): kept ~180 ms so their rows slide out instead of vanishing. */
function useLeaving(sessions: Session[]): Set<string> {
  const prev = useRef(new Map<string, boolean>())
  const [leaving, setLeaving] = useState<Set<string>>(() => new Set())
  useEffect(() => {
    const now = new Set<string>()
    for (const s of sessions) if (s.archived && prev.current.get(s.id) === false) now.add(s.id)
    prev.current = new Map(sessions.map((s) => [s.id, !!s.archived]))
    if (!now.size) return
    setLeaving((l) => new Set([...l, ...now]))
    // not cleared on the next run: sessions change every few ms while agents stream, and the row must still go
    window.setTimeout(() => setLeaving((l) => new Set([...l].filter((id) => !now.has(id)))), 180)
  }, [sessions])
  return leaving
}

const clampWidth = (w: number) => Math.round(Math.min(520, Math.max(220, w)))

/** `list`, kept in the order it had on the last render while `hold` (the pointer is over the tree). */
function useHeld<T>(list: T[], key: (x: T) => string, hold: boolean): T[] {
  const last = useRef<string[]>([])
  const out = hold ? keepOrder(list, key, last.current) : list
  last.current = out.map(key)
  return out
}

// Worktrees that appeared while the app is open (an agent or the person just made them): path → first seen.
// A worktree the harness made carries meta.createdAt (server markWorktree): that survives a reload.
const knownWt = new Map<string, Set<string>>()
const bornAt = new Map<string, number>()
const FRESH = 15 * 60_000
function noteWorktrees(all: Record<string, Worktree[]>) {
  for (const [id, list] of Object.entries(all)) {
    if (!list.length) continue // a failed read: no baseline, or everything would look new
    for (const w of list) {
      const made = (w.meta as { createdAt?: number } | undefined)?.createdAt
      if (made && !bornAt.has(wtKey(w.path))) bornAt.set(wtKey(w.path), made)
    }
    const known = knownWt.get(id)
    const paths = list.map((w) => wtKey(w.path))
    if (known) for (const p of paths) if (!known.has(p) && !bornAt.has(p)) bornAt.set(p, Date.now())
    knownWt.set(id, new Set([...(known ?? []), ...paths]))
  }
}
const isFresh = (path: string, now: number) => now - (bornAt.get(wtKey(path)) ?? -Infinity) < FRESH

/** Plain lists (one git call each) of these projects; the git facts an open project already read (dirty, ahead) stay. */
async function refreshWorktrees(ids: string[]) {
  if (!ids.length) return
  const lists = await Promise.all(ids.map((id) => api<Worktree[]>('GET', `/workspaces/${encodeURIComponent(id)}/worktrees`).catch(() => null)))
  setState((s) => {
    const next = { ...s.worktrees }
    let changed = false
    ids.forEach((id, i) => {
      const list = lists[i]
      if (!Array.isArray(list)) return
      const old = new Map((s.worktrees[id] ?? []).map((w) => [wtKey(w.path), w]))
      const merged = list.map((w) => { const o = old.get(wtKey(w.path)); return o && w.dirty == null ? { ...w, dirty: o.dirty, ahead: o.ahead } : w })
      if (!sameJson(s.worktrees[id], merged)) { next[id] = merged; changed = true }
    })
    return changed ? { worktrees: next } : {}
  })
}

function SidebarNewChat({ root }: { root?: Workspace }) {
  const folders = useFeature('folders')
  const label = root ? 'Новый чат' : 'Новый чат…'
  return <button type="button" className="nav-item sb-new-chat" aria-label={root ? 'Новый чат в общей папке' : label}
    aria-description={root?.path} data-tip={root ? `Новый чат в общей папке\n${root.path}` : label}
    onClick={() => {
      if (root) void newChat({ cwd: root.path, workspaceId: root.id })
      else openDialog({ kind: folders ? 'folder-chat' : 'chat' })
    }}>
    <MessageSquarePlus aria-hidden />
    <span className="sb-new-chat-label">{label}</span>
    {root && <span className="sb-new-chat-place ellipsis">Общая папка</span>}
  </button>
}

function NavItem({ screen, icon, label, end }: { screen: Screen; icon: ReactNode; label: string; end?: ReactNode }) {
  const active = useStore((s) => s.view.kind === 'screen' && s.view.screen === screen)
  const rail = useRail() // icons only: the name comes as a tooltip
  return (
    <button type="button" className="nav-item" aria-current={active ? 'page' : undefined} data-tip={rail ? label : undefined} onClick={() => openScreen(screen)}>
      {icon}
      {label}
      {end && <span className="end">{end}</span>}
    </button>
  )
}

interface Tree {
  owner: (s: Session) => string | null // the project a session shows under: the one whose worktree it runs in, else its workspaceId
  roots: Session[] // chats without a (living) parent; workers hang under their coordinator
  kids: Map<string, Session[]>
  loose: Session[] // roots that match no workspace
  terminals: Session[] // shell tabs: counted on their worktree row, not listed
  system: Session[] // harness-internal sessions: «Служебное»
  all: Session[] // every listed chat (roots and their workers), for the attention section
  turnAt: (s: Session) => number // when it last started a turn: what the activity orders go by
}

/** The worktree a session belongs to: worktreePath from the server, else the longest known worktree containing its cwd. */
function worktreeOf(s: Session, paths: string[]): string | null {
  const path = s.worktreePath || containingWorktree(s.cwd, paths)
  return path ? wtKey(path) : null
}

function buildTree(sessions: Session[], query: string, worktrees: Record<string, Worktree[]>, workspaces: Workspace[], sort: SortBy, turns: TurnStarts, legacy: Session[]): Tree {
  // A known worktree decides the project (a folder workspace may contain another project's worktrees).
  const byPath = new Map<string, string>()
  for (const [id, list] of Object.entries(worktrees)) for (const w of list) byPath.set(wtKey(w.path), id)
  for (const ws of workspaces) if (ws.kind !== 'root') byPath.set(wtKey(ws.path), ws.id)
  const paths = [...byPath.keys()]
  const projectIds = new Set(workspaces.map((w) => w.id))
  const owner = (s: Session) => {
    const w = worktreeOf(s, paths)
    const id = (w && byPath.get(w)) || s.workspaceId
    return id && projectIds.has(id) ? id : null
  }
  const system = sessions.filter((s) => s.system)
  const listed = sessions.filter((s) => !s.system)
  const terminals = listed.filter((s) => s.kind === 'terminal')
  const chats = listed.filter((s) => s.kind !== 'terminal')
  const byId = new Map(chats.map((s) => [s.id, s]))
  const sorted = [...chats].sort((a, b) => a.createdAt - b.createdAt)
  const kids = new Map<string, Session[]>()
  for (const s of sorted) {
    if (s.parentId && byId.has(s.parentId)) kids.set(s.parentId, [...(kids.get(s.parentId) ?? []), s])
  }
  for (const s of legacy) {
    if (s.parentId && byId.has(s.parentId) && !byId.has(s.id)) kids.set(s.parentId, [...(kids.get(s.parentId) ?? []), s])
  }
  let roots = sorted.filter((s) => !s.parentId || !byId.has(s.parentId)).sort(compareChats(sort))
  if (query) {
    const projects = new Set(workspaces.filter((w) => matchesProject(w, query)).map((w) => w.id))
    const hit = (s: Session): boolean =>
      projects.has(owner(s) ?? '') ||
      [s.title, s.agent, s.cliModel ?? '', s.model ?? '', s.taskId ?? '', s.branch ?? '', s.cwd].some((v) => v.toLowerCase().includes(query)) ||
      (kids.get(s.id) ?? []).some(hit)
    roots = roots.filter(hit)
  }
  return { owner, roots, kids, loose: roots.filter((s) => !owner(s)), terminals, system, all: sorted, turnAt: (s) => turns.get(s.id)?.at ?? s.lastActivityAt }
}

const WAITS: Partial<Record<VisualState, string>> = {
  waiting_permission: 'Решить запрос', waiting_answer: 'Ответить', auth: 'Войти',
  stalled: 'Проверить вывод', error: 'Посмотреть ошибку', interrupted: 'Проверить сессию',
}
const DAY = 24 * 3600_000
/** «Ждут вас»: waits for the person (or is silent), or failed / was cut in the last day. */
const needsYou = (s: Session, now: number, review?: Map<string, 'result' | 'issue'>) => {
  const v = sessionVisualState(s)
  const seen = (s.dismissedAt ?? 0) >= s.lastActivityAt
  // its work is over and waits for a look: an unread «готово» / «не выполнена» / «закончил ход без отчёта» in the Inbox
  if (review?.has(s.id) && !s.archived && !seen && !['running', 'starting', 'stalled'].includes(v)) return true
  const settled = v === 'error' || v === 'interrupted' // nothing to answer: seen («×») or older than a day, it goes
  return !!WAITS[v] && (!settled || (!s.archived && now - s.lastActivityAt < DAY && !seen))
}

/** One actionable signal per session or task, derived from its current state. */
function useReviewIds(sessions: Session[]): Map<string, 'result' | 'issue'> {
  const notifications = useStore((s) => s.notifications)
  const tasks = useStore((s) => s.tasks)
  return useMemo(() => {
    const bySession = new Map(sessions.map((s) => [s.id, s]))
    const byTask = new Map(tasks.map((t) => [t.id, t]))
    const signals = new Map<string, 'result' | 'issue'>()
    const seenTasks = new Set<string>()
    for (let i = notifications.length - 1; i >= 0; i--) {
      const n = notifications[i]
      if (n.read || !n.sessionId || !['done', 'failed', 'escalation'].includes(n.kind)) continue
      const conversation = bySession.get(n.sessionId)
      const task = n.taskId ? byTask.get(n.taskId) : undefined
      const target = n.kind === 'done' && task?.assigneeSessionId ? bySession.get(task.assigneeSessionId) ?? conversation : conversation
      if (!target || target.archived || signals.has(target.id)) continue
      if (n.kind === 'done') {
        if (task ? !doneForReview(task) : target.report?.status !== 'done') continue
        if (n.taskId && seenTasks.has(n.taskId)) continue
        if (n.taskId) seenTasks.add(n.taskId)
      }
      signals.set(target.id, n.kind === 'done' ? 'result' : 'issue')
    }
    return signals
  }, [notifications, sessions, tasks])
}

/** «×» in «Ждут вас»: seen, the chat itself stays. */
const dismiss = dismissSession

/** «Ждут вас»: every chat waiting for a person (or silent, or failed in the last day), longest waiting first; the tree stays calm. */
function AttentionSection({ tree }: { tree: Tree }) {
  const workspaces = useStore((s) => s.workspaces)
  const now = useNow()
  const review = useReviewIds(tree.all)
  const [all, setAll] = useState(false)
  const list = tree.all
    .filter((s) => needsYou(s, now, review))
    .sort((a, b) => (a.lastEventAt ?? a.lastActivityAt) - (b.lastEventAt ?? b.lastActivityAt))
  if (!list.length) return null
  // dozens of answered chats pushed the projects off screen (and redrew every row twice a second): the rest behind «Ещё N»
  const shown = all ? list : list.slice(0, ATTENTION_PREVIEW)
  return (
    <section className="attention" aria-label="Ждут вас">
      <div className="attention-head">Ждут вас <span className="num">· {list.length}</span></div>
      {shown.map((s) => {
        const ws = workspaces.find((w) => w.id === tree.owner(s))
        const where = [ws?.kind === 'root' ? basename(ws.path) : ws?.name, s.branch ?? (ws && wtKey(ws.path) !== wtKey(s.cwd) ? basename(s.cwd) : null)].filter(Boolean).join(' · ')
        const v = sessionVisualState(s)
        const signal = review.get(s.id)
        const state = v === 'stalled' ? `${WAITS.stalled} · ${dur(now - (s.lastEventAt ?? s.lastActivityAt))}` : WAITS[v] ?? (signal === 'issue' ? 'Посмотреть ошибку' : 'Проверить результат')
        return <AttentionRow key={s.id} s={s} where={where} state={state} signal={signal} />
      })}
      {list.length > ATTENTION_PREVIEW && (
        <button type="button" className="tree-row tree-more" style={depth(0)} aria-expanded={all} onClick={() => setAll(!all)}>
          <Ellipsis aria-hidden />
          {all ? 'Свернуть' : `Ещё ${list.length - ATTENTION_PREVIEW}`}
        </button>
      )}
    </section>
  )
}

const ATTENTION_PREVIEW = 8

const AttentionRow = memo(function AttentionRow({ s, where, state, signal }: { s: Session; where: string; state: string; signal?: 'result' | 'issue' }) {
  const v = sessionVisualState(s)
  return (
    <div className="tree-row tree-sess attention-row" role="button" tabIndex={0} style={depth(0)} data-s={v} aria-label={`${s.title || s.id}: ${state}`}
      data-tip={`${state}: ${s.title || s.id}`} onClick={() => openSession(s.id)} onKeyDown={activate(() => openSession(s.id))}>
      <span aria-hidden="true">
        {!WAITS[v] && signal === 'result' ? <ClipboardCheck className="st attention-review" />
          : !WAITS[v] && signal === 'issue' ? <TriangleAlert className="st attention-issue" /> : <StatusIcon session={s} />}
      </span>
      <span className="label"><span className="sess-mainline"><strong className="sess-l1">{s.title || s.id}{where && <span className="sess-doing"> · {where}</span>}</strong><SessionModel session={s} /></span></span>
      <span className="sess-state">{state}</span>
      {(v === 'error' || v === 'interrupted' || !WAITS[v]) && (
        <button type="button" className="icon-btn icon-btn-sm attention-x" aria-label={`Убрать «${s.title || s.id}» из «Ждут вас»`} data-tip="Убрать из «Ждут вас» (чат останется)"
          onClick={(e) => { e.stopPropagation(); void dismiss(s) }} onKeyDown={(e) => e.stopPropagation()}><X /></button>
      )}
    </div>
  )
})

/** «Закреплённые»: the chats the person pinned (chat menu → «Закрепить вверху»), in the order they were pinned. */
function PinnedSection({ sessions, workspaces, worktrees, tree }: {
  sessions: Session[]; workspaces: Workspace[]; worktrees: Record<string, Worktree[]>; tree: Tree
}) {
  const list = pinnedChats(sessions)
  const trees = new Map<string, { ws: Workspace; wt: Worktree }>()
  for (const ws of workspaces) {
    for (const wt of worktrees[ws.id] ?? []) {
      if (wt.meta?.pinned && !wt.orphan) trees.set(wtKey(wt.path), { ws, wt })
    }
  }
  if (!list.length && !trees.size) return null
  return (
    <section className="attention attention-pin" aria-label="Закреплённые">
      <div className="attention-head"><Pin aria-hidden />Закреплённые</div>
      {list.map((s) => <SessionRow key={s.id} s={s} nested={false} level={0} />)}
      {[...trees].map(([key, { ws, wt }]) => {
        const here = tree.roots.filter(s => tree.owner(s) === ws.id && worktreeOf(s, [key]) === key)
        const terminals = tree.terminals.filter(s => tree.owner(s) === ws.id && worktreeOf(s, [key]) === key)
        return <WorktreeRow key={key} ws={ws} wt={wt} sessions={here} terminals={terminals} dup={false}
          kids={tree.kids} active={false} states={withKids(here, tree.kids).map(sessionVisualState)} project={ws.name} pinned />
      })}
    </section>
  )
}

function WorkingSection({ tree, sessions }: { tree: Tree; sessions: Session[] }) {
  const [open, setOpen] = useState(false)
  // a chat whose own turn is over but whose sub-agent still works is at work too (it waits for that answer)
  const parentsOfWorking = new Set(sessions.filter((x) => x.parentId && !x.archived && x.status === 'running').map((x) => x.parentId!))
  // …and so is one whose background command (mvn test…) still runs: its end wakes the agent
  const list = tree.all.filter((s) => listedChat(s) && (BUSY.has(sessionVisualState(s)) || parentsOfWorking.has(s.id) || !!s.bgShells?.length))
  if (!list.length) return null
  const families = new Map<string, { parent: Session; children: Session[] }>()
  if (open) {
    const byId = new Map(sessions.map((s) => [s.id, s]))
    for (const s of list) {
      let parent = s
      const seen = new Set([s.id])
      while (parent.parentId && !seen.has(parent.parentId)) {
        const next = byId.get(parent.parentId)
        if (!next) break
        seen.add(next.id)
        parent = next
      }
      const family = families.get(parent.id) ?? { parent, children: [] }
      if (s !== parent) family.children.push(s)
      families.set(parent.id, family)
    }
  }
  return (
    <section className="attention attention-run" aria-label="В работе">
      <button type="button" className="tree-row tree-more" style={depth(0)} aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}В работе · {list.length}
      </button>
      {open && <>
        {Array.from(families.values()).slice(0, 3).map(({ parent, children }) => (
          <div key={parent.id} role="group" aria-label={parent.title}>
            <SessionRow s={parent} nested={false} level={0} showLocation />
            {children.slice(0, 2).map((s) => <SessionRow key={s.id} s={s} nested level={1} showLocation
              via={s.parentId !== parent.id ? tree.all.find((p) => p.id === s.parentId)?.title : undefined} />)}
          </div>
        ))}
        <button type="button" className="tree-row tree-more" style={depth(1)} onClick={() => { setState({ agentsMode: 'run' }); openScreen('agents') }}>Все работающие агенты · {list.length}</button>
      </>}
    </section>
  )
}

function SidebarDisclosure({ id, label, count, level, defaultOpen = false, current, children }: {
  id: string; label: string; count: number; level: number; defaultOpen?: boolean; current?: boolean; children: ReactNode
}) {
  const query = useContext(SidebarSearch)
  const [choice, setChoice] = useState(() => loadDraft<boolean>(id))
  const [searchFold, setSearchFold] = useState<string>()
  const open = query ? searchFold !== query : choice ?? defaultOpen
  const region = `sidebar-group-${encodeURIComponent(id)}`
  const toggle = () => {
    if (query) setSearchFold(open ? query : undefined)
    else { setChoice(!open); saveDraft(id, !open) }
  }
  return (
    <div className="tree-group sb-disclosure" data-current={current && !open || undefined}>
      <button type="button" className="tree-row tree-more sb-disclosure-trigger" style={depth(level)}
        aria-expanded={open} aria-controls={region} aria-description={current && !open ? 'Содержит открытый чат' : undefined} onClick={toggle}>
        {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
        <span className="label">{label}</span><span className="sb-disclosure-count num">{count}</span>
      </button>
      <div id={region} role="group" aria-label={label} hidden={!open}>
        {open && children}
      </div>
    </div>
  )
}

function OutsideProjects({ tree, activeTab }: { tree: Tree; activeTab: string | null }) {
  const current = withKids(tree.loose, tree.kids).some(s => activeTab === `s:${s.id}`)
  return (
    <SidebarDisclosure id="sb:outside" label="Вне проектов" count={tree.loose.length} level={0} defaultOpen current={current}>
      {tree.loose.map(s => <SessionNode key={s.id} s={s} kids={tree.kids} base={1} />)}
    </SidebarDisclosure>
  )
}

/** «Служебное»: harness-internal sessions (login terminal, discovery), folded at the bottom, never under a project. */
function SystemGroup({ sessions }: { sessions: Session[] }) {
  const [open, setOpenState] = useState(() => loadDraft<boolean>('sb:system') ?? false)
  const toggle = () => { setOpenState(!open); saveDraft('sb:system', !open || null) }
  return (
    <div className="tree-group tree-system" data-open={open || undefined}>
      <div className="tree-row tree-project tree-system-head" role="button" tabIndex={0} aria-expanded={open} style={depth(0)} onClick={toggle} onKeyDown={activate(toggle)}>
        <ChevronRight className="chev" aria-hidden />
        <Settings aria-hidden />
        <span className="label">Служебное <span className="tree-path">{sessions.length}</span></span>
      </div>
      {open && <div className="tree-children">{sessions.map((s) => <SessionRow key={s.id} s={s} nested={false} level={1} />)}</div>}
    </div>
  )
}

/** Whether a worktree is worth a row by default: it is where something is, was recently, or is about to happen. */
function worktreeMatters(wt: Worktree, here: Session[], taskStatus: string | null | undefined, active: boolean, now: number, terminals = 0) {
  if (wt.meta?.sleeping && !active && !wt.meta.pinned) return false
  return wt.main || !!wt.orphan || active || here.length > 0 || terminals > 0 || (wt.dirty ?? 0) > 0 || (wt.ahead ?? 0) > 0 || !!wt.meta?.pinned ||
    taskStatus === 'in_progress' || taskStatus === 'review' || (!!wt.lastActivityAt && now - wt.lastActivityAt < WEEK)
}
const WEEK = 7 * 24 * 3600 * 1000
const DRAG_TYPE = 'text/x-harness-project'
const ATTENTION = new Set(['waiting_answer', 'waiting_permission', 'stalled', 'auth', 'error'])
/** The agent's letter on rows only when the tree mixes agents: one agent needs no badge. */
const MixedAgents = createContext(false)
const SidebarSearch = createContext('')
const HoldOrder = createContext(false) // the pointer is over the tree: rows keep their places
const MadeBy = createContext(new Map<string, Worktree[]>()) // chat id → the worktrees its agent made
const BUSY = new Set(['running', 'starting'])

interface WtRow {
  ws: Workspace; wt: Worktree; here: Session[]; hosted: Session[]; terms: Session[]; dup: boolean; active: boolean; matters: boolean
  states: VisualState[]; attention: boolean; task?: Task
  rank: number; last: number; name: string; created: number; changes: number // for the sorts
}

/** A project's worktree rows: the sessions and terminals in each, and what the sorts, filters and groups need. */
function worktreeRows(ws: Workspace, worktrees: Worktree[] | undefined, tree: Tree, tasks: Task[], activeCwd: string | null, now: number): WtRow[] {
  const mine = tree.roots.filter((s) => tree.owner(s) === ws.id)
  const all = tree.all.filter((s) => tree.owner(s) === ws.id)
  const myTerminals = tree.terminals.filter((t) => tree.owner(t) === ws.id)
  // Git's worktrees only: a session in a subfolder belongs to the worktree containing it (no pseudo-worktree rows).
  const list: Worktree[] = worktrees?.length ? worktrees : [{ path: ws.path, branch: null, head: '', main: true }]
  const paths = list.map((w) => wtKey(w.path))
  const listedSessions = new Map(tree.all.map(s => [s.id, s]))
  const mainPath = wtKey(list.find((w) => w.main)?.path ?? ws.path)
  const placeOf = (x: Session) => worktreeOf(x, paths) ?? mainPath
  // Same branch name twice (two clones, two «main»s): the folder tells them apart.
  const names = new Map<string, number>()
  for (const w of list) { const n = w.meta?.label || w.branch || basename(w.path); names.set(n, (names.get(n) ?? 0) + 1) }
  return list.flatMap((wt) => {
    const here = mine.filter((s) => placeOf(s) === wtKey(wt.path))
    const terms = myTerminals.filter((t) => placeOf(t) === wtKey(wt.path))
    const hosted = all.filter((s) => placeOf(s) === wtKey(wt.path))
    const states = withKids(hosted, tree.kids).map(sessionVisualState)
    const task = tasks.find((t) => t.id === wt.taskId || (!!wt.branch && t.branch === wt.branch))
    const active = !!activeCwd && wtKey(activeCwd) === wtKey(wt.path)
    const attention = states.some((v) => ATTENTION.has(v))
    const maker = wt.meta?.createdBySession
    const nestedTree = (wt.meta?.createdBy ?? wt.createdBy) === 'agent' && maker && listedSessions.has(maker) &&
      !wt.main && !wt.orphan && !wt.meta?.pinned &&
      !here.length && !terms.length && hosted.length > 0 &&
      hosted.every(s => {
        const visited = new Set<string>()
        for (let parent: string | null | undefined = s.parentId; parent && !visited.has(parent); parent = listedSessions.get(parent)?.parentId) {
          if (parent === maker) return true
          visited.add(parent)
        }
        return false
      })
    if (nestedTree) return []
    return [{
      ws, wt, here, hosted, terms, states, task, active, attention,
      dup: (names.get(wt.meta?.label || wt.branch || basename(wt.path)) ?? 0) > 1,
      matters: worktreeMatters(wt, hosted, wt.taskStatus ?? task?.status, active, now, terms.length),
      rank: attention ? 0 : states.some((v) => BUSY.has(v)) ? 1 : 2,
      last: hosted.length ? Math.max(...hosted.map(tree.turnAt)) : wt.lastActivityAt ?? 0, // chats: by turn starts, not each event
      name: wt.meta?.label || basename(wt.path),
      created: wt.meta?.createdAt ?? (hosted.length ? Math.min(...hosted.map((s) => s.createdAt)) : 0),
      changes: wt.dirty ?? 0,
    }]
  })
}

/** The rows the filters keep (the ones needing you and the one on screen always stay), in the chosen order. */
function arrange(rows: WtRow[], p: SbPrefs): WtRow[] {
  return rows
    .filter((r) => r.attention || r.active || r.wt.orphan || !filteredOut(p, {
      main: r.wt.main, detached: !!r.wt.detached || (!r.wt.branch && !!r.wt.head), sleeping: !!r.wt.meta?.sleeping,
      createdBy: r.wt.meta?.createdBy ?? r.wt.createdBy, empty: !r.hosted.length && !r.terms.length && !(r.wt.dirty ?? 0) && !(r.wt.ahead ?? 0),
      chats: r.hosted.some((s) => s.origin !== 'cli'),
    }))
    .sort(compareRows(p.sort))
}

/** «Группировать по»: Нет (one list), Статус or PR — every repository's worktrees together, its name beside each. */
function GroupedWorktrees({ projects, tree }: { projects: Workspace[]; tree: Tree }) {
  const prefs = useSbPrefs()
  const worktrees = useStore((s) => s.worktrees)
  const tasks = useStore((s) => s.tasks)
  const prs = useStore((s) => s.prs)
  const activeCwd = useActiveCwd()
  const now = useNow()
  const [more, setMore] = useState(false)
  const key = projects.filter((w) => w.isGit).map((w) => w.id).join()
  useEffect(() => {
    for (const id of key.split(',').filter(Boolean)) if (!(id in getState().worktrees)) void loadWorktrees(id).then(() => loadWorktrees(id, true))
  }, [key])
  const allRows = useMemo(() => projects.flatMap((ws) => worktreeRows(ws, worktrees[ws.id], tree, tasks, activeCwd, now)),
    [projects, worktrees, tree, tasks, activeCwd, now])
  const rows = useHeld(useMemo(() => more ? allRows.slice().sort(compareRows(prefs.sort)) : arrange(allRows, prefs),
    [allRows, more, prefs]), (r) => r.wt.path, useContext(HoldOrder))
  const prOf = (r: WtRow) => {
    const c = prs[wtKey(r.wt.path)]
    return (c && typeof c === 'object' && 'state' in c ? c : null) ?? r.wt.pr ?? r.task?.pr ?? null
  }
  useEffect(() => {
    if (prefs.group === 'pr') for (const r of rows) if (r.wt.branch && !r.wt.main && !r.wt.pr && !r.task?.pr) loadPr(r.wt.path)
  }, [prefs.group, rows])
  const shown = more ? rows : rows.filter((r) => r.matters)
  const groupOf = (r: WtRow): string => prefs.group === 'status'
    ? statusGroup(r.states, !!r.wt.meta?.lastError, (r.wt.taskStatus ?? r.task?.status) === 'done')
    : prefs.group === 'pr' ? prGroup(prOf(r), r.wt.taskStatus ?? r.task?.status) : ''
  const groups: [string, string][] = prefs.group === 'status' ? STATUS_GROUPS : prefs.group === 'pr' ? PR_GROUPS : [['', '']]
  const quietCount = allRows.length - arrange(allRows, prefs).filter((r) => r.matters).length
  return (
    <div className="tree-group tree-flat">
      {groups.map(([g, label]) => {
        const list = shown.filter((r) => groupOf(r) === g)
        if (!list.length) return null
        return (
          <div key={g} role="group" aria-label={label || 'Рабочие деревья'}>
            {label && <div className="tree-note sb-group">{label} <span className="num">· {list.length}</span></div>}
            {list.map((r) => (
              <WorktreeNode key={r.wt.path} ws={r.ws} wt={r.wt} sessions={r.here} terminals={r.terms} dup={r.dup} kids={tree.kids} active={r.active}
                states={r.states} project={r.ws.name} />
            ))}
          </div>
        )
      })}
      {quietCount > 0 && (
        <button type="button" className="tree-row tree-more" style={depth(1)} aria-expanded={more} onClick={() => setMore(!more)}>
          <Ellipsis aria-hidden />
          {more ? 'Показать с учётом фильтров' : `Показать скрытые деревья (${quietCount})`}
        </button>
      )}
    </div>
  )
}

function ProjectNode({ ws, tree, query, drag, activeTab }: {
  ws: Workspace; tree: Tree; query?: string; activeTab?: string | null
  drag?: {
    canStep: (dir: -1 | 1) => boolean; onMove: (id: string) => void; onStep: (dir: -1 | 1) => void
    start: () => void; finish: () => void; dropSide: () => 'before' | 'after' | null
  }
}) {
  const mine = tree.roots.filter((s) => tree.owner(s) === ws.id)
  const activeCwd = useActiveCwd()
  const overview = useStore((s) => s.view.kind === 'wt' && s.view.overview === true)
  const worktrees = useStore((s) => s.worktrees[ws.id])
  const tasks = useStore((s) => s.tasks)
  const now = useNow()
  const holdsActive = !!activeCwd && (wtKey(activeCwd) === wtKey(ws.path) || (worktrees ?? []).some((w) => wtKey(w.path) === wtKey(activeCwd)) || mine.some((s) => wtKey(s.cwd) === wtKey(activeCwd)))
  // Keep the project list compact and expand the active project or a newly created worktree.
  const [choice, setChoice] = useState(() => loadDraft<boolean>(`sb:open:${ws.id}`))
  const isRoot = ws.kind === 'root'
  // …and where an agent has just made a worktree (often from the projects folder: no chat of its own here)
  const reveal = holdsActive || (worktrees ?? []).some((w) => isFresh(w.path, now))
  const open = choice ?? reveal
  useEffect(() => {
    if (choice !== null || !reveal || query) return
    setChoice(true)
    saveDraft(`sb:open:${ws.id}`, true)
  }, [choice, reveal, query, ws.id])
  const [chatLimit, setChatLimit] = useState(CHAT_PREVIEW)
  const [searchFold, setSearchFold] = useState<string>()
  useEffect(() => { setSearchFold(undefined) }, [query])
  const plain = isFolder(ws)
  const current = !!activeCwd && wtKey(activeCwd) === wtKey(ws.path) && (plain || overview)
  const canExpand = !plain || mine.length > 0
  const contentId = `project-children-${encodeURIComponent(ws.id)}`
  const filtering = !!query
  const expanded = canExpand && (filtering ? searchFold !== query : open)
  const toggle = () => {
    if (!canExpand) return
    if (filtering) setSearchFold(expanded ? query : undefined)
    else { setChoice(!open); saveDraft(`sb:open:${ws.id}`, !open); setChatLimit(CHAT_PREVIEW) }
  }
  const [moreChoice, setMoreChoice] = useState(() => loadDraft<boolean>(`sb:more:${ws.id}`) ?? false)
  const setMore = (v: boolean) => { setMoreChoice(v); saveDraft(`sb:more:${ws.id}`, v || null) }
  const [menu, setMenu] = useState(false)
  const projRow = useRef<HTMLButtonElement>(null)
  const menuAnchor = useRef<HTMLButtonElement | null>(null)
  const openMenu = (anchor: HTMLButtonElement | null) => { menuAnchor.current = anchor; setMenu(true) }
  const dragHandle = useRef<HTMLButtonElement>(null)
  const [sortMenu, setSortMenu] = useState(false)
  const moveProject = (dir: -1 | 1, focused: HTMLButtonElement) => {
    drag?.onStep(dir)
    requestAnimationFrame(() => focused.focus({ preventScroll: true }))
  }
  const loaded = worktrees !== undefined

  const prefs = useSbPrefs()
  const myTerminals = tree.terminals.filter((t) => tree.owner(t) === ws.id)
  // Lazy: only an expanded project asks for its (enriched, slower) worktree list, and again when its sessions change.
  const sig = mine.filter((s) => s.kind !== 'chat' || s.status !== 'idle' || s.finishedAt || s.externalSessionId).map((s) => s.id + s.status).join()
  useEffect(() => {
    if (expanded && ws.isGit && !plain) void loadWorktrees(ws.id).then(() => loadWorktrees(ws.id, true)) // rows at once, badges next
  }, [expanded, ws.id, ws.isGit, plain, sig])

  const allRows = useMemo(() => plain || !expanded ? [] : worktreeRows(ws, worktrees, tree, tasks, activeCwd, now), [plain, expanded, ws, worktrees, tree, tasks, activeCwd, now])
  const rows = useHeld(useMemo(() => moreChoice ? allRows.slice().sort(compareRows(prefs.sort)) : arrange(allRows, prefs),
    [allRows, moreChoice, prefs]), (r) => r.wt.path, useContext(HoldOrder))
  const projectMatch = !!query && matchesProject(ws, query)
  const visible = (filtering && !projectMatch ? rows.filter((r) => r.here.length > 0)
    : moreChoice ? rows : rows.filter((r) => r.matters))
    .toSorted((a, b) => Number(b.wt.main) - Number(a.wt.main))
  const hidden = filtering && !projectMatch ? 0 : allRows.length - arrange(allRows, prefs).filter((r) => r.matters).length

  const folder = basename(ws.path) || ws.path
  const name = isRoot ? `Чаты в ${folder}` : ws.name
  const chatLabel = isRoot ? 'Новый чат в общей папке' : `Новый чат в проекте «${name}»`
  const limit = filtering ? Math.max(chatLimit, CHAT_PAGE) : chatLimit
  const preview = plain && expanded && mine.length > limit
    ? mine.filter((chat, i) => i < limit || (activeTab && withKids([chat], tree.kids).some((s) => activeTab === `s:${s.id}`)))
    : mine
  const hiddenChats = mine.length - preview.length

  return (
    <div className="tree-group" data-open={expanded || undefined} data-root={isRoot || undefined}>
      <div className="tree-row tree-project" data-tip={ws.path}
        data-actions-visible={current || menu || (isRoot && !canExpand) || undefined} data-sort-open={sortMenu || undefined}
        onDragOver={drag && ((e) => {
          const side = drag.dropSide()
          if (!side || !e.dataTransfer.types.includes(DRAG_TYPE)) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'move'
          e.currentTarget.dataset.dropOver = side
        })}
        onDragLeave={drag && ((e) => {
          if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) delete e.currentTarget.dataset.dropOver
        })}
        onDrop={drag && ((e) => { e.preventDefault(); delete e.currentTarget.dataset.dropOver; const id = e.dataTransfer.getData(DRAG_TYPE); if (id && id !== ws.id) drag.onMove(id) })}
        style={depth(0)} onContextMenu={(e) => { e.preventDefault(); openMenu(projRow.current) }}>
        {canExpand ? <button type="button" className="caret project-fold" aria-expanded={expanded}
          aria-controls={contentId}
          aria-label={`${expanded ? 'Свернуть' : 'Раскрыть'} проект «${name}»`} onClick={toggle}>
          <ChevronRight className="chev" aria-hidden />
        </button> : <span className="project-fold" aria-hidden />}
        <button ref={projRow} type="button" className="project-target" data-tip={ws.path} aria-description={ws.path}
          aria-expanded={canExpand ? expanded : undefined} aria-controls={canExpand ? contentId : undefined}
          aria-disabled={!canExpand || undefined}
          aria-current={current ? 'location' : undefined}
          onClick={toggle}
          onKeyDown={(e) => {
            if (drag && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); moveProject(e.key === 'ArrowUp' ? -1 : 1, e.currentTarget); return }
            if (isMenuKey(e)) { e.preventDefault(); openMenu(e.currentTarget) }
          }}
          aria-keyshortcuts={drag ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}>
          {plain ? <Folder aria-hidden /> : <FolderGit2 aria-hidden />}
          <span className="label">{name}</span>
        </button>
        {!expanded && <RowSummary sessions={withKids(mine, tree.kids)} />}
        {plain && myTerminals.length > 0 && <TerminalCount terminals={myTerminals} />}
        {drag && <button ref={dragHandle} type="button" className="icon-btn sb-project-drag" draggable
          aria-label={`Изменить порядок проекта «${name}»`} aria-haspopup="menu" aria-expanded={sortMenu}
          data-tip="Изменить порядок проекта"
          onClick={() => setSortMenu(!sortMenu)}
          onDragStart={(e) => {
            setSortMenu(false)
            drag.start()
            e.dataTransfer.setData(DRAG_TYPE, ws.id)
            e.dataTransfer.effectAllowed = 'move'
            const row = e.currentTarget.parentElement
            if (row) {
              row.dataset.dragging = ''
              const rect = row.getBoundingClientRect()
              e.dataTransfer.setDragImage(row, Math.round(e.clientX - rect.left), Math.round(e.clientY - rect.top))
            }
          }} onDragEnd={(e) => {
            drag.finish()
            const row = e.currentTarget.parentElement
            if (row) delete row.dataset.dragging
          }}>
          <GripVertical aria-hidden />
        </button>}
        <span className="actions">
          <RowAction label={chatLabel} tip={`${chatLabel}\n${ws.path}`} icon={<MessageSquarePlus />}
            onClick={() => void newChat({ cwd: ws.path, workspaceId: ws.id })} />
          <RowAction label={`Действия с проектом «${name}»`} icon={<Ellipsis />} expanded={menu} onClick={openMenu} />
        </span>
      </div>
      <Menu anchor={menuAnchor} open={menu} onClose={() => setMenu(false)}
        items={menu ? projectMenu(ws) : []} label={`Проект ${ws.name}`} placement="bottom-end" />
      {drag && sortMenu && <Menu anchor={dragHandle} open onClose={() => setSortMenu(false)}
        items={([-1, 1] as const).filter(dir => drag.canStep(dir)).map(dir => ({
          label: dir === -1 ? 'Переместить выше' : 'Переместить ниже',
          onSelect: () => { if (dragHandle.current) moveProject(dir, dragHandle.current) },
        }))} label={`Изменить порядок проекта «${name}»`} placement="bottom-end" />}
      {canExpand && (
        <div className="tree-children" id={contentId} hidden={!expanded}>
          {expanded && <>
          {plain ? preview.map((s) => <SessionNode key={s.id} s={s} kids={tree.kids} base={1} />)
            : !loaded && ws.isGit ? <div className="tree-skel"><Skeleton rows={2} label="Загрузка рабочих деревьев…" /></div>
              : (
                <>
                  {visible.map((r) => <WorktreeNode key={r.wt.path} ws={ws} wt={r.wt} sessions={r.here} terminals={r.terms} dup={r.dup} kids={tree.kids} active={r.active && !current} states={r.states} />)}
                  {hidden > 0 && (
                    <button type="button" className="tree-row tree-more" style={depth(1)} aria-expanded={moreChoice} onClick={() => setMore(!moreChoice)}>
                      <Ellipsis aria-hidden />
                      {moreChoice ? 'Показать с учётом фильтров' : `Показать скрытые деревья (${hidden})`}
                    </button>
                  )}
                </>
              )}
          {hiddenChats > 0 && (
            <button type="button" className="tree-row tree-more" style={depth(plain ? 2 : 1)} onClick={() => setChatLimit(limit + CHAT_PAGE)}>
              <Ellipsis aria-hidden />
              Ещё {Math.min(CHAT_PAGE, hiddenChats)} из {hiddenChats}
            </button>
          )}
          </>}
        </div>
      )}
    </div>
  )
}

function WorktreeNode(props: {
  ws: Workspace; wt: Worktree; sessions: Session[]; terminals: Session[]; dup: boolean; kids: Map<string, Session[]>; active: boolean
  states: VisualState[]
  project?: string // grouped lists: whose worktree it is
}) {
  return props.wt.orphan ? <OrphanRow ws={props.ws} wt={props.wt} /> : <WorktreeRow {...props} />
}

/** A folder left after a removal that failed part-way: say so, and finish the job on request. */
function OrphanRow({ ws, wt }: { ws: Workspace; wt: Worktree }) {
  const remove = () => openDialog({
    kind: 'confirm', title: 'Удалить оставшуюся папку?', danger: true, ok: 'Удалить папку',
    text: `${wt.path}: git её больше не знает. Папка и всё в ней будут удалены.`,
    // runJob shows a failure (with «Повторить») itself
    onConfirm: () => void runJob('Удаление папки', (jobId) => api('DELETE', `/workspaces/${encodeURIComponent(ws.id)}/worktrees`, { path: wt.path, orphan: true }, { jobId }))
      .then((r) => { if (r !== undefined) void loadWorktrees(ws.id, true) }),
  })
  return (
    <div className="wt" data-orphan>
      <div className="tree-row tree-wt wt-orphan" style={depth(1)} data-tip={`Папка осталась после неудачного удаления
${wt.path}`}>
        <span className="wt-mark" data-mark="attention"><TriangleAlert aria-hidden /></span>
        <span className="label">{wt.meta?.label || basename(wt.path)} <span className="tree-path">папка осталась после неудачного удаления</span></span>
        <button type="button" className="btn btn-xs" onClick={remove}>Удалить папку</button>
      </div>
    </div>
  )
}

function WorktreeRow({ ws, wt, sessions, terminals, dup, kids, active, states, project, pinned = false }: {
  ws: Workspace; wt: Worktree; sessions: Session[]; terminals: Session[]; dup: boolean; kids: Map<string, Session[]>; active: boolean
  states: VisualState[]
  project?: string
  pinned?: boolean
}) {
  const changed = useStore((s) => s.git[wtKey(wt.path)]?.status?.files.filter((f) => !f.service).length ?? wt.dirty ?? 0)
  const task = useStore((s) => (wt.taskId ? s.tasks.find((t) => t.id === wt.taskId) : s.tasks.find((t) => !!wt.branch && t.branch === wt.branch)))
  const [menu, setMenu] = useState(false)
  const [errOpen, setErrOpen] = useState(false)
  const [unread, setUnreadState] = useState(() => isUnread(wt.path))
  const title = useRef<HTMLButtonElement>(null)
  const menuAnchor = useRef<HTMLButtonElement | null>(null)
  const openMenu = (anchor: HTMLButtonElement | null) => { menuAnchor.current = anchor; setMenu(true) }
  const errRow = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const on = () => setUnreadState(isUnread(wt.path))
    window.addEventListener('harness:unread', on)
    return () => window.removeEventListener('harness:unread', on)
  }, [wt.path])
  // Like Orca: the folder's name; the branch, muted, only when it says something else.
  const name = wt.meta?.label || basename(wt.path)
  const chatLabel = `Новый чат в рабочем дереве «${wt.branch ?? name}»`
  const branchTail = wt.branch?.split('/').pop()
  const showBranch = !!wt.branch && ![branchTail, wt.branch].some((part) => part?.toLowerCase() === name.toLowerCase())
  const where = { workspaceId: ws.id, cwd: wt.path }
  const sleeping = !!wt.meta?.sleeping
  const ahead = wt.ahead ?? 0
  // an agent working in a sleeping worktree wins: no moon, no dimming while it runs
  const mark = states.some((v) => ATTENTION.has(v)) ? 'attention' : states.some((v) => BUSY.has(v)) ? 'busy' : sleeping ? 'sleep' : 'idle'
  // The row's caret folds its agents (kept per worktree), always: a folded one that needs you still shows on the mark and in «Ждут вас»
  const foldKey = `sb:${pinned ? 'pin-fold' : 'fold'}:${wtKey(wt.path)}`
  const contentId = `worktree-children-${encodeURIComponent(foldKey)}`
  const canExpand = sessions.length > 0
  const [foldChoice, setFold] = useState(() => loadDraft<boolean>(foldKey) ?? pinned)
  const folded = canExpand && foldChoice
  const toggleFold = () => {
    if (canExpand) { setFold(!folded); saveDraft(foldKey, !folded) }
  }
  const err = wt.meta?.lastError
  // The server writes { text: «Не удалось удалить: <git's words>», at }: the head is the row, the rest the popover.
  const errFull = typeof err === 'string' ? err : err?.text ?? err?.message
  const errHead = errFull ? /^(Не удалось [^:]+):\s*([\s\S]*)$/.exec(errFull) : null
  const errDelete = (typeof err === 'object' && err?.op === 'delete') || /^Не удалось удалить/.test(errFull ?? '')
  const errTitle = errHead?.[1] ?? (errDelete ? 'Не удалось удалить' : 'Ошибка')
  const errText = errHead?.[2] || errFull
  // made by an agent: which chat (worktrees from the projects folder's chats are otherwise a mystery)
  const byAgent = (wt.meta?.createdBy ?? wt.createdBy) === 'agent'
  const maker = useStore((s) => (byAgent && wt.meta?.createdBySession ? s.sessions.find((x) => x.id === wt.meta?.createdBySession) : undefined))
  const makerTip = maker ? `Создал агент в чате «${maker.title || maker.id}». Открыть чат` : 'Создано агентом'
  const fresh = isFresh(wt.path, useNow())
  return (
    <div className="wt" data-active={active} data-sleeping={mark === 'sleep' || undefined} data-new={fresh || undefined}>
      <div className="tree-row tree-wt" style={depth(pinned ? 0 : 1)} data-actions-visible={active || menu || undefined}
        data-tip={[name, wt.branch, byAgent && (maker ? `создано агентом · чат «${maker.title || maker.id}»` : 'создано агентом')].filter(Boolean).join('\n')}
        onContextMenu={(e) => { e.preventDefault(); openMenu(title.current) }}>
        {canExpand ? (
          <button type="button" className="caret" aria-expanded={!folded} aria-controls={contentId}
            aria-label={`${folded ? 'Раскрыть' : 'Свернуть'} рабочее дерево «${wt.main ? wt.branch ?? name : name}»`} onClick={toggleFold}>
            <ChevronDown aria-hidden />
          </button>
        ) : <span className="caret-space" aria-hidden />}
        <button ref={title} type="button" className="project-target tree-wt-target" data-tip={wt.path}
          aria-current={active ? 'location' : undefined} aria-expanded={canExpand ? !folded : undefined}
          aria-controls={canExpand ? contentId : undefined} aria-disabled={!canExpand || undefined}
          onClick={toggleFold} onKeyDown={(e) => { if (isMenuKey(e)) { e.preventDefault(); openMenu(e.currentTarget) } }}>
          <span className="wt-mark" data-mark={mark} aria-label={mark === 'sleep' ? 'спит' : mark === 'attention' ? 'нужно внимание' : mark === 'busy' ? 'агенты работают' : undefined}>
            {mark === 'sleep' ? <Moon aria-hidden /> : mark === 'busy' ? <span className="run-ring" /> : mark === 'attention' ? <span className="wt-dot" /> : wt.main ? <House aria-label="Основное рабочее дерево" /> : <GitBranch aria-hidden />}
          </span>
          <span className="label">
            {wt.main ? wt.branch ?? name : name}
            {!wt.main && showBranch && <span className="tree-path"> {wt.branch}</span>}
            {dup && <span className="tree-path"> · {basename(wt.path)}</span>}
            {project && <span className="tree-path"> · {project}</span>}
          </span>
        </button>
        {fresh && <span className="wt-new">новое</span>}
        {byAgent && (maker
          ? <button type="button" className="wt-maker" aria-label={makerTip} data-tip={makerTip}
            onClick={(e) => { e.stopPropagation(); openSession(maker.id) }} onKeyDown={(e) => e.stopPropagation()}><Bot aria-hidden /></button>
          : <span className="wt-maker" role="img" aria-label={makerTip} data-tip={makerTip}><Bot aria-hidden /></span>)}
        {wt.meta?.pinned && <Pin className="wt-pin" aria-label="закреплено" />}
        {unread && <span className="wt-unread" aria-label="непрочитано" />}
        <span className="wt-badges">
          {changed > 0 && <SidebarCount icon={<GitCompareArrows aria-hidden />} count={changed} label={`Изменённые файлы: ${changed}`} />}
          {ahead > 0 && <SidebarCount icon={<ArrowUp aria-hidden />} count={ahead} label={`Коммиты вне базовой ветки: ${ahead}`} />}
          {terminals.length > 0 && <TerminalCount terminals={terminals} />}
        </span>
        <span className="actions">
          <RowAction label={chatLabel} tip={`${chatLabel}\n${wt.path}`} icon={<MessageSquarePlus />} onClick={() => void newChat(where)} />
          <RowAction label="Действия с деревом" icon={<Ellipsis />} expanded={menu} onClick={openMenu} />
        </span>
      </div>
      <Menu anchor={menuAnchor} open={menu} onClose={() => setMenu(false)} items={menu ? worktreeMenu(ws, wt, task, ideEnabled()) : []} label={`Рабочее дерево ${name}`} placement="bottom-end" />
      {errText && (
        <>
          <button ref={errRow} type="button" className="tree-row wt-error" style={depth(3)} onClick={() => setErrOpen(!errOpen)} aria-expanded={errOpen}>
            <TriangleAlert aria-hidden />{errTitle}
          </button>
          <Popover anchor={errRow} open={errOpen} onClose={() => setErrOpen(false)} placement="bottom-start" label={errTitle} className="wt-error-pop">
            <p className="wt-error-text">{errText}</p>
            {errDelete && !wt.main && (
              <Button size="sm" onClick={() => { setErrOpen(false); openDialog({ kind: 'wt-delete', workspaceId: ws.id, path: wt.path }) }}>Повторить</Button>
            )}
          </Popover>
        </>
      )}
      {canExpand && <div id={contentId} hidden={folded}>
        {!folded && sessions.map((s) => <SessionNode key={s.id} s={s} kids={kids} base={pinned ? 1 : 2} />)}
      </div>}
    </div>
  )
}

/** A top-level session and, under it, its workers (harness chats) and the agent's own internal sub-agents. */
function SessionNode({ s, kids, level = 0, base = 2 }: { s: Session; kids: Map<string, Session[]>; level?: number; base?: number }) {
  const showFinished = useStore(st => showFinishedSubagents(st.settings))
  const { active: children, finished } = splitSubagents(kids.get(s.id) ?? [], kids, showFinished)
  const internal = useStore((st) => st.subagents[s.id])
  const scope = withKids([s], kids)
  const registry = internal ? standaloneRegistryAgents(internal.items, scope) : []
  const registryActive = registry.filter(a => showFinished || a.state !== 'done')
  const registryDone = registry.filter(a => !showFinished && a.state === 'done')
  const query = useContext(SidebarSearch)
  const [choice, setOpen] = useState(() => loadDraft<boolean>(`sb:children:${s.id}`))
  const [searchFold, setSearchFold] = useState<string>()
  const activeTab = useStore(activeTabOfView)
  const opensFinished = withKids(finished, kids).some(child => `s:${child.id}` === activeTab)
  const opensChild = opensFinished || withKids(children, kids).some(child => `s:${child.id}` === activeTab)
  const count = children.length + registry.length + finished.length
  const urgent = children.some(c => BUSY.has(sessionVisualState(c)) || ATTENTION.has(sessionVisualState(c))) ||
    registryActive.some(a => a.state !== 'idle')
  const open = query ? searchFold !== query : choice ?? (children.length + registryActive.length <= 2 || opensChild || urgent)
  const toggle = () => {
    if (query) setSearchFold(open ? query : undefined)
    else { setOpen(!open); saveDraft(`sb:children:${s.id}`, !open) }
  }
  return (
    <>
      <SessionRow s={s} nested={level > 0} level={base + level} caret={count ? { open, count, toggle } : undefined} />
      {count > 0 && open && (
        <div className="tree-kids" role="group" id={`sidebar-kids-${encodeURIComponent(s.id)}`} aria-label={`Исполнители чата «${s.title}»`}>
          {children.map((c) => <SessionNode key={c.id} s={c} kids={kids} level={level + 1} base={base} />)}
          {registryActive.map(a => <RegistryRow key={a.id} a={a} level={base + level + 1} />)}
          {finished.length + registryDone.length > 0 && (
            <SidebarDisclosure id={`sb:finished:${s.id}`} label="Завершённые исполнители"
              count={finished.length + registryDone.length} level={Math.min(5, base + level + 1)} current={opensFinished}>
              {finished.map(c => <SessionNode key={c.id} s={c} kids={kids} level={level + 1} base={base + 1} />)}
              {registryDone.map(a => <RegistryRow key={a.id} a={a} level={base + level + 2} />)}
            </SidebarDisclosure>
          )}
        </div>
      )}
    </>
  )
}

function RegistryRow({ a, level }: { a: SubAgent; level: number }) {
  return (
    <div className="tree-row tree-sess tree-sub" style={depth(Math.min(5, level))} data-tip={a.name} data-tip-trunc>
      <SubStateIcon state={a.state} />
      <span className="label">
        <span className="sess-mainline">
          <span className="sess-l1">{a.name}{a.activity?.tool && <span className="sess-doing"> · {a.activity.tool}</span>}</span>
          {a.model && <SidebarModel id={a.model} label={a.model.replace(/-\d+[km]$/i, '')} source="Модель" />}
        </span>
      </span>
      {a.tokensIn + a.tokensOut > 0 && <span className="meta">{tokens(a.tokensIn + a.tokensOut)}</span>}
    </div>
  )
}

function SidebarModel({ id, label, source }: { id: string; label: string; source: string }) {
  const cards = useSbPrefs()
  if (!cards.showModel) return null
  const full = id ? `${source}: ${id}` : source
  return <span className="sess-model" role="img" aria-label={full} data-tip={full}>{label || source}</span>
}

function SessionModel({ session }: { session: Session }) {
  const agent = useStore((st) => st.agents.find((x) => x.id === session.agent))
  const parent = useStore((st) => session.parentId ? st.sessions.find((x) => x.id === session.parentId) : undefined)
  const cards = useSbPrefs()
  const catalog = agent?.models
  const { id, source } = sidebarModel(session, agent?.defaultModel)
  if (!id || (cards.cards === 'compact' && id === agent?.defaultModel) ||
    (parent && parent.agent === session.agent && sidebarModel(parent, agent?.defaultModel).id === id)) return null
  const label = id ? modelLabel(id, normModels(catalog)).replace(/-\d+[km]$/i, '') : ''
  return <SidebarModel id={id} label={label} source={source} />
}

// a row re-renders when its own chat (or its place in the tree) changes, not on every event of every agent
const SessionRow = memo(SessionRowView, (p, n) => p.s === n.s && p.showLocation === n.showLocation && p.nested === n.nested && p.level === n.level && p.via === n.via && p.caret?.open === n.caret?.open && p.caret?.count === n.caret?.count && p.caret?.toggle === n.caret?.toggle)

function SessionRowView({ s, nested, level = 0, caret, via, showLocation }: {
  s: Session; nested: boolean; level?: number; showLocation?: boolean; caret?: { open: boolean; count: number; toggle: () => void }; via?: string
}) {
  const mixed = useContext(MixedAgents)
  const from = useStore((st) => !nested && s.parentId ? st.sessions.find((p) => p.id === s.parentId) : undefined)
  const defaultAgent = useStore((st) => st.defaultAgent)
  const [menu, setMenu] = useState(false)
  const [worktreeMenu, setWorktreeMenu] = useState(false)
  const worktreeAnchor = useRef<HTMLButtonElement>(null)
  const [editing, setEditing] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const row = useRef<HTMLDivElement>(null)
  // built only when the menu opens
  const items = !menu ? [] : sessionMenu(s, () => setEditing(true)).map((it) =>
    // «В архив» from the sidebar: the row slides out first, then goes.
    it.label === 'В архив' ? { ...it, onSelect: () => { setLeaving(true); window.setTimeout(() => void archiveSession(s).then((ok) => { if (!ok) setLeaving(false) }), 160) } } : it)
  const current = useStore((st) => activeTabOfView(st) === `s:${s.id}`)
  // its sub-agents at work (a number: the row redraws only when it changes)
  const kidsWorking = useStore((st) => { let n = 0; for (const x of st.sessions) if (x.parentId === s.id && !x.archived && x.status === 'running') n++; return n })
  const now = useNow()
  const tool = useCurrentTool(s)
  const v = sessionIndicatorState(s, kidsWorking > 0 || !!s.bgShells?.length)
  const line = useStateLine(s)
  const open = () => openSession(s.id)
  const preview = s.preview.split('\n').map((l) => l.trim()).filter(Boolean).pop()
  // A sub-agent's title «profile: task» reads as the profile with the task muted.
  const sub = (s.role === 'subagent' || s.virtual) ? subTitle(s.title) : undefined
  // What it is doing: the tool in use («Выполняет: Edit»), a coordinator watching its workers, else the last line.
  const watching = s.role === 'coordinator' && v === 'running' && !tool
  const cards = useSbPrefs() // «Отображение карточек»
  // the activity slot also says «прервана», «нет вывода 3 мин», «запуск · 12 с»: no pills on the row
  const doing = !cards.showAction ? ''
    : v === 'interrupted' ? `прервана${s.interrupted?.lastActivity ? ` на: ${s.interrupted.lastActivity}` : ''}`
      : v === 'stalled' || v === 'starting' ? line
        : v === 'running' ? (tool ? `Выполняет: ${tool}` : watching ? 'Наблюдает за исполнителями' : '') : !nested && (v === 'idle' || v === 'done') && cards.cards === 'detailed' ? preview : '' // a compact row: the title, not the tail of the last answer
  const detailed = cards.cards === 'detailed' && !!doing
  const configuredModel = useStore((st) => st.agents.find((agent) => agent.id === s.agent)?.defaultModel)
  const model = sidebarModel(s, configuredModel)
  const role = s.role === 'coordinator' ? 'Координатор. ' : s.parentId ? 'Исполнитель. ' : ''
  const when = cards.showTime ? relTime(s.lastActivityAt, now).replace('только что', 'сейчас') : '' // short: the title needs the room
  // worktrees its agent made elsewhere (a chat in the projects folder makes them in the projects): which, and one click there
  const made = (useContext(MadeBy).get(s.id) ?? []).filter((w) => wtKey(w.path) !== wtKey(s.worktreePath ?? s.cwd))
  const madeTip = made.length === 1 ? `Открыть рабочее дерево агента «${made[0].meta?.label || basename(made[0].path)}»` : `Рабочие деревья агента (${made.length})`
  return (
    <>
    <div
      ref={row}
      className="tree-row tree-sess"
      role="button"
      aria-label={`${role}${s.title || s.id}`}
      aria-description={[statusText(s, kidsWorking), cards.showModel && (model.id ? `${model.source}: ${model.id}` : model.source)].filter(Boolean).join('. ')}
      data-s={v}
      data-unseen={(v === 'idle' && unseenReply(s)) || undefined}
      data-seen={(v === 'done' && !unseenDone(s)) || undefined}
      data-nested={nested || !!s.parentId || undefined}
      data-detail={detailed || showLocation || undefined}
      data-enter={s.createdAt > APP_START || undefined}
      data-leaving={leaving || (s.archived && !isLegacyArchivedSubagent(s)) || undefined}
      tabIndex={0}
      aria-current={current ? 'true' : undefined}
      data-tip={editing ? undefined : [s.title || s.id, cards.showModel && model.id].filter(Boolean).join('\n')} data-tip-trunc
      onClick={editing ? undefined : open}
      onKeyDown={editing ? undefined : activate(open, () => setMenu(true))}
      onContextMenu={(e) => { e.preventDefault(); setMenu(true) }}
      style={depth(Math.min(5, level))}
    >
      {/* folds on the left, like projects and worktrees; in a tree an empty slot keeps the icons in one column */}
      {caret ? (
        <button
          type="button"
          className="caret"
          aria-expanded={caret.open}
          aria-controls={caret.open ? `sidebar-kids-${encodeURIComponent(s.id)}` : undefined}
          aria-label={`${caret.open ? 'Свернуть' : 'Показать'} исполнителей чата «${s.title || s.id}»: ${caret.count}`}
          onClick={(e) => { e.stopPropagation(); caret.toggle() }}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <ChevronDown />
        </button>
      ) : level > 0 && <span className="caret-space" aria-hidden />}
      <StatusIcon session={s} kidsWorking={kidsWorking} />
      {!nested && mixed && <AgentGlyph agent={s.agent} primary={s.agent === defaultAgent} />}
      {editing ? (
        <input className="input tree-rename" autoFocus defaultValue={s.title} aria-label="Название чата"
          onClick={(e) => e.stopPropagation()}
          onBlur={(e) => { setEditing(false); void renameSession(s, e.currentTarget.value) }}
          onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') { e.currentTarget.value = s.title; setEditing(false) } }} />
      ) : (
        <span className="label">
          <span className="sess-mainline"><span className="sess-l1">
            {(nested || s.parentId) && <span className="sub-glyph" aria-hidden>↳ </span>}
            {s.role === 'reviewer' && <span className="sess-doing">ревью · </span>}
            {s.origin === 'cli' && <CliGlyph />}
            {sub ? <>{sub[0]}<span className="sess-doing"> · {sub[1]}</span></> : <span className="sess-title">{s.title || s.id}</span>}
            {via && <span className="sess-doing"> · через {via}</span>}
            {from && <span className="sess-doing"> · от: <button type="button" className="sess-from" onClick={(e) => { e.stopPropagation(); openSession(from.id) }}>{from.title}</button></span>}
            {doing && !detailed && <span className="sess-doing"> - {doing}</span>}
          </span><SessionModel session={s} /></span>
          {(detailed || showLocation) && <span className="sess-l2" data-tip={showLocation ? s.cwd : undefined}>
            {showLocation && basename(s.worktreePath ?? s.cwd)}{showLocation && detailed && ' · '}{detailed && doing}
          </span>}
        </span>
      )}
      {made.length > 0 && (
        <button ref={worktreeAnchor} type="button" className="wt-stat wt-term num" aria-label={madeTip} data-tip={madeTip}
          aria-haspopup={made.length > 1 ? 'menu' : undefined} aria-expanded={made.length > 1 ? worktreeMenu : undefined}
          onClick={(e) => { e.stopPropagation(); if (made.length === 1) openWorktree(made[0].path); else setWorktreeMenu(true) }} onKeyDown={(e) => e.stopPropagation()}>
          <GitBranch aria-hidden />{made.length}
        </button>
      )}
      {caret && <SidebarCount icon={<Bot aria-hidden />} count={caret.count} label={`Прямые исполнители: ${caret.count}`} />}
      {when && <span className="sess-time">{when}</span>}
      <span className="actions">
        <RowAction label="Действия с чатом" icon={<Ellipsis />} expanded={menu} onClick={() => setMenu(true)} />
      </span>
    </div>
    <Menu anchor={row} open={menu} onClose={() => setMenu(false)} items={items} label={`Чат ${s.title}`} placement="bottom-end" />
    {worktreeMenu && <Menu anchor={worktreeAnchor} open onClose={() => setWorktreeMenu(false)} label={madeTip} placement="bottom-end"
      items={made.map(w => ({ label: w.meta?.label || basename(w.path), hint: w.path, onSelect: () => openWorktree(w.path) }))} />}
    </>
  )
}

/** A chat adopted from the GigaCode CLI history: a small muted terminal mark before its title, nothing more. */
export function CliGlyph() {
  return <SquareTerminal className="cli-glyph" aria-label="из CLI" />
}

/** A small mark of the agent CLI (GigaCode, qwen, mock…): its first letter, tinted per agent. The primary agent's
 *  mark is noise — every row is it; only a sidebar with two or more agents shows the letter. */
function AgentGlyph({ agent, primary }: { agent: string; primary: boolean }) {
  const label = useStore((s) => s.agents.find((a) => a.id === agent)?.label ?? agent)
  if (primary) return null
  return <span className="agent-glyph" data-agent={agent} aria-label={label} data-tip={label}>{label.charAt(0).toUpperCase()}</span>
}

/** A session and all its workers, for summaries. */
function withKids(roots: Session[], kids: Map<string, Session[]>): Session[] {
  const out: Session[] = []
  const seen = new Set<string>()
  const walk = (s: Session) => {
    if (seen.has(s.id)) return
    seen.add(s.id)
    out.push(s)
    for (const k of kids.get(s.id) ?? []) walk(k)
  }
  roots.forEach(walk)
  return out
}

function SidebarCount({ icon, count, label, nav, tone }: {
  icon: ReactNode; count: number; label: string; nav?: boolean; tone?: 'run' | 'wait'
}) {
  return <span className={nav ? 'nav-dot sidebar-count num' : 'wt-stat sidebar-count num'}
    role="img" tabIndex={nav ? undefined : 0} aria-label={label} data-tip={label} data-k={tone}>{icon}{count}</span>
}

function RowSummary({ sessions }: { sessions: Session[] }) {
  const states = sessions.filter((x) => x.kind === 'chat').map(sessionVisualState)
  const busy = states.filter((v) => BUSY.has(v)).length
  const waits = states.filter((v) => v === 'waiting_answer' || v === 'waiting_permission' || v === 'auth').length
  const issues = states.filter((v) => v === 'stalled' || v === 'error' || v === 'interrupted').length
  const done = states.filter((v) => v === 'done').length
  return (
    <>
      {busy > 0 && <SidebarCount icon={<Play aria-hidden />} count={busy} label={`Работают: ${busy}`} tone="run" />}
      {waits > 0 && <SidebarCount icon={<CircleHelp aria-hidden />} count={waits} label={`Ждут ответа, разрешения или входа: ${waits}`} tone="wait" />}
      {issues > 0 && <SidebarCount icon={<TriangleAlert aria-hidden />} count={issues} label={`Ошибки или прерванные ходы: ${issues}`} />}
      {done > 0 && <SidebarCount icon={<Check aria-hidden />} count={done} label={`Завершено: ${done}`} />}
    </>
  )
}

/** «⌨ 2»: shells of this worktree live in its tab strip; the click opens the most recent one. */
function TerminalCount({ terminals }: { terminals: Session[] }) {
  const last = [...terminals].sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0]
  return (
    <button type="button" className="wt-stat wt-term sidebar-count num" aria-label={`Терминалы: ${terminals.length}. Открыть последний`} data-tip={`${terminals.length} ${plural(terminals.length, 'терминал', 'терминала', 'терминалов')}: открыть последний`}
      onClick={(e) => { e.stopPropagation(); openSession(last.id) }} onKeyDown={(e) => e.stopPropagation()}>
      <SquareTerminal aria-hidden />{terminals.length}
    </button>
  )
}

function RowAction({ label, tip, icon, expanded, onClick }: { label: string; tip?: string; icon: ReactNode; expanded?: boolean; onClick: (trigger: HTMLButtonElement) => void }) {
  return (
    <button
      type="button"
      className="icon-btn icon-btn-sm"
      aria-label={label}
      aria-haspopup={expanded !== undefined ? 'menu' : undefined}
      aria-expanded={expanded}
      data-tip={tip ?? label}
      onClick={(e) => { e.stopPropagation(); onClick(e.currentTarget) }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {icon}
    </button>
  )
}
