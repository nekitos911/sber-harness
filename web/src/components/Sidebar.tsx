import { externalWorktree, duplicateChatLabels, newChatPlace, projectLabels, worktreeAbbreviations, worktreeCaption, worktreeDetails, worktreeLayout, worktreeHead } from '../lib/workContext'
import { useGit, useGitOnReturn } from '../lib/git'
import { hiddenProjectIds } from '../lib/sidebarPrefs'
import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowUp, Bot, Check, CircleHelp, ChevronDown, ClipboardCopy, ChevronsDownUp, Ellipsis, Folder, FolderTree, GripVertical, TriangleAlert, GitCommitHorizontal, GitCompareArrows, GitPullRequest, Pencil, Pin, ChevronRight, FolderGit2, FolderPlus, GitBranch, House, Inbox, Layers, LocateFixed, MessageCircle, MessageSquarePlus, Moon, Play, Plus, Search, Settings, SquareKanban, SquareTerminal, Sun, X } from 'lucide-react'
import { activeTabOfView, containingWorktree, getState, useFeature, openDialog, openScreen, openSession, openWorktreeOverview, setState, useActiveCwd, useStore, useThrottledStore, wtKey, type Screen } from '../store'
import { archiveSession, renameSession, sessionMenu, unseenDone, unseenReply } from '../lib/sessionActions'
import { loadWorktrees, loadWorktreesOf, worktreeLoader } from '../ws'
import { api } from '../api'
import { runJob, useActionJob } from '../lib/jobs'
import { useCurrentTool, useStateLine } from '../lib/live'
import { teamProgress, needsPullReview, sessionIndicatorState, sessionVisualState } from '../lib/sessionState'
import { useSettings } from '../lib/agents'
import { attemptLabel, builtInLabel, workerName, workerPlan } from '../lib/workerName'
import { planHeadline } from '../lib/planCaption'
import { planLiveCount } from '../lib/planProgress'
import { hostedTeams, sidebarFamily, sidebarModel, sidebarSessions, standaloneRegistryAgents } from '../lib/sidebarAgents'
import { isLegacyArchivedSubagent, showFinishedSubagents, splitSubagents } from '../lib/finishedSubagents'
import { basename, plural, ROLE, relTime, tokens } from '../lib/format'
import { loadDraft, saveDraft } from '../lib/draft'
import { currentWhere, newChat, sessionActionKey } from '../lib/actions'
import type { Session, SubAgent, Task, Workspace, Worktree } from '../types'
import { activeChat, byProject, containingKey, hidesSomething, compareChats, compareRows, worktreeFilterReason, keepOrder, matchesProject, moveTo, orderProjects, pinnedChats, prGroup, PR_GROUPS, staleChat, statusGroup, STATUS_GROUPS, turnStarts, type SbPrefs, type SortBy, type TurnStarts } from '../lib/sidebarPrefs'
import type { VisualState } from '../lib/sessionState'
import { loadPr } from '../lib/pr'
import { setProjectName, setSbPrefs, useSbPrefs, WorkspaceParams } from './WorkspaceParams'
import { Skeleton, StateIcon, StatusIcon, SubStateIcon, statusText } from './bits'
import { Button, isMenuKey, Menu, Popover } from './ui'
import { ProjectIcon, ProjectNameDialog } from './ProjectIdentity'
import { copy, ideEnabled, isUnread, projectMenu, worktreeMenu } from './WorktreeMenu'
import { useNow } from '../lib/useNow'
import { useMedia, useRail } from '../lib/useMedia'
import { listedChat, pendingCount, sidebarAttention, unreadCount } from '../lib/pending'
import { loadPrsMine } from '../lib/prsMine'

const depth = (d: number) => ({ '--depth': d }) as CSSProperties
const APP_START = Date.now() // rows for sessions born after this animate in; the initial list does not
const CHAT_PREVIEW = 4
const CHAT_PAGE = 20
const TimeLabelRef = createContext<React.RefCallback<HTMLSpanElement> | undefined>(undefined)

// Measure only the text. Resizing the shared column must not trigger another measurement.
function timeLabels(tree: React.RefObject<HTMLDivElement | null>) {
  const widths = new Map<Element, number>()
  let widest = 0
  let scheduled = false
  const update = () => {
    scheduled = false
    let max = 0
    for (const width of widths.values()) max = Math.max(max, width)
    if (max === widest) return
    widest = max
    tree.current?.style.setProperty('--session-time-width', max + 'px')
  }
  const observer = new ResizeObserver(entries => {
    for (const entry of entries) widths.set(entry.target, entry.contentRect.width)
    update()
  })
  return (label: HTMLSpanElement | null) => {
    if (!label) return
    observer.observe(label)
    return () => {
      observer.unobserve(label)
      const recalculate = widths.get(label) === widest
      widths.delete(label)
      if (recalculate && widest && !scheduled) {
        scheduled = true
        queueMicrotask(update)
      }
    }
  }
}
const isFolder = (ws: Workspace) => !ws.isGit || ws.kind === 'folder' || ws.kind === 'root'

const activate = (fn: () => void) => (e: KeyboardEvent) => {
  if (e.target !== e.currentTarget) return
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn() }
}

export function Sidebar() {
  const workspaces = useStore((s) => s.workspaces)
  const openTab = useStore(activeTabOfView)
  const [locate, setLocate] = useState<{ tab: string } | null>(null)
  const reveal = locate?.tab === openTab ? locate : null
  useEffect(() => { setLocate(null) }, [openTab])
  const allSessions = useThrottledStore((s) => s.sessions, 500)
  const sessions = useMemo(() => allSessions.filter(s => !s.sidebarHidden || s.pinnedAt || activeChat(s) ||
    s.openQuestionCount || reveal?.tab === 's:' + s.id), [allSessions, reveal])
  const pending = useStore((s) => pendingCount(s.sessions, s.tasks, s.notifications, s.closedEscalations)) // «Ждёт меня»
  const unread = useStore((s) => unreadCount(s.notifications, s.sessions))
  const now = useNow()
  const scheme = useStore((s) => s.scheme)
  const width = useStore((s) => s.sidebarWidth)
  const expanded = useStore(s => s.sidebar)
  const narrow = useRail()
  const treeVisible = useStore(s => narrow ? s.sbOverlay : s.sidebar)
  const activeCwd = useActiveCwd()
  const searchInput = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState(() => loadDraft<string>('sb:query') ?? '')
  useEffect(() => saveDraft('sb:query', query || null), [query])
  const search = reveal ? '' : query.trim().toLowerCase()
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
  const notifications = useStore(s => s.notifications)
  const tasks = useStore(s => s.tasks)
  const closed = useStore(s => s.closedEscalations)
  const attentionChats = useMemo(() => sidebarAttention(sessions, tasks, notifications, closed, now),
    [sessions, tasks, notifications, closed, now])
  const waiting = attentionChats.filter(s => sessionVisualState(s) !== 'stalled').length
  const allWorktrees = useStore((s) => s.worktrees)
  const leaving = useLeaving(sessions)
  const savedPrefs = useSbPrefs()
  const [revealedFor, setRevealedFor] = useState<typeof savedPrefs | null>(null)
  function updateSearch(value: string) {
    setLocate(null)
    setRevealedFor(null)
    setQuery(value)
  }
  const selected = openTab?.startsWith('s:') ? allSessions.find(s => s.id === openTab.slice(2)) : undefined
  const sbp = useMemo(() => {
    const prefs = revealedFor === savedPrefs ? { ...savedPrefs, showCli: true, chatsMaxAgeDays: 0, runningOnly: false } : savedPrefs
    if (!reveal) return prefs
    return { ...prefs, folders: true, hiddenProjects: prefs.hiddenProjects.filter(id => id !== selected?.workspaceId) }
  }, [revealedFor, savedPrefs, reveal, selected?.workspaceId])
  const labels = useMemo(() => projectLabels(workspaces, sbp.projectNames), [workspaces, sbp.projectNames])
  const duplicates = useMemo(() => duplicateChatLabels(allSessions), [allSessions])
  const placeNames = useMemo(() => {
    const names = new Map<string, string>()
    for (const ws of workspaces) {
      const project = labels.get(ws.id) || ws.name
      names.set(wtKey(ws.path), ws.kind === 'root' ? 'Общая папка' : project)
      for (const wt of allWorktrees[ws.id] ?? []) {
        names.set(wtKey(wt.path), wt.main ? project : `${project} / ${worktreeCaption(wt)}`)
      }
    }
    return names
  }, [workspaces, allWorktrees, labels])
  const treeScroll = useRef<HTMLDivElement>(null)
  const timeLabel = useMemo(() => timeLabels(treeScroll), [])
  useLayoutEffect(() => {
    if (!reveal) return
    let frame = 0
    let attempts = 0
    const focusChat = () => {
      const selector = '[data-session-id="' + CSS.escape(reveal.tab.slice(2)) + '"]'
      const tree = treeScroll.current
      const row = tree?.querySelector<HTMLElement>('.wt ' + selector) ?? tree?.querySelector<HTMLElement>(selector)
      if (!row?.getClientRects().length) {
        if (++attempts < 120) frame = requestAnimationFrame(focusChat)
        return
      }
      row.querySelector<HTMLButtonElement>('button.label')?.focus({ preventScroll: true })
      row.scrollIntoView({ block: 'center', inline: 'nearest' })
      if (document.documentElement.dataset.motion === 'smooth' && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        row.animate([{ background: 'var(--signal-soft, var(--deck-3))' }, { background: 'var(--selected-bg)' }], { duration: 240 })
      }
    }
    frame = requestAnimationFrame(focusChat)
    return () => cancelAnimationFrame(frame)
  }, [reveal])
  useLayoutEffect(() => {
    const el = treeScroll.current
    if (!el) return
    const key = `sb:scroll:${sbp.teamView ? 'teams' : 'places'}`
    el.scrollTop = loadDraft<number>(key) ?? 0
    const save = () => saveDraft(key, el.scrollTop)
    el.addEventListener('scrollend', save)
    return () => { el.removeEventListener('scrollend', save) }
  }, [sbp.teamView])
  // Opening the drawer doesn't remount a selected row. Keep the search field focused while revealing the result.
  useLayoutEffect(() => {
    const el = treeScroll.current
    if (!el || !treeVisible || reveal) return
    const row = search ? el.querySelector('.tree-sess[data-match]') ?? el.querySelector('.project-target[data-match]')
      : el.querySelector('.wt .tree-sess[aria-current]') ?? el.querySelector('.tree-sess[aria-current]') ?? el.querySelector('[aria-current]')
    row?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [treeVisible, search, activeCwd, reveal])
  function onSearchKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape' && e.currentTarget.value) {
      e.preventDefault()
      updateSearch('')
      return
    }
    if (!search || (e.key !== 'ArrowDown' && e.key !== 'Enter')) return
    const matches = Array.from(treeScroll.current?.querySelectorAll<HTMLButtonElement>('.tree-sess[data-match] > button.label') ?? [])
      .filter(button => button.getClientRects().length)
    if (!matches.length) {
      const projects = treeScroll.current?.querySelectorAll<HTMLButtonElement>('.tree-project > .project-target[data-match]')
      if (!projects?.length) return
      e.preventDefault()
      const path = projects[0].dataset.match
      if (e.key === 'Enter' && projects.length === 1 && path) openWorktreeOverview(path)
      else projects[0].focus()
      return
    }
    e.preventDefault()
    // The pinned shortcut and its result in the tree can point to the same chat.
    const unique = new Set(matches.map(button => button.parentElement?.dataset.sessionId))
    if (e.key === 'Enter' && unique.size === 1) matches[0].click()
    else matches[0].focus()
  }
  const selectedPlaces = useMemo(() => {
    const chat = openTab?.startsWith('s:') ? sessions.find(s => s.id === openTab.slice(2)) : undefined
    const plan = chat?.orchestrationPlan || (chat?.plan && sessions.find(s => s.orchestrationPlan?.id === chat.plan!.planId)?.orchestrationPlan)
    const projects = new Set<string>()
    const copies = new Set<string>()
    if (plan) {
      const members = new Set(plan.nodes.map(n => n.sessionId))
      if (plan.owner) members.add(plan.owner)
      for (const n of plan.nodes) if (n.workspaceId) projects.add(n.workspaceId)
      for (const s of sessions) if (members.has(s.id)) {
        if (s.workspaceId) projects.add(s.workspaceId)
        copies.add(wtKey(s.worktreePath || s.cwd))
      }
    }
    return { projects, copies }
  }, [openTab, sessions])
  const historyNow = sbp.chatsMaxAgeDays ? now : 0
  const turns = useRef<TurnStarts>(new Map())
  const attention = attentionChats.filter(s => !s.pinnedAt)
  // The default day can hide an unread result without lighting up the filter button.
  const showAttention = filtering || hidesSomething(savedPrefs) || attention.some(s => staleChat(savedPrefs, s, now))
  const tree = useMemo(() => {
    turns.current = turnStarts(turns.current, sessions) // idempotent: safe however often the memo runs
    const { visible, hidden, legacy } = sidebarSessions(sessions, sbp, historyNow, openTab, filtering, leaving)
    return buildTree(visible, search, allWorktrees, workspaces, sbp.sort, turns.current,
      legacy, sbp.teamView, labels, duplicates, sbp.hiddenProjects, sbp.folders, hidden)
  }, [sessions, filtering, search, allWorktrees, workspaces, leaving, sbp, labels, duplicates, openTab, historyNow])
  const rootWs = workspaces.find((w) => w.kind === 'root')
  const projects = useMemo(() => workspaces.filter((w) => w.kind !== 'root'), [workspaces])
  const prefs = sbp
  // Nothing changes place under the pointer: the order catches up when it leaves the tree.
  const [hold, setHold] = useState(false)
  useMemo(() => noteWorktrees(allWorktrees), [allWorktrees])
  // The projects folder's agents make worktrees in any project: lists of folded projects too, read again when a turn
  // there starts or ends (the only way a new worktree shows before someone opens its project).
  const gitIds = projects.filter((w) => !isFolder(w)).map((w) => w.id).join()
  const folderIds = new Set(workspaces.filter(isFolder).map(w => w.id))
  const runningFolders = tree.all.filter((s) => {
    if (!BUSY.has(sessionVisualState(s))) return false
    return folderIds.has(tree.owner(s) ?? '')
  }).map((s) => s.id).sort().join()
  const previousFolderRuns = useRef('')
  useEffect(() => {
    if (runningFolders || previousFolderRuns.current) void loadWorktreesOf(gitIds.split(',').filter(Boolean))
    previousFolderRuns.current = runningFolders
  }, [gitIds, runningFolders])
  // every row reads this context: a new Map on each worktree reload (a turn starting or ending) redrew all of them
  const made = Object.values(allWorktrees).flat().filter((w) => !w.orphan && w.available !== false && (w.meta?.createdBy ?? w.createdBy) === 'agent' && w.meta?.createdBySession)
  const madeKey = made.map((w) => `${w.meta?.createdBySession}>${w.path}>${w.meta?.label ?? ''}`).join('|')
  const madeBy = useMemo(() => {
    const m = new Map<string, Worktree[]>()
    for (const w of made) m.set(w.meta!.createdBySession!, [...(m.get(w.meta!.createdBySession!) ?? []), w])
    return m
  }, [madeKey]) // eslint-disable-line react-hooks/exhaustive-deps
  // by turn starts; a worktree's own time (git touches, read with the list) only where no chat is
  const lastOf = (ws: Workspace) => Math.max(0, ...(tree.byOwner.get(ws.id) ?? []).map(tree.turnAt), ...(allWorktrees[ws.id] ?? []).filter((w) => !w.sessions).map((w) => w.lastActivityAt ?? 0))
  const ordered = useHeld(orderProjects(projects, prefs, lastOf, labels), (w) => w.id, hold && prefs.order === 'activity')
  const excluded = hiddenProjectIds(projects, prefs)
  const listed = ordered.filter(w => !excluded.has(w.id))
  const searchHit = (ws: Workspace) => tree.rootsByOwner.has(ws.id) || (!prefs.runningOnly && (!filtering || matchesProject(ws, search, labels.get(ws.id))))
  const shownProjects = listed.filter(searchHit)
  const visibleProjectIds = new Set(listed.map((w) => w.id))
  if (rootWs && prefs.folders) visibleProjectIds.add(rootWs.id)
  const hiddenChats = !filtering ? tree.hidden.filter((s) => {
    const owner = tree.owner(s)
    return !owner || visibleProjectIds.has(owner)
  }).length : 0
  const projectList = useTreeExpansion('sb:projects-folded', true, selected && tree.owner(selected) && tree.owner(selected) !== rootWs?.id ? openTab : null, true, undefined, reveal)
  const showProjects = filtering || projectList.open
  const [collapse, setCollapse] = useState(0)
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
        <input ref={searchInput} className="input" type="search" placeholder="Поиск" aria-label="Поиск по сессиям и проектам"
          value={reveal ? '' : query} onChange={(e) => updateSearch(e.target.value)} onKeyDown={onSearchKey} />
        <WorkspaceParams projects={projects} labels={labels} historyRevealed={revealedFor === savedPrefs} />
      </div>

      <nav className="nav" aria-label="Разделы приложения">
        <SidebarNewChat labels={labels} />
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
      </nav>

      <TimeLabelRef.Provider value={timeLabel}>
      <RevealChat.Provider value={reveal}><SidebarSearch.Provider value={search}><SidebarChats.Provider value={tree.linkable}>
      <HoldOrder.Provider value={hold}><MadeBy.Provider value={madeBy}><PlaceNames.Provider value={placeNames}><SelectedPlaces.Provider value={selectedPlaces}>
      <div className="tree" ref={treeScroll} aria-label="Проекты и сессии" data-chat-open={openTab?.startsWith('s:') || undefined} onPointerEnter={() => setHold(true)} onPointerLeave={() => setHold(false)}>
        {showAttention && attention.length > 0 && <SidebarDisclosure id="sb:attention" label="Ждут вас" count={attention.length} level={0} defaultOpen>
          {attention.map(s => <SessionRow key={s.id} s={s} nested={false} level={1} />)}
        </SidebarDisclosure>}
        <PinnedSection sessions={sessions} workspaces={workspaces} worktrees={allWorktrees} tree={tree} />
        {sbp.teamView ? <TeamTree tree={tree} /> : <>
        {rootWs && prefs.folders && (filtering || searchHit(rootWs)) && <ProjectNode key={rootWs.id} ws={rootWs} tree={tree} query={search} activeTab={openTab} />}
        <div className="tree-row sb-head">
          <SectionToggle label="Проекты" icon={filtering ? <Search /> : <Layers />} count={filtering ? undefined : shownProjects.length}
            open={showProjects} controls="sidebar-projects" disabled={filtering} toggle={projectList.toggle} />
          {filtering && <button type="button" className="sb-search-count num" aria-label="Очистить поиск по сессиям и проектам"
            aria-description={`Найдено проектов ${shownProjects.length} из ${listed.length}`} data-tip={`Очистить поиск «${query.trim()}»`}
            onClick={() => { updateSearch(''); searchInput.current?.focus() }}>
            {shownProjects.length} из {listed.length}<X aria-hidden />
          </button>}
          <div className="sb-project-tools">
            {showProjects && shownProjects.length > 0 && <button type="button" className="icon-btn icon-btn-sm"
              aria-label="Свернуть все проекты" data-tip="Свернуть все проекты" aria-controls="sidebar-projects"
              onClick={() => setCollapse(n => n + 1)}><ChevronsDownUp aria-hidden /></button>}
            {projects.some(w => w.isGit) && <button type="button" className="icon-btn icon-btn-sm" aria-label="Рабочие деревья" data-tip="Рабочие деревья · поиск и очистка"
              onClick={() => openDialog({ kind: 'wt-cleanup' })}><FolderTree aria-hidden /></button>}
            <button type="button" className="icon-btn icon-btn-sm" data-tip="Добавить проект" aria-label="Добавить проект" onClick={() => openDialog({ kind: 'workspace' })}>
              <FolderPlus />
            </button>
          </div>
        </div>
        <div id="sidebar-projects" className="sb-project-list" hidden={!showProjects}>
        <CollapseProjects.Provider value={String(collapse)}>
        {showProjects && (grouped ? (
          <>
            <GroupedWorktrees projects={shownProjects.filter((w) => !isFolder(w))} tree={tree} />
            {shownProjects.filter(isFolder).map((ws) => <ProjectNode key={ws.id} ws={ws} tree={tree} query={search} activeTab={openTab} />)}
          </>
        ) : shownProjects.map((ws) => <ProjectNode key={ws.id} ws={ws} tree={tree} query={search} activeTab={openTab} drag={drag(ws)} />))}
        </CollapseProjects.Provider>
        {filtering && shownProjects.length === 0 && <div className="tree-note">Проекты не найдены</div>}
        {!filtering && !shownProjects.length && projects.length > 0 && <div className="tree-note">Нет проектов по выбранным фильтрам. Измените условия или сбросьте фильтры.</div>}
        </div>
        {tree.loose.length > 0 && <OutsideProjects tree={tree} activeTab={openTab} />}
        </>}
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
          onClick={() => setRevealedFor(savedPrefs)}>
          <Ellipsis aria-hidden /><span>Показать скрытые чаты ({hiddenChats})</span>
        </button>}
        {revealedFor === savedPrefs && <button type="button" className="tree-row tree-more" style={depth(0)}
          onClick={() => setRevealedFor(null)}>Свернуть историю</button>}
      </div>
      </SelectedPlaces.Provider></PlaceNames.Provider></MadeBy.Provider></HoldOrder.Provider>
      </SidebarChats.Provider></SidebarSearch.Provider></RevealChat.Provider>
      </TimeLabelRef.Provider>

      <div className="sb-foot">
        <button type="button" className="icon-btn" data-tip="Настройки" aria-label="Настройки" onClick={() => openScreen('settings')}>
          <Settings aria-hidden />
        </button>
        <button
          type="button"
          className="icon-btn"
          data-tip={scheme === 'dark' ? 'Светлая тема' : 'Тёмная тема'}
          aria-label={scheme === 'dark' ? 'Включить светлую тему' : 'Включить тёмную тему'}
          onClick={() => setState({ theme: scheme === 'dark' ? 'light' : 'dark' })}
        >
          {scheme === 'dark' ? <Sun /> : <Moon />}
        </button>
        {rootWs && <button type="button" className="icon-btn sb-shared" aria-label="Открыть общую папку"
          data-tip={`Открыть общую папку\n${rootWs.path}`} onClick={() => openWorktreeOverview(rootWs.path)}>
          <Folder aria-hidden /><span>В общую папку</span>
        </button>}
        <button type="button" className="icon-btn sb-locate" aria-label="Показать текущий чат в дереве"
          data-tip="Показать текущий чат в дереве" disabled={!selected || selected.archived || selected.kind !== 'chat'}
          onClick={() => {
            if (!openTab || !selected) return
            if (narrow) setState({ sbOverlay: true, panelOverlay: false })
            else if (!expanded) setState({ sidebar: true })
            setLocate({ tab: openTab })
          }}>
          <LocateFixed aria-hidden />
        </button>
      </div>

      <button
        type="button"
        className="sb-resize"
        aria-label="Ширина боковой панели"
        data-tip={expanded ? 'Потяните влево, чтобы свернуть до значков' : 'Потяните вправо, чтобы развернуть'}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          const startX = e.clientX
          const el = e.currentTarget
          el.setPointerCapture(e.pointerId)
          const move = (ev: PointerEvent) => {
            const next = (expanded ? width : 48) + ev.clientX - startX
            setState(next < 148 ? { sidebar: false, sidebarWidth: width } : { sidebar: true, sidebarWidth: clampWidth(next) })
          }
          el.addEventListener('pointermove', move)
          el.addEventListener('lostpointercapture', () => el.removeEventListener('pointermove', move), { once: true })
        }}
        onClick={e => { if (!e.detail) setState({ sidebar: !expanded }) }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft' && expanded) setState(width <= 220 ? { sidebar: false } : { sidebarWidth: clampWidth(width - 16) })
          if (e.key === 'ArrowRight') setState(expanded ? { sidebarWidth: clampWidth(width + 16) } : { sidebar: true })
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

function SidebarNewChat({ labels }: { labels: Map<string, string> }) {
  const folders = useFeature('folders')
  const where = currentWhere(useStore(s => s.view))
  const { cwd, workspaceId } = where
  const workspace = useStore(s => s.workspaces.find(w => w.id === workspaceId))
  const tree = useStore(s => cwd && workspaceId ? s.worktrees[workspaceId]?.find(w => wtKey(w.path) === wtKey(cwd)) : undefined)
  const git = useGit(cwd)
  const place = cwd && newChatPlace(cwd, workspace, tree, git?.status?.branch, labels.get(workspaceId ?? ''))
  const job = useActionJob(sessionActionKey('chat', where))
  const busy = !!job && !job.error
  const label = !place ? 'Новый чат…' : place.shared ? 'Новый чат в общей папке'
    : ['Новый чат', place.name, place.branch].filter(Boolean).join(' · ')
  return <button type="button" className="nav-item sb-new-chat" aria-label={label}
    aria-description={cwd ?? undefined} data-tip={cwd ? `${label}\n${cwd}` : label}
    aria-busy={busy || undefined} disabled={!!job}
    onClick={() => {
      if (cwd) void newChat(where)
      else openDialog({ kind: folders ? 'folder-chat' : 'chat' })
    }}>
    <MessageSquarePlus aria-hidden />
    <span className="sb-new-chat-label">{busy ? 'Создаём чат…' : cwd ? 'Новый чат' : 'Новый чат…'}</span>
    {place && <span className="sb-new-chat-place">
      <span className="ellipsis">{place.name}</span>
      {place.branch && <><GitBranch aria-hidden /><span className="ellipsis">{place.branch}</span></>}
    </span>}
  </button>
}

function NavItem({ screen, icon, label, end }: { screen: Screen; icon: ReactNode; label: string; end?: ReactNode }) {
  const active = useStore((s) => s.view.kind === 'screen' && s.view.screen === screen)
  const narrow = useRail()
  const short = useMedia('(max-height: 470px)')
  const rail = useStore(s => narrow ? !s.sbOverlay : !s.sidebar)
  return (
    <button type="button" className="nav-item" aria-current={active ? 'page' : undefined} data-tip={rail || short ? label : undefined} onClick={() => openScreen(screen)}>
      {icon}
      {label}
      {end && <span className="end">{end}</span>}
    </button>
  )
}

interface Tree {
  hidden: Session[]
  rootsByOwner: Map<string, Session[]>
  byOwner: Map<string, Session[]>
  terminalsByOwner: Map<string, Session[]>
  workers: Set<string>
  owner: (s: Session) => string | null // the project a session shows under: the one whose worktree it runs in, else its workspaceId
  roots: Session[] // chats without a (living) parent; workers hang under their coordinator
  kids: Map<string, Session[]>
  loose: Session[] // roots that match no workspace
  terminals: Session[] // shell tabs: counted on their worktree row, not listed
  system: Session[] // harness-internal sessions: «Служебное»
  all: Session[]
  linkable: Session[] // visible team members, including those working in another project
  turnAt: (s: Session) => number // when it last started a turn: what the activity orders go by
}

/** The worktree a session belongs to: worktreePath from the server, else the longest known worktree containing its cwd. */
function worktreeOf(s: Session, paths: string[]): string | null {
  const path = s.worktreePath || containingWorktree(s.cwd, paths)
  return path ? wtKey(path) : null
}

function buildTree(sessions: Session[], query: string, worktrees: Record<string, Worktree[]>, workspaces: Workspace[], sort: SortBy, turns: TurnStarts, legacy: Session[], teams: boolean, names: Map<string, string>, duplicates: Map<string, string>, hidden: string[], folders: boolean, hiddenChats: Session[]): Tree {
  // A known worktree decides the project (a folder workspace may contain another project's worktrees).
  const byPath = new Map<string, string>()
  for (const [id, list] of Object.entries(worktrees)) for (const w of list) byPath.set(wtKey(w.path), id)
  for (const ws of workspaces) byPath.set(wtKey(ws.path), ws.id)
  const excluded = new Set(hidden)
  const projectIds = new Set(workspaces.map((w) => w.id))
  const ownerBySession = new Map<string, string | null>()
  const placeBySession = new Map<string, string>()
  const shared = workspaces.find(ws => ws.kind === 'root')
  for (const s of sessions.concat(hiddenChats)) {
    const cwd = wtKey(s.cwd)
    const w = shared && wtKey(shared.path) === cwd ? cwd : s.worktreePath ? wtKey(s.worktreePath) : containingKey(cwd, byPath)
    const id = (w && byPath.get(w)) || s.workspaceId
    placeBySession.set(s.id, w || wtKey(s.cwd))
    ownerBySession.set(s.id, id && projectIds.has(id) ? id : null)
  }
  const owner = (s: Session) => ownerBySession.get(s.id) ?? null
  const system = sessions.filter((s) => s.system)
  const listed = sessions.filter((s) => !s.system)
  const terminals = listed.filter((s) => s.kind === 'terminal')
  const chats = listed.filter((s) => s.kind !== 'terminal')
  const sorted = [...chats].sort((a, b) => a.createdAt - b.createdAt)
  const folderIds = new Set(workspaces.filter(isFolder).map(w => w.id))
  const linkable = !excluded.size && folders ? sorted : sorted.filter(s => {
    const id = owner(s)
    return !id || !excluded.has(id) && (folders || !folderIds.has(id))
  })
  const family = sidebarFamily(teams ? linkable : sorted, legacy, teams, s => placeBySession.get(s.id) || wtKey(s.worktreePath || s.cwd))
  const kids = family.kids
  let roots = [...family.roots].sort(compareChats(sort))
  if (query) {
    const projects = new Set(workspaces.filter((w) => matchesProject(w, query, names.get(w.id))).map((w) => w.id))
    const branches = new Map(Object.values(worktrees).flat().map(w => [wtKey(w.path), w.branch || '']))
    // The visible role (including its number) can differ from the stored task title.
    const plans = new Map(sorted.flatMap(s => s.orchestrationPlan ? [[s.orchestrationPlan.id, s.orchestrationPlan] as const] : []))
    const hit = (s: Session): boolean =>
      projects.has(owner(s) ?? '') ||
      [duplicates.get(s.id) || s.title, s.agent, s.cliModel ?? '', s.model ?? '', s.taskId ?? '', s.routingId ?? '', s.role && ROLE[s.role] || '', branches.get(placeBySession.get(s.id) ?? '') ?? s.branch ?? '', s.worktreePath ?? '', s.cwd].some((v) => v.toLowerCase().includes(query)) ||
      (!!s.plan && workerName(s, plans.get(s.plan.planId)).details.toLowerCase().includes(query)) ||
      (kids.get(s.id) ?? []).some(hit)
    roots = roots.filter(hit)
  }
  return { owner, roots, kids, loose: roots.filter((s) => !owner(s)), terminals, system, all: sorted, linkable, turnAt: (s) => turns.get(s.id)?.at ?? s.lastActivityAt,
    rootsByOwner: byProject(roots, owner), byOwner: byProject(sorted, owner), terminalsByOwner: byProject(terminals, owner),
    workers: new Set(sorted.filter(s => s.parentId).map(s => s.id)), hidden: hiddenChats }
}


/** «Закреплённые»: the chats the person pinned (chat menu → «Закрепить вверху»), in the order they were pinned. */
function SectionToggle({ label, icon, count, open, controls, toggle, disabled, anchor, current, tip, onKeyDown, match }: {
  label: string; icon: ReactNode; count?: number; open: boolean; controls?: string; toggle: () => void; current?: boolean
  disabled?: boolean; anchor?: React.Ref<HTMLButtonElement>; tip?: string; onKeyDown?: (e: KeyboardEvent<HTMLButtonElement>) => void; match?: string
}) {
  return <button type="button" ref={anchor} className={'sb-section-toggle' + (anchor ? ' project-target' : '')}
    aria-expanded={controls ? open : undefined} aria-controls={controls} aria-current={current ? 'location' : undefined}
    disabled={disabled} data-tip={tip} data-match={match} onKeyDown={onKeyDown} onClick={toggle}>
    {controls && !disabled && <ChevronRight className="sb-section-chevron" aria-hidden />}<span className="sb-section-icon" aria-hidden>{icon}</span>
    <span className="ellipsis">{label}</span>{count !== undefined && <span className="num muted">{count}</span>}
  </button>
}

function PinnedSection({ sessions, workspaces, worktrees, tree }: {
  sessions: Session[]; workspaces: Workspace[]; worktrees: Record<string, Worktree[]>; tree: Tree
}) {
  const list = pinnedChats(sessions)
  const names = useContext(PlaceNames)
  const trees = new Map<string, { ws: Workspace; wt: Worktree }>()
  for (const ws of workspaces) {
    for (const wt of worktrees[ws.id] ?? []) {
      if (wt.meta?.pinned && !wt.orphan) trees.set(wtKey(wt.path), { ws, wt })
    }
  }
  const count = list.length + trees.size
  const tab = useStore(activeTabOfView)
  const expansion = useTreeExpansion('sb:pins-open', count > 0, list.some(s => tab === 's:' + s.id) ? tab : null)
  if (!count) return null
  return (
    <section className="attention attention-pin" aria-label="Закреплённые">
      <div className="tree-row sb-head"><SectionToggle label="Закреплённые" icon={<Pin />} count={count}
        open={expansion.open} controls="sidebar-pins" toggle={expansion.toggle} /></div>
      <div id="sidebar-pins" hidden={!expansion.open}>
      {list.map((s) => <SessionRow key={s.id} s={s} nested={false} level={1} />)}
      {[...trees].map(([key, { ws, wt }]) => {
        const here = tree.roots.filter(s => !s.pinnedAt && tree.owner(s) === ws.id && worktreeOf(s, [key]) === key)
        const terminals = tree.terminals.filter(s => tree.owner(s) === ws.id && worktreeOf(s, [key]) === key)
        return <WorktreeRow key={key} ws={ws} wt={wt} path={wt.path} main={wt.main} sessions={here} terminals={terminals} dup={false}
          kids={tree.kids} active={false} states={withKids(here, tree.kids).map(sessionVisualState)} project={names.get(wtKey(ws.path)) || ws.name} pinned />
      })}
      </div>
    </section>
  )
}

/** Navigation temporarily reveals its path; only a user's toggle changes the saved preference. */
const RevealChat = createContext<{ tab: string } | null>(null)
function useTreeExpansion(key: string, initial: boolean, target?: string | null, inverted = false, closeSearch?: () => void, direct?: { tab: string } | null) {
  const context = useContext(RevealChat)
  const reveal = direct ?? context
  const pulse = useContext(CollapseProjects)
  const lastPulse = useRef(pulse)
  const [choice, setChoice] = useState(() => loadDraft<boolean>(key))
  const [closedOn, setClosedOn] = useState(() => loadDraft<string>(key + ':closed-on'))
  const previous = useRef(target)
  useLayoutEffect(() => {
    if (reveal && target === reveal.tab) {
      setClosedOn(null)
      saveDraft(key + ':closed-on', null)
    }
  }, [reveal, target, key])
  useLayoutEffect(() => {
    if (lastPulse.current === pulse) return
    lastPulse.current = pulse
    setChoice(inverted)
    setClosedOn(target ?? null)
    saveDraft(key, inverted)
    saveDraft(key + ':closed-on', target ?? null)
    closeSearch?.()
  }, [pulse, key, target, inverted, closeSearch])
  useLayoutEffect(() => {
    if (previous.current && previous.current !== target && previous.current === closedOn) {
      setClosedOn(null)
      saveDraft(key + ':closed-on', null)
    }
    previous.current = target
  }, [target, closedOn, key])
  const preferred = choice === null ? initial : inverted ? !choice : choice
  const open = target && target !== closedOn ? true : preferred
  const toggle = () => {
    const next = !open
    const saved = inverted ? !next : next
    const closed = !next && target ? target : null
    setChoice(saved)
    setClosedOn(closed)
    saveDraft(key, saved)
    saveDraft(key + ':closed-on', closed)
  }
  return { open, toggle }
}

function SidebarDisclosure({ id, label, count, level, defaultOpen = false, current, target, children }: {
  id: string; label: string; count: number; level: number; defaultOpen?: boolean; current?: boolean; target?: string | null; children: ReactNode
}) {
  const query = useContext(SidebarSearch)
  const [searchFold, setSearchFold] = useState<string>()
  const expansion = useTreeExpansion(id, defaultOpen, target, false, () => setSearchFold(query))
  const open = query ? searchFold !== query : expansion.open
  const region = `sidebar-group-${encodeURIComponent(id)}`
  const toggle = () => {
    if (query) setSearchFold(open ? query : undefined)
    else expansion.toggle()
  }
  return (
    <div className="tree-group sb-disclosure" data-current={current && !open || undefined}>
      <button type="button" className="tree-row tree-more sb-disclosure-trigger" style={depth(level)}
        aria-expanded={open} aria-controls={region} aria-description={current && !open ? 'Содержит открытый чат' : undefined}
        data-tip={label} data-tip-trunc onClick={toggle}>
        {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
        <span className="label">{label} <span className="sb-disclosure-count num">({count})</span></span>
      </button>
      <div id={region} role="group" aria-label={label} hidden={!open}>
        {open && children}
      </div>
    </div>
  )
}

function TeamTree({ tree }: { tree: Tree }) {
  const members = tree.roots
  if (!members.length) return <div className="tree-note">Чаты не найдены</div>
  const teams = members.filter(s => s.role === 'coordinator' || tree.kids.has(s.id))
  const solo = members.filter(s => s.role !== 'coordinator' && !tree.kids.has(s.id))
  return <section aria-label="Чаты по командам">
    {teams.map(s => <SessionNode key={s.id} s={s} kids={tree.kids} base={0} />)}
    {solo.length > 0 && <SidebarDisclosure id="sb:independent" label="Самостоятельные чаты" count={solo.length} level={0} defaultOpen={!teams.length}>
      {solo.map(s => <SessionNode key={s.id} s={s} kids={tree.kids} base={1} />)}
    </SidebarDisclosure>}
  </section>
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
  return wt.main || !!wt.orphan || externalWorktree(wt) || active || here.length > 0 || terminals > 0 || (wt.dirty ?? 0) > 0 || (wt.ahead ?? 0) > 0 || !!wt.meta?.pinned ||
    taskStatus === 'in_progress' || taskStatus === 'review' || (!!wt.lastActivityAt && now - wt.lastActivityAt < WEEK)
}
const WEEK = 7 * 24 * 3600 * 1000
const DRAG_TYPE = 'text/x-harness-project'
const ATTENTION = new Set(['waiting_answer', 'waiting_permission', 'stalled', 'auth', 'error'])
/** The agent's letter on rows only when the tree mixes agents: one agent needs no badge. */
const SelectedPlaces = createContext({ projects: new Set<string>(), copies: new Set<string>() })
const PlaceNames = createContext(new Map<string, string>())
const SidebarSearch = createContext('')

function matchedText(text: string, search?: string) {
  if (!search) return text
  const at = text.toLowerCase().indexOf(search)
  if (at < 0) return text
  return <>{text.slice(0, at)}<mark className="sb-match">{text.slice(at, at + search.length)}</mark>{text.slice(at + search.length)}</>
}
// Only descendants of the Projects section receive collapse events. A freshly
// mounted row reads its saved choice and does not replay a previous click.
const CollapseProjects = createContext('')
const SidebarChats = createContext<Session[]>([])
const HoldOrder = createContext(false) // the pointer is over the tree: rows keep their places
const MadeBy = createContext(new Map<string, Worktree[]>()) // chat id → the worktrees its agent made
const BUSY = new Set(['running', 'starting'])

interface WtRow {
  ws: Workspace; wt?: Worktree; path: string; main: boolean; here: Session[]; hosted: Session[]; terms: Session[]; dup: boolean; active: boolean; matters: boolean
  states: VisualState[]; attention: boolean; task?: Task
  rank: number; last: number; name: string; created: number; changes: number // for the sorts
}

function taskAtWorktree(tasks: Task[], wt: Worktree) {
  return wt.taskId ? tasks.find(t => t.id === wt.taskId) : tasks.find(t => t.worktrees?.some(w => wtKey(w.path) === wtKey(wt.path)))
}

/** A project's worktree rows: the sessions and terminals in each, and what the sorts, filters and groups need. */
function worktreeRows(ws: Workspace, worktrees: Worktree[] | undefined, tree: Tree, tasks: Task[], activeCwd: string | null, now: number): WtRow[] {
  const mine = tree.rootsByOwner.get(ws.id) ?? []
  const all = tree.byOwner.get(ws.id) ?? []
  const myTerminals = tree.terminalsByOwner.get(ws.id) ?? []
  const places = new Map((worktrees ?? []).map(wt => [wtKey(wt.path), { path: wt.path, main: wt.main, wt }] as const))
  const sessions = [...all, ...myTerminals]
  const recorded = new Map<string, NonNullable<Session['worktreeKind']>>()
  const paths = [...places.values()].map(({ path }) => path)
  paths.push(ws.path)
  for (const s of sessions) if (s.worktreePath) {
    paths.push(s.worktreePath)
    if (s.worktreeKind) recorded.set(wtKey(s.worktreePath), s.worktreeKind)
  }
  const locations = new Map<string, string>()
  const provisional = new Map<string, { path: string; main: boolean; wt?: Worktree }>()
  const uniquePaths = [...new Set(paths)]
  for (const s of sessions) {
    const path = s.worktreePath || containingWorktree(s.cwd, uniquePaths) || s.cwd
    const key = wtKey(path)
    locations.set(s.id, key)
    if (!places.has(key) && !provisional.has(key)) {
      const kind = recorded.get(key)
      provisional.set(key, { path, main: kind ? kind === 'main' : key === wtKey(ws.path) })
    }
  }
  const byPlace = (items: Session[]) => byProject(items, s => locations.get(s.id) ?? null)
  const rootsByPlace = byPlace(mine)
  const terminalsByPlace = byPlace(myTerminals)
  const chatsByPlace = byPlace(all)
  const list = [...places.values(), ...provisional.values()]
  // Same branch name twice (two clones, two «main»s): the folder tells them apart.
  const names = new Map<string, number>()
  for (const { path, wt } of list) { const n = wt?.meta?.label || wt?.branch || basename(path); names.set(n, (names.get(n) ?? 0) + 1) }
  return list.map(({ path, main, wt }) => {
    const key = wtKey(path)
    const here = rootsByPlace.get(key) ?? []
    const terms = terminalsByPlace.get(key) ?? []
    const hosted = chatsByPlace.get(key) ?? []
    const states = hosted.map(sessionVisualState)
    const task = wt ? taskAtWorktree(tasks, wt) : tasks.find(t => t.worktrees?.some(w => wtKey(w.path) === key))
    const active = !!activeCwd && wtKey(activeCwd) === key
    const attention = states.some((v) => ATTENTION.has(v))
    return {
      ws, wt, path, main, here, hosted, terms, states, task, active, attention,
      dup: (names.get(wt?.meta?.label || wt?.branch || basename(path)) ?? 0) > 1,
      matters: wt ? worktreeMatters(wt, hosted, wt.taskStatus ?? task?.status, active, now, terms.length) : !!(here.length || terms.length),
      rank: attention ? 0 : states.some((v) => BUSY.has(v)) ? 1 : 2,
      last: hosted.length ? Math.max(...hosted.map(tree.turnAt)) : wt?.lastActivityAt ?? 0, // chats: by turn starts, not each event
      name: wt ? worktreeCaption(wt) : basename(path) || path,
      created: wt?.meta?.createdAt ?? (hosted.length ? Math.min(...hosted.map((s) => s.createdAt)) : 0),
      changes: wt?.dirty ?? 0,
    }
  })
}

/** The rows the filters keep (the ones needing you and the one on screen always stay), in the chosen order. */
function filterReason(r: WtRow, p: SbPrefs) {
  if (p.runningOnly && !r.here.length && !r.active) return 'нет работающих чатов'
  return r.attention || r.active || r.wt?.orphan ? '' : worktreeFilterReason(p, {
      main: r.main, detached: !!r.wt?.detached || (!r.wt?.branch && !!r.wt?.head), sleeping: !!r.wt?.meta?.sleeping,
      createdBy: r.wt?.meta?.createdBy ?? r.wt?.createdBy, empty: !r.hosted.length && !r.terms.length && !(r.wt?.dirty ?? 0) && !(r.wt?.ahead ?? 0),
      chats: r.hosted.some((s) => s.origin !== 'cli'),
    })
}

function arrange(rows: WtRow[], p: SbPrefs): WtRow[] {
  return rows.filter(r => !filterReason(r, p)).sort(compareRows(p.sort))
}

function HiddenTreesToggle({ rows, prefs, open, toggle }: { rows: WtRow[]; prefs: SbPrefs; open: boolean; toggle: () => void }) {
  const hidden = rows.flatMap(r => {
    const reason = filterReason(r, prefs) || (!r.matters && (r.wt?.meta?.sleeping ? 'спящее дерево' : 'нет недавней активности'))
    return reason ? [`${r.name} · ${reason}`] : []
  })
  if (!hidden.length) return null
  const label = hidden.length === 1 ? hidden[0] : `скрытые деревья (${hidden.length})`
  return <button type="button" className="tree-row tree-more" style={depth(1)} aria-expanded={open} onClick={toggle}
    data-tip={hidden.join('\n')}><Ellipsis aria-hidden /><span className="ellipsis">{open ? 'Скрыть' : 'Показать'} {label}</span></button>
}

function WorktreeLoadNotice({ ws, loaded, hasRows, grouped = false }: {
  ws: Workspace; loaded: boolean; hasRows: boolean; grouped?: boolean
}) {
  const failed = useSyncExternalStore(worktreeLoader.subscribe, () => worktreeLoader.failed(ws.id))
  const names = useContext(PlaceNames)
  const name = grouped ? ` · ${names.get(wtKey(ws.path)) || ws.name}` : ''
  if (failed) return <button type="button" className="tree-row tree-more" style={depth(1)}
    onClick={() => void worktreeLoader.load(ws.id, 'sidebar')}>Повторить загрузку рабочих деревьев{name}</button>
  if (hasRows) return null
  if (loaded) return <div className="tree-note" style={depth(1)}>Нет рабочих деревьев{name}</div>
  return <div className="tree-skel"><Skeleton rows={2} label={`Загрузка рабочих деревьев…${name}`} /></div>
}

/** «Группировать по»: Нет (one list), Статус or PR — every repository's worktrees together, its name beside each. */
function GroupedWorktrees({ projects, tree }: { projects: Workspace[]; tree: Tree }) {
  const prefs = useSbPrefs()
  const names = useContext(PlaceNames)
  const worktrees = useStore((s) => s.worktrees)
  const tasks = useStore((s) => s.tasks)
  const prs = useStore((s) => s.prs)
  const activeCwd = useActiveCwd()
  const now = useNow()
  const [more, setMore] = useState(false)
  const key = projects.filter((w) => w.isGit).map((w) => w.id).join()
  useGitOnReturn(null, key)
  useEffect(() => {
    for (const id of key.split(',').filter(Boolean)) if (!(id in getState().worktrees)) void worktreeLoader.load(id, 'sidebar')
  }, [key])
  const allRows = useMemo(() => projects.flatMap((ws) => worktreeRows(ws, worktrees[ws.id], tree, tasks, activeCwd, now)),
    [projects, worktrees, tree, tasks, activeCwd, now])
  const rows = useHeld(useMemo(() => more ? allRows.slice().sort(compareRows(prefs.sort)) : arrange(allRows, prefs),
    [allRows, more, prefs]), (r) => wtKey(r.path), useContext(HoldOrder))
  const prOf = (r: WtRow) => {
    const c = prs[wtKey(r.path)]
    return (c && typeof c === 'object' && 'state' in c ? c : null) ?? r.wt?.pr ?? r.task?.pr ?? null
  }
  useEffect(() => {
    if (prefs.group === 'pr') for (const r of rows) if (r.wt?.branch && !r.main && !r.wt.pr && !r.task?.pr) loadPr(r.path)
  }, [prefs.group, rows])
  const shown = more ? rows : rows.filter((r) => r.matters)
  const groupOf = (r: WtRow): string => prefs.group === 'status'
    ? statusGroup(r.states, !!r.wt?.meta?.lastError, (r.wt?.taskStatus ?? r.task?.status) === 'done')
    : prefs.group === 'pr' ? prGroup(prOf(r), r.wt?.taskStatus ?? r.task?.status) : ''
  const groups: [string, string][] = prefs.group === 'status' ? STATUS_GROUPS : prefs.group === 'pr' ? PR_GROUPS : [['', '']]
  return (
    <div className="tree-group tree-flat">
      {groups.map(([g, label]) => {
        const list = shown.filter((r) => groupOf(r) === g)
        if (!list.length) return null
        return (
          <div key={g} role="group" aria-label={label || 'Рабочие деревья'}>
            {label && <div className="tree-note sb-group">{label} <span className="num">· {list.length}</span></div>}
            {list.map((r) => (
              <WorktreeNode key={JSON.stringify([r.ws.id, wtKey(r.path)])} ws={r.ws} wt={r.wt} path={r.path} main={r.main} sessions={r.here} terminals={r.terms} dup={r.dup} kids={tree.kids} active={r.active}
                states={r.states} project={names.get(wtKey(r.ws.path)) || r.ws.name} />
            ))}
          </div>
        )
      })}
      {projects.filter(ws => !(worktrees[ws.id]?.length)).map(ws =>
        <WorktreeLoadNotice key={ws.id} ws={ws} loaded={worktrees[ws.id] !== undefined}
          hasRows={shown.some(r => r.ws.id === ws.id)} grouped />)}
      <HiddenTreesToggle rows={allRows} prefs={prefs} open={more} toggle={() => setMore(!more)} />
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
  const involved = useContext(SelectedPlaces).projects.has(ws.id)
  const projectTip = involved ? `В открытой работе\n${ws.path}` : ws.path
  const mine = tree.rootsByOwner.get(ws.id) ?? []
  const activeCwd = useActiveCwd()
  const worktrees = useStore((s) => s.worktrees[ws.id])
  const tasks = useStore((s) => s.tasks)
  const now = useNow()
  const activeKey = activeCwd && wtKey(activeCwd)
  const holdsActive = !!activeKey && (activeKey === wtKey(ws.path) || (worktrees ?? []).some(w => wtKey(w.path) === activeKey) ||
    mine.some(s => wtKey(s.worktreePath || s.cwd) === activeKey))
  // Keep the project list compact and expand the active project or a newly created worktree.
  const isRoot = ws.kind === 'root'
  const selectedWorker = activeTab?.startsWith('s:') && tree.workers.has(activeTab.slice(2))
  const reveal = holdsActive || !selectedWorker && (worktrees ?? []).some(w => isFresh(w.path, now))
  const inheritedCollapse = useContext(CollapseProjects)
  const [localCollapse, setLocalCollapse] = useState(0)
  const [searchFold, setSearchFold] = useState<string>()
  const expansion = useTreeExpansion(`sb:open:${ws.id}`, reveal, holdsActive ? activeTab : null, false, () => setSearchFold(query))
  const open = expansion.open
  const [chatLimit, setChatLimit] = useState(CHAT_PREVIEW)
  useEffect(() => { setSearchFold(undefined) }, [query])
  const plain = isFolder(ws)
  const current = plain && !!activeCwd && wtKey(activeCwd) === wtKey(ws.path)
  const canExpand = !plain || mine.length > 0
  const contentId = `project-children-${encodeURIComponent(ws.id)}`
  const filtering = !!query
  const expanded = canExpand && (filtering ? searchFold !== query : open)
  const toggle = () => {
    if (!canExpand) return openWorktreeOverview(ws.path)
    if (filtering) setSearchFold(expanded ? query : undefined)
    else { expansion.toggle(); setChatLimit(CHAT_PREVIEW) }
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
  const myTerminals = tree.terminalsByOwner.get(ws.id) ?? []
  // Lazy: only an expanded project asks for its (enriched, slower) worktree list, and again when its sessions change.
  useGitOnReturn(null, expanded && ws.isGit && !plain ? ws.id : '')
  const sig = mine.filter((s) => s.kind !== 'chat' || s.status !== 'idle' || s.finishedAt || s.externalSessionId).map((s) => s.id + s.status).join()
  useEffect(() => {
    if (expanded && ws.isGit && !plain) void worktreeLoader.load(ws.id, 'sidebar')
  }, [expanded, ws.id, ws.isGit, plain, sig])

  const allRows = useMemo(() => plain || !expanded ? [] : worktreeRows(ws, worktrees, tree, tasks, activeCwd, now), [plain, expanded, ws, worktrees, tree, tasks, activeCwd, now])
  const rows = useHeld(useMemo(() => moreChoice ? allRows.slice().sort(compareRows(prefs.sort)) : arrange(allRows, prefs),
    [allRows, moreChoice, prefs]), (r) => wtKey(r.path), useContext(HoldOrder))
  const name = useContext(PlaceNames).get(wtKey(ws.path)) || ws.name
  const projectMatch = !!query && matchesProject(ws, query, name)
  const visible = (filtering && !projectMatch ? rows.filter((r) => r.here.length > 0)
    : moreChoice ? rows : rows.filter((r) => r.matters))
    .toSorted((a, b) => Number(b.main) - Number(a.main))

  const [renaming, setRenaming] = useState(false)
  const projectTree = plain ? undefined : worktrees?.find(w => wtKey(w.path) === wtKey(ws.path))
  const chatLabel = isRoot ? 'Новый чат в общей папке' : plain ? `Новый чат в папке «${name}»`
    : `Новый чат в проекте «${name}» · ${projectTree?.branch || (projectTree && worktreeHead(projectTree)) || 'основная копия'}`
  const linked = visible.filter(r => !r.main)
  const [linkedLimit, setLinkedLimit] = useState(10)
  const shownLinked = linked.filter((r, i) => filtering || i < linkedLimit || r.active || r.wt?.meta?.lastError || r.here.some(c => c.waitingFor || c.openQuestionCount))
  const structure = worktreeLayout(visible)
  const shown = new Set(shownLinked)
  const activeParents = new Set<WtRow>()
  for (const row of shownLinked) {
    for (const ancestor of structure.ancestors(row)) {
      if (!ancestor.main) shown.add(ancestor)
      if (row.active) activeParents.add(ancestor)
    }
  }
  const hiddenLinked = linked.length - shown.size
  const abbreviations = useMemo(() => worktreeAbbreviations(worktrees ?? []), [worktrees])
  const worktreeNode = (r: WtRow, level: number): ReactNode => {
    const children = structure.children.get(r)?.filter(child => shown.has(child))
    return <WorktreeNode key={wtKey(r.path)} ws={ws} wt={r.wt} path={r.path} main={r.main} sessions={r.here} terminals={r.terms}
      dup={r.dup} kids={tree.kids} active={r.active} states={r.states} abbreviations={abbreviations} level={level}>
      {children?.length ? <ChildSpaces parent={r.path} parentName={r.wt?.branch ?? r.name} level={level} rows={children} current={activeParents.has(r)}
        activeTab={activeTab ?? null} render={worktreeNode} /> : null}
    </WorktreeNode>
  }
  const limit = filtering ? Math.max(chatLimit, CHAT_PAGE) : chatLimit
  const preview = plain && expanded && mine.length > limit
    ? mine.filter((chat, i) => i < limit || withKids([chat], tree.kids).some(s => activeChat(s) || activeTab === `s:${s.id}`))
    : mine
  const hiddenChats = mine.length - preview.length

  return (
    <div className="tree-group" data-open={expanded || undefined} data-root={isRoot || undefined}>
      <div className={isRoot ? 'tree-row tree-project sb-head' : 'tree-row tree-project'} data-in-work={involved || undefined} data-tip={projectTip}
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
        {isRoot ? <SectionToggle anchor={projRow} icon={<Folder />} label={name} count={mine.length} open={expanded} match={projectMatch ? ws.path : undefined}
          controls={canExpand ? contentId : undefined} current={current} tip={projectTip} toggle={toggle} onKeyDown={e => { if (isMenuKey(e)) { e.preventDefault(); openMenu(e.currentTarget) } }} /> : <>
        {canExpand ? <button type="button" className="caret project-fold" aria-expanded={expanded}
          aria-controls={contentId}
          aria-label={`${expanded ? 'Свернуть' : 'Раскрыть'} проект «${name}»`} onClick={toggle}>
          <ChevronRight className="chev" aria-hidden />
        </button> : <span className="project-fold" aria-hidden />}
        <button ref={projRow} type="button" className="project-target" data-tip={projectTip} aria-description={projectTip}
          aria-expanded={canExpand ? expanded : undefined} aria-controls={canExpand ? contentId : undefined}
          data-match={projectMatch ? ws.path : undefined}
          aria-current={current ? 'location' : undefined}
          onClick={toggle}
          onKeyDown={(e) => {
            if (drag && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); moveProject(e.key === 'ArrowUp' ? -1 : 1, e.currentTarget); return }
            if (isMenuKey(e)) { e.preventDefault(); openMenu(e.currentTarget) }
          }}
          aria-keyshortcuts={drag ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}>
          <ProjectIcon workspace={ws} />
          <span className="label">{matchedText(name, query)}</span>
        </button></>}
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
          {expanded && !plain && <RowAction label={`Свернуть вложения проекта «${name}»`} tip="Свернуть вложения"
            icon={<ChevronsDownUp />} onClick={() => setLocalCollapse(n => n + 1)} />}
          {projectTree?.available !== false && <RowAction label={chatLabel} tip={`${chatLabel}\n${ws.path}`} icon={<Plus />}
            onClick={() => void newChat({ cwd: ws.path, workspaceId: ws.id })} />}
          <RowAction label={`Действия с проектом «${name}»`} icon={<Ellipsis />} expanded={menu} onClick={openMenu} />
        </span>
      </div>
      <Menu anchor={menuAnchor} open={menu} onClose={() => setMenu(false)}
        items={menu ? [...(!isRoot ? [
          { label: 'Настройки проекта', icon: <Settings />, onSelect: () => {
            setState({ settingsCategory: 'Проекты', settingsProject: { id: ws.id } })
            openScreen('settings')
          } },
          { label: 'Переименовать проект…', icon: <Pencil />, onSelect: () => setRenaming(true) },
        ] : []), ...projectMenu(ws, name)] : []} label={`Проект ${name}`} placement="bottom-end" />
      {renaming && <ProjectNameDialog path={ws.path} original={ws.name} current={prefs.projectNames[ws.id] ?? ''}
        onClose={() => setRenaming(false)} onSubmit={alias => {
          setProjectName(ws.id, alias)
          setRenaming(false)
        }} />}
      {drag && sortMenu && <Menu anchor={dragHandle} open onClose={() => setSortMenu(false)}
        items={([-1, 1] as const).filter(dir => drag.canStep(dir)).map(dir => ({
          label: dir === -1 ? 'Переместить выше' : 'Переместить ниже',
          onSelect: () => { if (dragHandle.current) moveProject(dir, dragHandle.current) },
        }))} label={`Изменить порядок проекта «${name}»`} placement="bottom-end" />}
      {canExpand && (
        <div className="tree-children" id={contentId} hidden={!expanded}>
          {expanded && <CollapseProjects.Provider value={inheritedCollapse + '/' + localCollapse}>
          {plain ? preview.map(s => isRoot && (s.role === 'coordinator' || s.orchestrationPlan)
            ? <RootSessionNode key={s.id} s={s} kids={tree.kids} /> : <SessionNode key={s.id} s={s} kids={tree.kids} base={1} />)
            : (
                <>
                  {structure.roots.filter(r => r.main || shown.has(r)).map(r => worktreeNode(r, 1))}
                  {(hiddenLinked > 0 || !filtering && linkedLimit > 10) && <div className="sb-tree-pages">
                    {hiddenLinked > 0 && <button type="button" className="tree-row tree-more" style={depth(2)}
                      onClick={() => setLinkedLimit(n => n + 10)}><Ellipsis />Показать ещё {Math.min(10, hiddenLinked)} из {hiddenLinked}</button>}
                    {!filtering && linkedLimit > 10 && <button type="button" className="tree-row tree-more" style={depth(2)}
                      onClick={() => setLinkedLimit(10)}>Свернуть список деревьев</button>}
                  </div>}
                  {(!loaded || !worktrees.length) && <WorktreeLoadNotice ws={ws} loaded={loaded} hasRows={visible.length > 0} />}
                  {(!filtering || projectMatch) && <HiddenTreesToggle rows={allRows} prefs={prefs} open={moreChoice} toggle={() => setMore(!moreChoice)} />}
                </>
              )}
          {plain && !filtering && chatLimit > CHAT_PREVIEW && <button type="button" className="tree-row tree-more" style={depth(2)} onClick={() => setChatLimit(CHAT_PREVIEW)}>Свернуть список чатов</button>}
          {hiddenChats > 0 && (
            <button type="button" className="tree-row tree-more" style={depth(plain ? 2 : 1)} onClick={() => setChatLimit(limit + CHAT_PAGE)}>
              <Ellipsis aria-hidden />
              Показать ещё {Math.min(CHAT_PAGE, hiddenChats)} {plural(Math.min(CHAT_PAGE, hiddenChats), 'чат', 'чата', 'чатов')}
            </button>
          )}
          </CollapseProjects.Provider>}
        </div>
      )}
    </div>
  )
}

function ChildSpaces({ parent, parentName, level, rows, current, activeTab, render }: {
  parent: string; parentName: string; level: number; rows: WtRow[]; current: boolean; activeTab: string | null
  render: (row: WtRow, level: number) => ReactNode
}) {
  const query = useContext(SidebarSearch)
  const key = 'sb:children:' + wtKey(parent)
  const region = 'subtrees-' + encodeURIComponent(key)
  const [closedSearch, setClosedSearch] = useState('')
  const { open: saved, toggle } = useTreeExpansion(key, true, current ? activeTab || key : null, false, () => setClosedSearch(query))
  const open = query ? closedSearch !== query : saved
  const label = 'Ответвления от ' + parentName + ' (' + rows.length + ')'
  const working = rows.filter(r => r.states.some(v => BUSY.has(v)) || !!r.wt?.running).length
  const needsAttention = rows.some(r => r.attention || r.wt?.meta?.lastError)
  return (
    <div className="sb-spaces" style={depth(level)} data-current={!open && current || undefined}>
      <button className="sb-spaces-toggle" type="button" aria-expanded={open} aria-controls={region}
        aria-label={[label, working && ('В работе ' + working), needsAttention && 'Нужно внимание'].filter(Boolean).join('. ')}
        data-tip={label} data-tip-trunc onClick={() => query ? setClosedSearch(open ? query : '') : toggle()}>
        <span className="label">Ответвления от {parentName}</span>
        <span className="sb-spaces-number num">({rows.length})</span>
        {needsAttention && <span className="wt-dot" aria-hidden />}
        {!open && !!working && <span className="sb-spaces-busy num" aria-hidden><span className="run-ring" />{working}</span>}
        <ChevronRight className="sb-spaces-arrow" aria-hidden />
      </button>
      <div id={region} role="group" aria-label={label} hidden={!open}>
        {open && rows.map(row => render(row, level + 1))}
      </div>
    </div>
  )
}

interface WorktreeRowProps {
  ws: Workspace; wt?: Worktree; path: string; main: boolean; sessions: Session[]; terminals: Session[]; dup: boolean; kids: Map<string, Session[]>; active: boolean
  states: VisualState[]
  project?: string // grouped lists: whose worktree it is
  pinned?: boolean
  abbreviations?: ReadonlyMap<string, string>
  level?: number
  children?: ReactNode
}

function WorktreeNode(props: WorktreeRowProps) {
  return props.wt?.orphan ? <OrphanRow ws={props.ws} wt={props.wt} /> : <WorktreeRow {...props} />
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

function WorktreeRow({ ws, wt, path, main, sessions, terminals, dup, kids, active, states, project, pinned = false, abbreviations, level = 1, children }: WorktreeRowProps) {
  const indent = pinned ? 0 : Math.min(level, 5)
  const involved = useContext(SelectedPlaces).copies.has(wtKey(path))
  const loaded = useStore(s => s.worktrees[ws.id] !== undefined)
  const facts = wt && worktreeDetails(wt, abbreviations, level > 1)
  const pending = loaded ? 'Нет сведений Git' : 'Ожидаются сведения Git'
  const head = main && (facts?.head || (wt && worktreeHead(wt)))
  const placeTip = [involved && 'В открытой работе', ...(facts?.details ?? [pending]), path].filter(Boolean).join('\n')
  const changed = useStore((s) => wt ? s.git[wtKey(path)]?.status?.files.filter((f) => !f.service).length ?? wt.dirty ?? 0 : 0)
  const task = useStore((s) => wt && taskAtWorktree(s.tasks, wt))
  const [menu, setMenu] = useState(false)
  const [errOpen, setErrOpen] = useState(false)
  const [unread, setUnreadState] = useState(() => isUnread(path))
  const title = useRef<HTMLButtonElement>(null)
  const menuAnchor = useRef<HTMLButtonElement | null>(null)
  const openMenu = (anchor: HTMLButtonElement | null) => { menuAnchor.current = anchor; setMenu(true) }
  const errRow = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const on = () => setUnreadState(isUnread(path))
    window.addEventListener('harness:unread', on)
    return () => window.removeEventListener('harness:unread', on)
  }, [path])
  // Like Orca: the folder's name; the branch, muted, only when it says something else.
  const attempt = useStore(st => {
    if (main || !sessions.length) return ''
    const assignments = sessions.filter(s => s.plan && s.plan.access === 'write')
    if (!assignments.length) return ''
    const labels = assignments.map(s => attemptLabel(s, workerPlan(s, st.sessions)))
    if (!labels.every(Boolean)) return ''
    const current = labels.find(item => item && !item.past)
    if (current) return current.revision > 1 ? 'План v' + current.revision : ''
    return 'История v' + Math.max(...labels.map(item => item!.revision))
  })
  const previous = attempt.startsWith('История')
  const attemptTip = attempt && (previous
    ? 'Рабочее дерево из прошлой версии плана. В текущем плане этот шаг переназначен или удалён.'
    : 'В этом рабочем дереве выполнялся шаг текущего плана.')
  const rawName = wt ? worktreeCaption(wt) : basename(path) || path
  const name = wt?.branch && /^plan-[a-f0-9]{6}-/i.test(rawName) ? wt.branch : rawName
  const branch = wt?.branch
  const chatLabel = `Новый чат в рабочем дереве «${branch ?? name}»`
  const overview = useStore(st => active && st.view.kind === 'wt' && activeTabOfView(st) === null)
  const branchTail = branch?.split('/').pop()
  const showBranch = !!branch && ![branchTail, branch].some((part) => part?.toLowerCase() === name.toLowerCase())
  const detached = wt && !main && !branch && !wt.orphan && wt.available !== false
  const subtitle = !wt ? pending : wt.available === false ? 'Недоступно' : !main && showBranch ? branch : null
  const detachedHead = detached && wt.head && !/^0+$/.test(wt.head)
    ? abbreviations?.get(wt.head.toLowerCase()) ?? wt.head.slice(0, 7) : null
  const where = { workspaceId: ws.id, cwd: path }
  const sleeping = !!wt?.meta?.sleeping
  const ahead = wt?.ahead ?? 0
  // an agent working in a sleeping worktree wins: no moon, no dimming while it runs
  const mark = states.some((v) => ATTENTION.has(v)) ? 'attention' : states.some((v) => BUSY.has(v)) ? 'busy' : sleeping ? 'sleep' : 'idle'
  // The row's caret folds its agents (kept per worktree), always: a folded one that needs you still shows on the mark and in «Ждут вас»
  const foldKey = `sb:${pinned ? 'pin-fold' : 'fold'}:${wtKey(path)}`
  const contentId = `worktree-children-${encodeURIComponent(foldKey)}`
  const canExpand = sessions.length > 0
  const tab = useStore(activeTabOfView)
  const expansion = useTreeExpansion(foldKey, !pinned && (!previous || mark === 'busy' ||
    sessions.some(s => s.pinnedAt || s.waitingFor || s.openQuestionCount || !s.plan && !s.parentId)), active && !pinned ? tab : null, true)
  const folded = canExpand && !expansion.open
  const showSpinner = mark === 'busy' && (!canExpand || folded)
  const toggleFold = expansion.toggle
  const err = wt?.meta?.lastError
  // The server writes { text: «Не удалось удалить: <git's words>», at }: the head is the row, the rest the popover.
  const errFull = typeof err === 'string' ? err : err?.text ?? err?.message
  const errHead = errFull ? /^(Не удалось [^:]+):\s*([\s\S]*)$/.exec(errFull) : null
  const errDelete = (typeof err === 'object' && err?.op === 'delete') || /^Не удалось удалить/.test(errFull ?? '')
  const cleanup = typeof err === 'object' && (err?.op === 'protected' || err?.op === 'cleanup')
  const errTitle = cleanup ? err.op === 'protected' ? 'Дерево сохранено' : 'Не удалось удалить' : errHead?.[1] ?? (errDelete ? 'Не удалось удалить' : 'Ошибка')
  const errText = errHead?.[2] || errFull
  // made by an agent: which chat (worktrees from the projects folder's chats are otherwise a mystery)
  const byAgent = (wt?.meta?.createdBy ?? wt?.createdBy) === 'agent'
  const maker = useStore((s) => (byAgent && wt?.meta?.createdBySession ? s.sessions.find((x) => x.id === wt.meta?.createdBySession) : undefined))
  const makerTip = maker ? `Создал агент в чате «${maker.title || maker.id}». Открыть чат` : 'Создано агентом'
  return (
    <div className="wt" data-active={active} data-sleeping={mark === 'sleep' || undefined} data-linked={!!children || undefined}>
      <div className="tree-row tree-wt" data-subtitle={!!subtitle || undefined} data-in-work={involved || undefined} style={depth(indent)} data-actions-visible={active || menu || undefined}
        data-tip={[name, !wt || wt.available === false ? placeTip : branch, byAgent && (maker ? `создано агентом · чат «${maker.title || maker.id}»` : 'создано агентом')].filter(Boolean).join('\n')}
        onContextMenu={wt ? (e) => { e.preventDefault(); openMenu(title.current) } : undefined}>
        {canExpand ? (
          <button type="button" className="caret" aria-expanded={!folded} aria-controls={contentId}
            aria-label={`${folded ? 'Раскрыть' : 'Свернуть'} рабочее дерево «${main ? branch ?? name : name}»`} onClick={toggleFold}>
            <ChevronDown aria-hidden />
          </button>
        ) : <span className="caret-space" aria-hidden />}
        <button ref={title} type="button" className="project-target tree-wt-target" data-tip={placeTip} aria-description={placeTip}
          disabled={!wt || wt.available === false}
          aria-current={overview ? 'page' : undefined}
          onClick={() => openWorktreeOverview(path)} onKeyDown={(e) => { if (wt && isMenuKey(e)) { e.preventDefault(); openMenu(e.currentTarget) } }}>
          <span className="wt-mark" data-mark={mark} aria-label={mark === 'sleep' ? 'спит' : mark === 'attention' ? 'нужно внимание' : mark === 'busy' ? 'агенты работают' : undefined}>
            {mark === 'sleep' ? <Moon aria-hidden /> : showSpinner ? <span className="run-ring" /> : mark === 'attention' ? <span className="wt-dot" /> : !wt ? <Folder aria-hidden /> : main ? <House aria-label="Основное рабочее дерево" /> : <GitBranch aria-hidden />}
          </span>
          <span className="wt-text">
            <span className="label">
              {head && !branch ? <>{head} <span className="muted">· {name}</span></> : <>
                {main ? branch || name : name}
                {head && <span className="muted"> · {head}</span>}
              </>}
              {dup && !/^plan-[a-f0-9]{6}-/i.test(basename(path)) && <span className="tree-path"> · {basename(path)}</span>}
              {project && <span className="tree-path"> · {project}</span>}
            </span>
            {attempt && <span className="wt-attempt" data-tip={attemptTip} aria-description={attemptTip}
              data-previous={previous || undefined}>{attempt}</span>}
            {detachedHead && <span className="wt-commit" aria-label={'HEAD ' + detachedHead}>{detachedHead}</span>}
            {subtitle && <span className="wt-origin">{subtitle}</span>}
          </span>
        </button>
        {byAgent && (maker
          ? <button type="button" className="wt-maker" aria-label={makerTip} data-tip={makerTip}
            onClick={(e) => { e.stopPropagation(); openSession(maker.id) }} onKeyDown={(e) => e.stopPropagation()}><Bot aria-hidden /></button>
          : <span className="wt-maker" role="img" aria-label={makerTip} data-tip={makerTip}><Bot aria-hidden /></span>)}
        {wt?.meta?.pinned && <Pin className="wt-pin" aria-label="закреплено" />}
        {unread && <span className="wt-unread" aria-label="непрочитано" />}
        <span className="wt-badges">
          {changed > 0 && <SidebarCount icon={<GitCompareArrows aria-hidden />} count={changed} label={`Изменённые файлы: ${changed}`} />}
          {ahead > 0 && <SidebarCount icon={<GitCommitHorizontal aria-hidden />} count={ahead}
            label={`Коммиты вне ${wt?.comparisonBase || 'базовой ветки'}: ${ahead}. Включая уже отправленные на сервер.`} />}
          {terminals.length > 0 && <TerminalCount terminals={terminals} />}
        </span>
        {wt && <span className="actions">
          {wt.available !== false && <RowAction label={chatLabel} tip={`${chatLabel}\n${path}`} icon={<Plus />} onClick={() => void newChat(where)} />}
          <RowAction label="Действия с деревом" icon={<Ellipsis />} expanded={menu} onClick={openMenu} />
        </span>}
      </div>
      {wt && <Menu anchor={menuAnchor} open={menu} onClose={() => setMenu(false)} items={menu ? worktreeMenu(ws, wt, task, ideEnabled()) : []} label={`Рабочее дерево ${name}`} placement="bottom-end" />}
      {wt && errText && (
        <>
          <button ref={errRow} type="button" className="tree-row wt-error" data-protected={cleanup && err.op === 'protected' || undefined} style={depth(pinned ? 1 : 2)} onClick={() => setErrOpen(!errOpen)} aria-expanded={errOpen}>
            <TriangleAlert aria-hidden />{errTitle}
          </button>
          <Popover anchor={errRow} open={errOpen} onClose={() => setErrOpen(false)} placement="bottom-start" label={errTitle} className="wt-error-pop">
            <p className="wt-error-text">{errText}</p>
            {cleanup && !wt.main && <Button size="sm" onClick={() => {
              setErrOpen(false)
              openDialog({ kind: 'wt-cleanup', workspaceId: ws.id })
            }}>Проверить деревья проекта</Button>}
            {errDelete && !wt.main && (
              <Button size="sm" onClick={() => { setErrOpen(false); openDialog({ kind: 'wt-delete', workspaceId: ws.id, path: wt.path }) }}>Повторить</Button>
            )}
          </Popover>
        </>
      )}

      {canExpand && <div className="tree-kids" style={depth(indent)} id={contentId} hidden={folded}>
        {!folded && <HostedChats rows={sessions} kids={kids} base={indent + 1} path={path} />}
      </div>}
      {children}
    </div>
  )
}

function HostedChats({ rows, kids, base, path }: { rows: Session[]; kids: Map<string, Session[]>; base: number; path: string }) {
  const sessions = useContext(SidebarChats)
  const duplicates = useStore(st => duplicateChatLabels(st.sessions))
  const tab = useStore(activeTabOfView)
  const chat = tab?.startsWith('s:') ? sessions.find(s => s.id === tab.slice(2)) : undefined
  return <>{hostedTeams(rows, sessions).map(group => {
    if (!group.owner || group.rows.length === 1) return <SessionNode key={group.rows[0].id} s={group.rows[0]} kids={kids} base={base} />
    const current = !!chat && (chat.id === group.owner.id || chat.parentId === group.owner.id ||
      !!chat.plan && chat.plan.planId === group.owner.orchestrationPlan?.id ||
      !!chat.routingId && chat.routingId === group.owner.routingId)
    return <SidebarDisclosure key={group.owner.id} id={`sb:hosted:${wtKey(path)}:${group.owner.id}`} label={duplicates.get(group.owner.id) || group.owner.title}
      count={group.rows.length} level={base} current={current} target={current ? tab : null}>
      <WorkerList rows={group.rows} kids={kids} base={base + 1} level={0} />
    </SidebarDisclosure>
  })}</>
}

function WorkerList({ rows, kids, base, level, links }: { rows: Session[]; kids: Map<string, Session[]>; base: number; level: number; links?: Session[] }) {
  const [limit, setLimit] = useState(CHAT_PREVIEW)
  const query = useContext(SidebarSearch)
  const tab = useStore(activeTabOfView)
  const visible = query ? rows : rows.filter((s, index) => index < limit || withKids([s], kids)
    .some(child => activeChat(child) || tab === 's:' + child.id))
  const more = Math.min(CHAT_PAGE, rows.length - visible.length)
  return <>{visible.map(s => links?.includes(s)
    ? <SessionRow key={s.id} s={s} nested level={base + level} />
    : <SessionNode key={s.id} s={s} kids={kids} base={base} level={level} />)}
    {more > 0 && <button type="button" className="tree-row tree-more" style={depth(base + level)} onClick={() => setLimit(limit + CHAT_PAGE)}>
      Показать ещё {more} {plural(more, 'исполнителя', 'исполнителей', 'исполнителей')}
    </button>}
    {!query && limit > CHAT_PREVIEW && <button type="button" className="tree-row tree-more" style={depth(base + level)} onClick={() => setLimit(CHAT_PREVIEW)}>Свернуть список исполнителей</button>}
  </>
}

/** A top-level session and, under it, its workers (harness chats) and the agent's own internal sub-agents. */
function SessionNode({ s, kids, level = 0, base = 2, links }: { s: Session; kids: Map<string, Session[]>; level?: number; base?: number; links?: Session[] }) {
  const showFinished = useStore(st => showFinishedSubagents(st.settings))
  const { active: children, finished } = splitSubagents(kids.get(s.id) ?? [], kids, showFinished)
  const internal = useStore((st) => st.subagents[s.id])
  const scope = withKids([s], kids)
  // Filtering out a child chat must not bring it back as a read-only registry row.
  const registry = internal?.items.length
    ? standaloneRegistryAgents(internal.items, [...scope, ...getState().sessions.filter(child => child.parentId === s.id)])
    : []
  const registryActive = registry.filter(a => showFinished || a.state !== 'done')
  const registryDone = registry.filter(a => !showFinished && a.state === 'done')
  const query = useContext(SidebarSearch)
  const [searchFold, setSearchFold] = useState<string>()
  const activeTab = useStore(activeTabOfView)
  const opensFinished = withKids(finished, kids).some(child => `s:${child.id}` === activeTab)
  const opensChild = opensFinished || withKids(children, kids).some(child => `s:${child.id}` === activeTab)
  const pending = s.orchestrationPlan?.nodes.filter(n => n.state === 'pending' && !n.sessionId && !n.unknown).length ?? 0
  const count = children.length + registry.length + finished.length + (links?.length ?? 0)
  const members = [...scope.filter(child => child.id !== s.id), ...(links ?? [])]
  const activeCount = planLiveCount(members, new Set(members.map(child => child.id)))
  const teamView = useSbPrefs().teamView
  const progress = (teamView && count || s.orchestrationPlan)
    ? teamProgress(members, s.orchestrationPlan, { activeIssuesOnly: true }) : null
  const activeTeam = opensChild || activeTab === `s:${s.id}` || links?.some(child => activeTab === `s:${child.id}`)
  const expansion = useTreeExpansion(`sb:children:${s.id}`, false, activeTeam ? activeTab : null, false, () => setSearchFold(query))
  const open = query ? searchFold !== query : expansion.open
  const toggle = () => {
    if (query) setSearchFold(open ? query : undefined)
    else expansion.toggle()
  }
  return (
    <>
      <SessionRow s={s} teamSummary={progress?.summary} teamIssue={progress?.issue} nested={level > 0} level={base + level} caret={count || pending ? { open, count, activeCount, toggle } : undefined} />
      {(count > 0 || pending > 0) && open && (
        <div className="tree-kids" style={depth(Math.min(5, base + level))} role="group" id={`sidebar-kids-${encodeURIComponent(s.id)}`} aria-label={`Исполнители чата «${s.title}»`}>
          <WorkerList rows={[...children, ...(links ?? []), ...finished]}
            links={links} kids={kids} level={level + 1} base={base} />
          {pending > 0 && <div className="tree-note" style={depth(base + level + 1)}>Ожидают запуска · {pending}</div>}
          {registryActive.map(a => <RegistryRow key={a.id} a={a} level={base + level + 1} />)}
          {registryDone.map(a => <RegistryRow key={a.id} a={a} level={base + level + 1} />)}
        </div>
      )}
    </>
  )
}

function RootSessionNode({ s, kids }: { s: Session; kids: Map<string, Session[]> }) {
  const sessions = useContext(SidebarChats)
  const members = useMemo(() => new Set(s.orchestrationPlan?.nodes.map(n => n.sessionId)), [s.orchestrationPlan])
  const local = useMemo(() => new Set(withKids([s], kids).map(child => child.id)), [s, kids])
  const links = sessions.filter(child => !child.archived && !child.system && !child.virtual && !local.has(child.id) && (members.has(child.id) || child.parentId === s.id))
  return <SessionNode s={s} kids={kids} base={1} links={links} />
}

function RegistryRow({ a, level }: { a: SubAgent; level: number }) {
  return (
    <div className="tree-row tree-sess tree-sub" style={depth(Math.min(5, level))} data-tip={[a.name, a.model].filter(Boolean).join(' · ')}>
      <SubStateIcon state={a.state} />
      <span className="label">
        <span className="sess-mainline">
          <span className="sess-l1">{a.name}{a.activity?.tool && <span className="sess-doing"> · {a.activity.tool}</span>}</span>
        </span>
      </span>
      {a.tokensIn + a.tokensOut > 0 && <span className="meta">{tokens(a.tokensIn + a.tokensOut)}</span>}
    </div>
  )
}

// a row re-renders when its own chat (or its place in the tree) changes, not on every event of every agent
const SessionRow = memo(SessionRowView, (p, n) => p.s === n.s && p.teamIssue === n.teamIssue && p.teamSummary === n.teamSummary && p.nested === n.nested && p.level === n.level && p.caret?.open === n.caret?.open && p.caret?.count === n.caret?.count && p.caret?.activeCount === n.caret?.activeCount && p.caret?.toggle === n.caret?.toggle)

function SessionRowView({ s, nested, level = 0, caret, teamSummary, teamIssue }: {
  s: Session; nested: boolean; teamSummary?: string; teamIssue?: string; level?: number; caret?: { open: boolean; count: number; activeCount: number; toggle: () => void }
}) {
  const timeLabel = useContext(TimeLabelRef)
  const place = s.worktreePath || s.cwd
  const placeName = useContext(PlaceNames).get(wtKey(place)) || basename(place) || place
  const from = useStore((st) => s.parentId ? st.sessions.find((p) => p.id === s.parentId) : undefined)
  const [menu, setMenu] = useState(false)
  const [worktreeMenu, setWorktreeMenu] = useState(false)
  const worktreeAnchor = useRef<HTMLButtonElement>(null)
  const menuAnchor = useRef<HTMLButtonElement>(null)
  const openMenu = (anchor: HTMLButtonElement | null) => { menuAnchor.current = anchor; setMenu(true) }
  const [editing, setEditing] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const row = useRef<HTMLDivElement>(null)
  const returnToTitle = useRef(false)
  useLayoutEffect(() => {
    if (!editing && returnToTitle.current) {
      returnToTitle.current = false
      row.current?.querySelector<HTMLButtonElement>('button.label')?.focus({ preventScroll: true })
    }
  }, [editing])
  // built only when the menu opens
  const items = !menu ? [] : sessionMenu(s, () => setEditing(true)).map((it) =>
    // «В архив» from the sidebar: the row slides out first, then goes.
    it.label === 'В архив' ? { ...it, onSelect: () => { setLeaving(true); window.setTimeout(() => void archiveSession(s).then((ok) => { if (!ok) setLeaving(false) }), 160) } } : it)
  if (menu && s.kind === 'chat' && !s.virtual) items.unshift({ label: 'Копировать ID чата', icon: <ClipboardCopy />, onSelect: () => copy(s.id, 'ID чата') })
  if (menu && from) items.push({ label: 'Перейти к родительскому чату', icon: <ArrowUp />, onSelect: () => openSession(from.id) })
  const current = useStore((st) => activeTabOfView(st) === `s:${s.id}`)
  useLayoutEffect(() => {
    const el = row.current
    const tree = el?.closest<HTMLElement>('.tree')
    if (!current || !el || !tree) return
    const frame = requestAnimationFrame(() => {
      // A root team may also link to this worker. Reveal its physical row when both are mounted.
      const physical = tree.querySelector('.wt [data-session-id="' + CSS.escape(s.id) + '"][aria-current="true"]')
      if (physical && physical !== el) return
      const item = el.getBoundingClientRect()
      const viewport = tree.getBoundingClientRect()
      if (item.top < viewport.top) tree.scrollTop += item.top - viewport.top
      else if (item.bottom > viewport.bottom) tree.scrollTop += item.bottom - viewport.bottom
    })
    return () => cancelAnimationFrame(frame)
  }, [current, s.id])
  // its sub-agents at work (a number: the row redraws only when it changes)
  const kidsWorking = useStore((st) => { let n = 0; for (const x of st.sessions) if (x.parentId === s.id && !x.archived && x.status === 'running') n++; return n })
  const now = useNow()
  const tool = useCurrentTool(s)
  const v = sessionIndicatorState(s, kidsWorking > 0 || !!s.bgShells?.length)
  const unseen = v === 'idle' && unseenReply(s)
  const newAnswer = unseen && !teamIssue && !s.cliPending && !s.queued && !s.stopping && !s.startBlocked &&
    !s.acpRecovery && !s.revive?.due && !s.startRetryAt && !s.planProgress?.needsReview &&
    !(s.changeReview && s.changeReview.turn === s.turnCount && ['assessing', 'running', 'failed'].includes(s.changeReview.state)) &&
    (!s.orchestrationPlan || s.orchestrationPlan.settledAt && s.orchestrationPlan.nodes.every(n => n.state === 'accepted'))
  const line = useStateLine(s)
  const open = () => openSession(s.id)
  const preview = s.preview.split('\n').map((l) => l.trim()).filter(Boolean).pop()
  // What it is doing: the tool in use («Выполняет: Edit»), a coordinator watching its workers, else the last line.
  const watching = s.role === 'coordinator' && v === 'running' && !tool
  const cards = useSbPrefs() // «Отображение карточек»
  // the activity slot also says «прервана», «нет вывода 3 мин», «запуск · 12 с»: no pills on the row
  const doing = !cards.showAction || (v === 'interrupted' && (s.interrupted?.noticeOnly || needsPullReview(s))) ? ''
    : v === 'interrupted' ? `прервана${s.interrupted?.lastActivity ? ` на: ${s.interrupted.lastActivity}` : ''}`
      : v === 'stalled' || v === 'starting' ? line
        : v === 'running' ? (tool ? `Выполняет: ${tool}` : watching ? 'Наблюдает за исполнителями' : '') : !nested && (v === 'idle' || v === 'done') && cards.cards === 'detailed' ? preview : '' // a compact row: the title, not the tail of the last answer
  const configuredModel = useStore((st) => st.agents.find((agent) => agent.id === s.agent)?.defaultModel)
  const model = sidebarModel(s, configuredModel)
  const role = s.system ? 'Служебная сессия. ' : s.virtual ? `${builtInLabel(s)}. ` : s.role ? `${ROLE[s.role]}. ` : ''
  const plan = useStore(st => workerPlan(s, st.sessions))
  const name = workerName(s, plan)
  const attempt = attemptLabel(s, plan)
  const generated = s.planTitleAuto && attempt
  const roleTitle = generated ? attempt.role || (s.plan?.access === 'write' ? 'Исполнитель' : 'Проверка') : ''
  const autoReview = s.role === 'reviewer' && from?.plan && /^Ревью (?:T-\d+$|· )/.test(s.title)
  const duplicate = useStore(st => duplicateChatLabels(st.sessions).get(s.id))
  const title = roleTitle || duplicate || (autoReview ? 'Ревью · план v' + from.plan!.revision : name.primary || s.id)
  const subtitle = generated ? planHeadline(name.primary.replace(/^T-\d+:\s*/, '')) : name.secondary
  const search = useContext(SidebarSearch)
  const matched = search && [title, subtitle, s.title, name.teamRole].some(value => value?.toLowerCase().includes(search))
  const details = [name.description, newAnswer ? 'Новый ответ' : statusText(s, kidsWorking), teamSummary, cards.showModel && (model.id ? `${model.source}: ${model.id}` : model.source),
    placeName, place, cards.showAction && doing].filter(Boolean).join(' · ')
  const when = cards.showTime ? relTime(s.lastActivityAt, now).replace('только что', 'сейчас') : '' // short: the title needs the room
  // worktrees its agent made elsewhere (a chat in the projects folder makes them in the projects): which, and one click there
  const made = (useContext(MadeBy).get(s.id) ?? []).filter((w) => wtKey(w.path) !== wtKey(s.worktreePath ?? s.cwd))
  const madeTip = made.length === 1 ? `Открыть рабочее дерево агента «${worktreeCaption(made[0])}»` : `Рабочие деревья агента (${made.length})`
  return (
    <>
    <div
      ref={row}
      className="tree-row tree-sess" data-session-id={s.id}
      data-match={matched || undefined}
      role="group"
      data-s={v}
      data-unseen={unseen || undefined}
      data-seen={(v === 'done' && !unseenDone(s)) || undefined}
      data-nested={nested || !!s.parentId || undefined}
      data-enter={s.createdAt > APP_START || undefined}
      data-leaving={leaving || (s.archived && !isLegacyArchivedSubagent(s)) || undefined}
      aria-current={current ? 'true' : undefined}
      onClick={editing ? undefined : open}
      onContextMenu={editing ? undefined : (e) => { e.preventDefault(); openMenu(e.currentTarget.querySelector('button.label')) }}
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
      {teamIssue && (v === 'idle' || v === 'plan_incomplete' || v === 'turn_incomplete') ? <TriangleAlert className="st team-issue" role="img" aria-label={teamIssue} data-tip={teamIssue} />
        : newAnswer ? <StateIcon state="done" label="Новый ответ" tip={details} />
        : <StatusIcon session={s} kidsWorking={kidsWorking} tip={details} />}
      {editing ? (
        <input className="input tree-rename" autoFocus defaultValue={s.title} aria-label="Название чата"
          onClick={(e) => e.stopPropagation()}
          onBlur={(e) => { setEditing(false); void renameSession(s, e.currentTarget.value) }}
          onKeyDown={e => {
            e.stopPropagation()
            if (e.nativeEvent.isComposing || e.keyCode === 229 || (e.key !== 'Enter' && e.key !== 'Escape')) return
            e.preventDefault()
            returnToTitle.current = true
            if (e.key === 'Escape') e.currentTarget.value = s.title
            e.currentTarget.blur()
          }} />
      ) : (
        <button type="button" className="label" aria-label={[`${role}${title}`, teamIssue].filter(Boolean).join('. ')}
          data-tip={subtitle && subtitle !== title ? `${title}\n${subtitle}` : title}
          data-tip-trunc={!generated || !subtitle || subtitle === title || undefined}
          aria-description={details} onKeyDown={e => { if (isMenuKey(e)) { e.preventDefault(); openMenu(e.currentTarget) } }}>
          {s.origin === 'cli' && <CliGlyph />}
          <span className="sess-title">{matchedText(title, search)}</span>{subtitle && subtitle !== title && <span className="sess-doing"> · {matchedText(subtitle, search)}</span>}
        </button>
      )}
      {cards.teamView && <button className="icon-btn icon-btn-sm sess-link" type="button" data-tip={`${placeName}\n${place}`}
        aria-label={`Открыть рабочее место ${placeName}`} onClick={e => { e.stopPropagation(); openWorktreeOverview(place) }}><FolderGit2 aria-hidden /></button>}

      {made.length > 0 && (
        <button ref={worktreeAnchor} type="button" className="wt-stat wt-term num" aria-label={madeTip} data-tip={madeTip}
          aria-haspopup={made.length > 1 ? 'menu' : undefined} aria-expanded={made.length > 1 ? worktreeMenu : undefined}
          onClick={(e) => { e.stopPropagation(); if (made.length === 1) openWorktreeOverview(made[0].path); else setWorktreeMenu(true) }} onKeyDown={(e) => e.stopPropagation()}>
          <GitBranch aria-hidden />{made.length}
        </button>
      )}
      {!!caret?.activeCount && <SidebarCount icon={<Play aria-hidden />} tone="run" count={caret.activeCount} label={`Активные исполнители: ${caret.activeCount}`} />}
      <span className="sess-tail">
        {when && <span className="sess-time"><span ref={timeLabel}>{when}</span></span>}
        <span className="actions">
          {from && <button className="icon-btn icon-btn-sm sess-link sess-parent" type="button" aria-label={`К чату «${from.title}»`} data-tip={`К чату «${from.title}»`}
            onClick={e => { e.stopPropagation(); openSession(from.id) }}><ArrowUp aria-hidden /></button>}
          <RowAction label="Действия с чатом" icon={<Ellipsis />} expanded={menu} onClick={openMenu} />
        </span>
      </span>
    </div>
    <Menu anchor={menuAnchor} open={menu} onClose={() => setMenu(false)} items={items} label={`Чат ${s.title}`} placement="bottom-end" />
    {worktreeMenu && <Menu anchor={worktreeAnchor} open onClose={() => setWorktreeMenu(false)} label={madeTip} placement="bottom-end"
      items={made.map(w => ({ label: worktreeCaption(w), hint: w.path, onSelect: () => openWorktreeOverview(w.path) }))} />}
    </>
  )
}

/** A chat adopted from the GigaCode CLI history: a small muted terminal mark before its title, nothing more. */
export function CliGlyph() {
  return <SquareTerminal className="cli-glyph" aria-label="из CLI" />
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
