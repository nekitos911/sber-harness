import { useEffect, useState, useSyncExternalStore } from 'react'
import { loadDraft, saveDraft } from './lib/draft.ts'
import type { DraftFile } from './components/chat/composerHistory.ts'
import type { MessageReply } from './types'
import { pasteIds, restorePasteIds, type PasteIds } from './lib/composerPastes.ts'
import { sameReply } from './lib/composerDraft.ts'
import { isClipboardDirectory } from './lib/attachments.ts'
import { canKeepWorker, protectWorker, showFinishedSubagents } from './lib/finishedSubagents.ts'
import type { PrItem, PrKey, PrListState } from './lib/prsMine'
import type { PrObservations } from './lib/prStateModel'
import type { AgentGitJob } from './lib/agentGit'
import type { ResourceUsage, ResourceProcess, ExecutionBudget, AgentInfo, AgentMeta, HistoryItem, RecoveryState, GitStatus, SddPlan, Settings, Integrations, Message, Notification, Session, SubAgent, Task, Workspace, Worktree, DeletedTokenUsage } from './types'
import type { TranscriptMeta } from './lib/transcriptPages'
import type { DiffFile } from './lib/diff'
import type { PrState } from './lib/pr'
import type { PanelTab } from './lib/panelTabs'
import type { BranchCheck } from './lib/branchFreshness'

export type Screen = 'home' | 'board' | 'agents' | 'prs' | 'inbox' | 'settings' | 'setup'

/** The build the server runs, as the status bar shows it (version + build time). */
export type AppVersion = { version: string; build: string | null; builtAt: string | null }

export type RecordedEditRef = { sessionId: string; messageId: string; file?: string }

/** A tab always lives in one worktree (cwd): chats and terminals by their session cwd, files and diffs by theirs. */
export type Tab =
  | { kind: 'session'; id: string }
  | { kind: 'file'; cwd: string; path: string }
  | { kind: 'diff'; cwd: string; path: string | null; rev?: string; scope?: 'base' }
  | { kind: 'recorded-diff'; cwd: string; path: string; refs: RecordedEditRef[] }
  | { kind: 'history'; cwd: string; agent: string; id: string; title: string } // a CLI-recorded chat, read-only

/** A page over a list screen: one task of «Задачи», one PR of «Пулл-реквесты» (the list stays mounted under it). */
export type Detail = { kind: 'task'; id: string } | { kind: 'pr'; pr: PrItem }

/** Main area: a full-screen global view (maybe with a detail page), or one worktree with its own tab strip. */
export type View = { kind: 'screen'; screen: Screen; detail?: Detail } | { kind: 'wt'; cwd: string; overview?: true }

export interface WtTabs { cwd: string; tabs: Tab[]; active: string | null }

/** A history entry for back/forward: a screen, or a worktree with the tab shown in it. */
export type Loc = { screen: Screen; detail?: Detail } | { cwd: string; tab: string | null }

export type DialogRequest =
  | { kind: 'workspace'; from?: string; stay?: boolean } // from: where «Обзор…» starts (the projects folder)
  | { kind: 'chat'; workspaceId?: string; cwd?: string }
  | { kind: 'terminal'; workspaceId?: string; cwd?: string }
  | { kind: 'worktree'; workspaceId?: string }
  | { kind: 'pr'; cwd: string; base?: string }
  | { kind: 'start'; taskId: string }
  | { kind: 'wt-delete'; workspaceId: string; path: string }
  | { kind: 'wt-info'; workspaceId: string; path: string }
  | { kind: 'wt-cleanup'; workspaceId?: string }
  | { kind: 'folder-chat' }
  | { kind: 'recovery' }
  | { kind: 'session-delete'; id: string }
  | ({ kind: 'confirm'; title: string; text: string; ok: string; danger?: boolean } & ({ wait?: false; onConfirm: () => void } | { wait: true; onConfirm: () => Promise<boolean> }))
  | { kind: 'session-archive'; id: string } // still working: confirm stopping it
  | { kind: 'session-perms'; id: string }
  | { kind: 'bind-task'; id: string } // «Привязать задачу» to a chat that worked without one

export interface Toast { id: number; text: string; tone: 'info' | 'ok' | 'error'; href?: string; leaving?: boolean }

/** A long operation in flight (lib/jobs): label, the server's current step, and error. Inline jobs show in their dialog. */
export interface Job { id: string; label: string; step: string | null; started: number; error: string | null; acknowledge?: () => void; inline?: boolean; actionKey?: string }

/** Git state of one worktree: status plus the whole-tree diff parsed once (per-file +N −M and inline diffs). */
export interface GitInfo { status: GitStatus | null; error: string | null; files: DiffFile[] | null; accessBlocked?: boolean; scanId?: string }

type Theme = 'dark' | 'light'
type DraftContents = {
  reply: MessageReply | null; files: DraftFile[]; pasteIds: PasteIds
  sourceText?: string; detached?: boolean
}

interface Prefs {
  view: View
  wt: Record<string, WtTabs> // key = normPath(cwd): every worktree remembers its tabs and active tab
  sidebar: boolean
  sidebarWidth: number
  panelWidth: number // the right panel, dragged by its left edge
  panel: boolean
  sharedPanel: boolean | null
  panelTabs: Record<string, PanelTab>
  motion: 'auto' | 'economy' | 'smooth' | 'off'
  queueFollowups: boolean
  theme: Theme | null // null follows the operating system
  drafts: Record<string, string> // unsent composer text per chat session
  draftContents: Record<string, DraftContents>
}

const settingsCategories = ['Рабочее место', 'Ресурсы', 'Агенты', 'Субагенты', 'MCP', 'Проекты', 'Задачи и Git', 'pr-connection', 'tasks-connection', 'Безопасность', 'Диагностика'] as const

export interface State extends Prefs {
  closedTabs: Record<string, Tab>
  fileJump?: { view: View; line: number }
  defaultProjectsDir?: string
  conn: 'connecting' | 'open' | 'closed'
  connectionAttempt?: number
  loaded: boolean
  authExpired: boolean // server restarted with a new token: only a reload helps
  scheme: Theme
  tasks: Task[]
  executionBudget?: ExecutionBudget
  sessions: Session[]
  deletedTokenUsage?: DeletedTokenUsage[]
  tokenResetHistory?: import('./types').TokenResetRecord[]
  workspaces: Workspace[]
  notifications: Notification[]
  closedEscalations: Record<string, number>
  agents: AgentInfo[]
  defaultAgent: string | null
  shell: string
  shellProfiles: import('./types').ShellProfile[]
  integrations: Integrations
  messages: Record<string, Message[]>
  transcripts: Record<string, TranscriptMeta>
  subagents: Record<string, { items: SubAgent[]; problems: string[] }>
  worktrees: Record<string, Worktree[]>
  git: Record<string, GitInfo> // key = normPath(cwd)
  gitPushes: Record<string, number>
  gitChecks: Record<string, { branch: string; pushes: number; started: number; busy: boolean; data?: BranchCheck; error?: string }>
  agentMeta: Record<string, AgentMeta | null> // null = this server has no /agents/:id/info
  settingsCategory: typeof settingsCategories[number]
  settingsProject?: { id: string; tool?: 'mcp' | 'hooks' }
  settingsModelAgent: string | null
  settings: Settings | null // loaded on demand (pickers need grades; the settings screen edits it)
  prs: Record<string, PrState | undefined> // key = normPath(cwd): PR of the branch checked out there
  prsMine: Partial<Record<PrKey, PrListState>> // GET /api/prs: «Мои» / «По задачам»
  prsLoading: Partial<Record<PrKey, boolean>>
  prsExact: PrObservations
  sdd: Record<string, SddPlan[] | null> // key = normPath(cwd): /full-task plans and verdicts (null: server lacks it)
  recentFolders: string[]
  slowStarts: Record<string, number[]> // sessionId -> how long the last turns sat in phase «starting» (ms)
  agentGit: Record<string, AgentGitJob | undefined> // key = normPath(cwd): a commit / push / PR the agent is doing there
  sbOverlay: boolean // narrow window: the sidebar opened over the content from its icon rail
  panelOverlay: boolean // narrow window: the right panel opened over the content
  historyErrors: Record<string, string>
  history: Record<string, HistoryItem[]> // key = normPath(cwd): CLI-recorded chats of that folder
  recovery: RecoveryState | null // interrupted sessions waiting for «продолжить» or «не продолжать»
  demo: boolean
  features: string[] // optional API groups of this server; an optional endpoint is called only when listed
  version: AppVersion | null // the build this server runs (old servers: none)
  dirty: Record<string, boolean>
  toasts: Toast[]
  jobs: Job[]
  agentsMode: import('./lib/agentsBoard').Filter
  dialog: DialogRequest | null
  back: Loc[]
  forward: Loc[]
  // Only for the current hop. Never persist message references in tab preferences.
  mailLink?: { from: string; to: string; receipt?: string }
  desktop: DesktopBridge | null // set only in the desktop window, which has no native title bar of its own
}

export interface KeepAwakeState { mode: 'off' | 'agent' | 'always'; active: boolean; warning: string }

/** What the desktop shell lets the app do with its own window (preload only supplies it in the desktop window). */
export interface DesktopBridge {
  platform: string
  maximizable: boolean
  closable: boolean
  maximized: boolean
  minimize: () => void
  toggleMaximize: () => void
  close: () => void
  newWindow?: () => Promise<boolean>
  preferences?: (patch?: { close?: string; notifications?: boolean }) => Promise<{ close: string; notifications: boolean }>
  keepAwake?: (mode?: KeepAwakeState['mode']) => Promise<KeepAwakeState>
  onKeepAwake?: (callback: (state: KeepAwakeState) => void) => () => void
  runtimeMode?: () => Promise<string>
  resourceMetrics?: (accounted: ResourceProcess[]) => Promise<ResourceUsage>
  cancelDrain?: () => Promise<void>
  onClosePrompt?: (callback: (prompt: { id: number; phase: 'ask' | 'stop' | 'dismiss' }) => void) => () => void
  closeResponse?: (id: number, action: string, remember?: boolean) => Promise<void>
  onDestination?: (callback: (target: { sessionId?: string; taskId?: string; screen?: 'agents' | 'inbox' }) => void) => () => void
  pickFolder?: (initial?: string) => Promise<string | null>
  onMaximized: (fn: (value: boolean) => void) => (() => void) | void
}

export const tabKey = (t: Tab): string => {
  switch (t.kind) {
    case 'session': return `s:${t.id}`
    case 'file': return `f:${t.path}`
    case 'diff': return t.scope === 'base' ? 'base-diff' : `d:${t.rev ? `${t.rev}:` : ''}${t.path ?? ''}`
    case 'recorded-diff': {
      const first = t.refs[0]
      const last = t.refs.at(-1)
      return `r:${first?.sessionId}/${first?.messageId}:${last?.sessionId}/${last?.messageId}:${t.refs.length}:${t.path}`
    }
    case 'history': return `h:${t.agent}:${t.id}`
  }
}

import { wtKey, containingWorktree } from './lib/workContext.ts'
export { wtKey, containingWorktree } from './lib/workContext.ts'

export const tabDomId = (cwd: string, key: string) => encodeURIComponent(JSON.stringify([wtKey(cwd), key]))

const PREFS_KEY = 'harness.ui.v2'
const DRAFT_RETRY_KEY = 'harness.ui.unsaved-drafts'
const TAB_NAV_KEY = 'harness.ui.navigation'
const HISTORY_KEY = 'harness.navigation.v1'
const defaultPrefs: Prefs = {
  queueFollowups: false,
  draftContents: {},
  view: { kind: 'screen', screen: 'home' }, wt: {}, sidebar: true, sidebarWidth: 288, panelWidth: 300, panel: true, sharedPanel: null, panelTabs: {}, theme: null, motion: 'auto', drafts: {},
}

const SCREENS = new Set<Screen>(['home', 'board', 'agents', 'prs', 'inbox', 'settings', 'setup'])
const validView = (v: unknown): v is View => {
  const x = v as View | null
  const d = x?.kind === 'screen' ? x.detail : undefined
  const detailOk = !d || (d.kind === 'task' && typeof d.id === 'string') || (d.kind === 'pr' && typeof d.pr?.index === 'number')
  return !!x && ((x.kind === 'screen' && SCREENS.has(x.screen) && detailOk) || (x.kind === 'wt' && typeof x.cwd === 'string' && (x.overview === undefined || x.overview === true)))
}

function validTab(value: unknown): value is Tab {
  const t = value as Tab | null
  if (!t || typeof t !== 'object') return false
  if (t.kind === 'session') return typeof t.id === 'string'
  if (typeof t.cwd !== 'string' || !t.cwd) return false
  if (t.kind === 'recorded-diff') return typeof t.path === 'string' && Array.isArray(t.refs) && t.refs.length > 0 &&
    t.refs.every((r) => r && typeof r.sessionId === 'string' && typeof r.messageId === 'string' &&
      (r.file === undefined || typeof r.file === 'string'))
  if (t.kind === 'history') return typeof t.id === 'string' && typeof t.agent === 'string' && typeof t.title === 'string'
  if (t.kind === 'file') return typeof t.path === 'string'
  return t.kind === 'diff' && (typeof t.path === 'string' || t.path === null) && (t.rev === undefined || typeof t.rev === 'string')
    && (t.scope === undefined || t.scope === 'base' && t.path === null && !t.rev)
}

function mergeTabs(wt: Record<string, WtTabs>, cwd: string, tabs: Tab[], selected: string | null) {
  const key = wtKey(cwd)
  const old = wt[key]
  const entries = new Map((old?.tabs ?? []).map((t) => [tabKey(t), t]))
  for (const tab of tabs) if (!entries.has(tabKey(tab))) entries.set(tabKey(tab), tab)
  const active = selected && entries.has(selected) ? selected : old?.active ?? entries.keys().next().value ?? null
  wt[key] = { cwd: old?.cwd ?? cwd, tabs: [...entries.values()], active }
}

function readHistory(): Pick<State, 'back' | 'forward'> {
  const locations = (value: unknown): Loc[] => !Array.isArray(value) ? [] : value.slice(-50).filter((l) =>
    l && typeof l === 'object' && ('screen' in l
      ? validView({ ...l, kind: 'screen' })
      : typeof l.cwd === 'string' && (l.tab === null || typeof l.tab === 'string')))
  try {
    const history = JSON.parse(sessionStorage.getItem(HISTORY_KEY) ?? 'null')
    return { back: locations(history?.back), forward: locations(history?.forward) }
  } catch {
    return { back: [], forward: [] }
  }
}

type TabNavigation = Pick<State, 'view' | 'wt' | 'settingsCategory' | 'settingsModelAgent' | 'settingsProject'>

function saveTabNavigation({ view, wt, settingsCategory, settingsModelAgent, settingsProject }: TabNavigation) {
  try { sessionStorage.setItem(TAB_NAV_KEY, JSON.stringify({ view, wt, settingsCategory, settingsModelAgent, settingsProject })) } catch { /* storage unavailable */ }
}

type SharedPrefs = Partial<Prefs>
type DraftEdit = { before: string | null; beforeContents?: DraftContents; text: string | null; contents?: DraftContents }
const pendingDrafts = new Map<string, DraftEdit>()
const legacyDrafts = new Map<string, DraftContents>()

function legacyContents(id: string): DraftContents {
  return { reply: loadDraft('reply:' + id), files: loadDraft('chat-attachments:' + id) ?? [], pasteIds: {} }
}

// Версия 0.1.114 меняет drafts и оставляет незнакомый ей draftContents.
// Нельзя выбирать между двумя списками файлов только по номерам в тексте.
function sameFiles(a: DraftFile[], b: DraftFile[]) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
    a.every((file, i) => file?.path === b[i]?.path && file?.name === b[i]?.name && file?.image === b[i]?.image)
}

function matchingContents(id: string, contents: DraftContents | undefined, text: string | null) {
  if (!contents) return
  const legacy = legacyContents(id)
  if ((contents.sourceText === undefined || contents.sourceText === (text ?? '')) &&
      sameReply(contents.reply, legacy.reply) && sameFiles(contents.files, legacy.files)) return contents
  return text ? { reply: null, files: [], pasteIds: {}, detached: true } : undefined
}

function sharedPrefs(): SharedPrefs {
  // Ошибка чтения не означает, что весь профиль пуст и его можно перезаписать.
  const raw = localStorage.getItem(PREFS_KEY)
  try { return JSON.parse(raw ?? 'null') ?? {} } catch { return {} }
}

function mergeDrafts(shared: SharedPrefs, fresh = new Set<string>()) {
  const drafts = shared.drafts ??= {}
  for (const [id, edit] of pendingDrafts) {
    const saved = drafts[id] ?? null
    // Новое редактирование явно меняет этот чат. Очистка после отправки
    // и повтор после нехватки места не должны затирать чужую версию.
    const savedContents = matchingContents(id, shared.draftContents?.[id], saved)
    if (fresh.has(id) && edit.text !== null) {
      edit.before = saved
      edit.beforeContents = savedContents
    }
    if (saved !== edit.before || savedContents && JSON.stringify(savedContents) !== JSON.stringify(edit.beforeContents)) {
      pendingDrafts.delete(id)
      continue
    }
    if (edit.text === null) delete drafts[id]
    else drafts[id] = edit.text
    if (edit.contents) (shared.draftContents ??= {})[id] = edit.contents
    else if (shared.draftContents) delete shared.draftContents[id]
  }
}

function commitPrefs(shared: SharedPrefs) {
  localStorage.setItem(PREFS_KEY, JSON.stringify(shared))
  // Старые окна читают цитату и файлы отдельно. Обновляем их только для
  // действительно записанной версии, никогда для чужого черновика.
  for (const [id, { contents }] of pendingDrafts) {
    const legacy = legacyContents(id)
    if (!sameReply(legacy.reply, contents?.reply ?? null)) saveDraft('reply:' + id, contents?.reply ?? null)
    if (!sameFiles(legacy.files, contents?.files ?? [])) saveDraft('chat-attachments:' + id, contents?.files.length ? contents.files : null)
  }
  pendingDrafts.clear()
}

function readPrefs(): Prefs & TabNavigation {
  // A new window inherits the latest worktree. Reloads restore this window's own navigation.
  let shared: SharedPrefs = {}
  let own: Partial<TabNavigation> = {}
  let reload = false
  let readable = false
  try { shared = sharedPrefs(); readable = true } catch { /* storage unavailable */ }
  try {
    const retry = JSON.parse(sessionStorage.getItem(DRAFT_RETRY_KEY) ?? 'null')
    if (retry) {
      for (const [id, edit] of Object.entries<DraftEdit>(retry)) {
        if (!edit || (edit.text !== null && typeof edit.text !== 'string')) continue
        pendingDrafts.set(id, edit)
        if (!readable && edit.before) (shared.drafts ??= {})[id] = edit.before
      }
      mergeDrafts(shared)
      if (readable) {
        if (pendingDrafts.size) commitPrefs(shared)
        sessionStorage.removeItem(DRAFT_RETRY_KEY)
      }
    }
  } catch { /* storage unavailable */ }
  const contents = shared.draftContents ??= {}
  for (const [id, item] of Object.entries(contents)) {
    if (pendingDrafts.has(id)) continue // восстановление при переполненном localStorage
    const matched = matchingContents(id, item, shared.drafts?.[id] ?? null)
    if (matched) contents[id] = matched
    else delete contents[id]
  }
  for (const [id, text] of Object.entries(shared.drafts ?? {})) {
    if (typeof text !== 'string') continue
    restorePasteIds(id, text, contents[id]?.pasteIds)
    if (!contents[id]) contents[id] = { ...legacyContents(id), pasteIds: pasteIds(id, text) }
  }
  try {
    reload = sessionStorage.getItem('harness:tab') === '1'
    sessionStorage.setItem('harness:tab', '1')
    own = JSON.parse(sessionStorage.getItem(TAB_NAV_KEY) ?? 'null') ?? {}
  } catch { /* storage unavailable */ }
  const wt: Record<string, WtTabs> = {}
  for (const e of Object.values(own.wt ?? shared.wt ?? {})) {
    if (e && typeof e.cwd === 'string' && e.cwd && Array.isArray(e.tabs)) {
      mergeTabs(wt, e.cwd, e.tabs.filter(validTab), typeof e.active === 'string' ? e.active : null)
    }
  }
  const view = validView(own.view) ? own.view
    : validView(shared.view) && (shared.view.kind === 'wt' || reload) ? shared.view : defaultPrefs.view
  const category = own.settingsCategory
  const settingsCategory = category && settingsCategories.includes(category)
    ? category : 'Рабочее место'
  const settingsModelAgent = typeof own.settingsModelAgent === 'string' ? own.settingsModelAgent : null
  const project = own.settingsProject
  const settingsProject = typeof project?.id === 'string' && project.id &&
    (settingsCategory === 'Проекты' || settingsCategory === 'MCP' && (project.tool === 'mcp' || project.tool === 'hooks'))
    ? { id: project.id, ...(settingsCategory === 'MCP' && { tool: project.tool }) } : undefined
  const prefs = { ...defaultPrefs, ...shared, view, wt, settingsCategory, settingsModelAgent, settingsProject }
  saveTabNavigation(prefs)
  return prefs
}

const systemScheme = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
const reducedMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null
function applyMotion() {
  const value = state.motion
  document.documentElement.dataset.motion = value === 'off' || value === 'smooth' || value === 'economy'
    ? value : reducedMotion?.matches ? 'economy' : 'smooth'
}
const resolveScheme = (pref: Theme | null): Theme => pref ?? (systemScheme?.matches === false ? 'light' : 'dark')

const prefs = readPrefs()
let state: State = {
  ...prefs,
  closedTabs: {},
  agentsMode: 'all',
  conn: 'connecting', loaded: false, authExpired: false, scheme: resolveScheme(prefs.theme),
  tasks: [], sessions: [], workspaces: [], notifications: [], agents: [], defaultAgent: null, shell: '', shellProfiles: [],
  closedEscalations: loadDraft<Record<string, number>>('closed-escalations') ?? {},
  integrations: { tasks: false, pr: false },
  gitPushes: {},
  gitChecks: {},
  messages: {}, transcripts: {}, subagents: {}, worktrees: {}, git: {}, agentMeta: {}, settings: null, prs: {}, prsMine: {}, prsLoading: {}, prsExact: {}, sdd: {}, recentFolders: [], slowStarts: {}, agentGit: {}, sbOverlay: false, panelOverlay: false, history: {}, historyErrors: {}, recovery: null, demo: false, features: [], version: null, dirty: {}, toasts: [], jobs: [], dialog: null, ...readHistory(),
  desktop: (window as unknown as { harnessDesktop?: DesktopBridge }).harnessDesktop ?? null, // the shell's preload, if this page runs in its window
}

const listeners = new Set<() => void>()
let batching = 0 // inside batch(): state changes, listeners hear once at the end
let changed = false

export const getState = () => state

export function setState(patch: Partial<State> | ((s: State) => Partial<State>)) {
  const next = typeof patch === 'function' ? patch(state) : patch
  const prev = state
  state = { ...state, ...next }
  if (state.mailLink && activeTabOfView(state) !== 's:' + state.mailLink.to) state.mailLink = undefined
  if (state.settings !== prev.settings && showFinishedSubagents(state.settings) !== showFinishedSubagents(prev.settings)) {
    state = { ...state, sessions: state.sessions.map(s => s.workerAutoClosed ? localSession({ ...s, sidebarHidden: true }) : s) }
  }
  if (prev.loaded && (prev.worktrees !== state.worktrees || prev.workspaces !== state.workspaces) && Object.keys(state.wt).length) {
    state = { ...state, ...reconcileTabs(state, state.sessions) }
  }
  if (state.theme !== prev.theme) state = { ...state, scheme: resolveScheme(state.theme) }
  if (state.motion !== prev.motion) applyMotion()
  if (state.scheme !== prev.scheme) document.documentElement.dataset.theme = state.scheme
  savePrefs(prev)
  if (state.view !== prev.view || state.wt !== prev.wt || state.settingsCategory !== prev.settingsCategory ||
      state.settingsModelAgent !== prev.settingsModelAgent || state.settingsProject !== prev.settingsProject) saveTabNavigation(state)
  if (prev.back !== state.back || prev.forward !== state.forward) {
    try { sessionStorage.setItem(HISTORY_KEY, JSON.stringify({ back: state.back, forward: state.forward })) } catch { /* storage unavailable */ }
  }
  if (batching) { changed = true; return }
  listeners.forEach((l) => l())
}

/** Many changes, one render: every subscriber hears once after `fn` (e.g. all server events of one frame). */
export function batch(fn: () => void) {
  batching++
  try { fn() } finally {
    if (--batching === 0 && changed) { changed = false; listeners.forEach((l) => l()) }
  }
}

function savePrefs(prev: State) {
  const keys = Object.keys(defaultPrefs) as (keyof Prefs)[]
  if (keys.every((k) => prev[k] === state[k])) return
  const retrying = pendingDrafts.size > 0
  const fresh = new Set<string>()
  if (prev.drafts !== state.drafts || prev.draftContents !== state.draftContents) {
    const ids = new Set([...Object.keys(prev.drafts), ...Object.keys(state.drafts),
      ...Object.keys(prev.draftContents), ...Object.keys(state.draftContents)])
    for (const id of ids) {
      const changed = prev.drafts[id] !== state.drafts[id]
      if (!changed && prev.draftContents[id] === state.draftContents[id]) continue
      const previous = pendingDrafts.get(id)
      const text = state.drafts[id] ?? null
      const before = previous ? previous.before : prev.drafts[id] ?? null
      const beforeContents = previous ? previous.beforeContents : prev.draftContents[id]
      const contents = changed && !text && prev.draftContents === state.draftContents ? undefined : state.draftContents[id]
      pendingDrafts.set(id, { before, beforeContents, text, contents })
      if (changed) fresh.add(id)
    }
  }
  try {
    const out = sharedPrefs()
    mergeDrafts(out, fresh)
    const moved = prev.view !== state.view || prev.wt !== state.wt
    for (const k of keys) {
      if (k === 'drafts' || k === 'draftContents') continue
      if (!(k in out) || prev[k] !== state[k] || (moved && (k === 'view' || k === 'wt'))) Object.assign(out, { [k]: state[k] })
    }
    commitPrefs(out)
  } catch { /* ниже сохраняем изменения в этом окне */ }
  if (retrying || pendingDrafts.size) {
    try {
      if (pendingDrafts.size) sessionStorage.setItem(DRAFT_RETRY_KEY, JSON.stringify(Object.fromEntries(pendingDrafts)))
      else sessionStorage.removeItem(DRAFT_RETRY_KEY)
    } catch { /* последнее доступное место — память окна */ }
    if (!retrying && pendingDrafts.size) window.setTimeout?.(() =>
      toast('Не удалось сохранить черновик в общем хранилище. Скопируйте текст перед закрытием окна.', 'error'), 0)
  }
}

export const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
const paused = () => () => {}

/** Selector must return a stored reference (or a primitive), never a fresh object. */
export function useStore<T>(selector: (s: State) => T, listen = true): T {
  // Hidden views can skip notifications. Rendering again always reads the latest snapshot.
  return useSyncExternalStore(listen ? subscribe : paused, () => selector(state))
}

/**
 * A slice that changes all the time, read at most every `ms`: the sidebar rebuilt its whole tree on every event of every
 * agent (~10 times a second with a few streaming). After a quiet spell the first change shows at once.
 */
export function useThrottledStore<T>(selector: (s: State) => T, ms: number): T {
  const [value, setValue] = useState(() => selector(state))
  useEffect(() => {
    let timer: number | null = null
    let last = 0
    const run = () => { timer = null; last = Date.now(); setValue(() => selector(state)) }
    run() // what changed between the first render and this effect
    const off = subscribe(() => { if (timer === null) timer = window.setTimeout(run, Math.max(0, ms - (Date.now() - last))) })
    return () => { off(); if (timer !== null) window.clearTimeout(timer) }
  }, [ms]) // eslint-disable-line react-hooks/exhaustive-deps
  return value
}

document.documentElement.dataset.theme = state.scheme
applyMotion()
reducedMotion?.addEventListener?.('change', applyMotion)
systemScheme?.addEventListener?.('change', () => {
  if (state.theme === null) setState({ scheme: resolveScheme(null) })
})

// ---------- server features (client/server version skew) ----------

export type Feature = 'copy-file' | 'memory-reclaim' | 'workflow-tools' | 'workspace-create' | 'sdd' | 'subagents' | 'virtual-sessions' | 'worker-run' | 'pr-status' | 'branches' | 'fs-search'
  | 'queue-send-one' | 'agent-access-rules' | 'composer-catalog'
  | 'launch-autonomy' | 'workspace-first-chat'
  | 'agent-info' | 'models-refresh' | 'tracker-links' | 'worktree-meta' | 'open' | 'board-columns' | 'review-loop' | 'skills-install' | 'demo'
  | 'assistant-reply' | 'reply-excerpt' | 'fs-raw' | 'rework' | 'tracker-import' | 'folders' | 'include-dirs' | 'acp' | 'pr-decline' | 'questions' | 'permissions' | 'activity' | 'recovery' | 'cli-history' | 'prs-mine' | 'git-generate' | 'git-via-agent' | 'git-stage' | 'git-compare' | 'handoff' | 'release-resolve' | 'handoff-dry-run' | 'cli-adopt' | 'integrations-check' | 'pick-folder' | 'checks' | 'revive' | 'bind-task' | 'open-file' | 'pr-actions' | 'pr-detail' | 'pr-exact-status' | 'pin' | 'mcp-connections' | 'agent-reconnect' | 'cli-live' | 'review-retry' | 'prs-filters'

/** Whether this server implements an optional API group (no flag list = an older server = none). */
export const hasFeature = (f: Feature) => state.features.includes(f)
export const useFeature = (f: Feature) => useStore((s) => s.features.includes(f))

// ---------- collections ----------

export function upsert<T extends { id: string }>(list: T[], item: T): T[] {
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].id === item.id) {
      const copy = list.slice()
      copy[i] = item
      return copy
    }
  }
  return [...list, item]
}

export const without = <T extends { id: string }>(list: T[], id: string) => list.filter((x) => x.id !== id)

/**
 * A session from an HTTP answer: kept only if not older than what WS already delivered (a slow response to «send»
 * or «start» must not put a finished turn back to «running»).
 */
export function upsertSession(list: Session[], s: Session, snapshot?: Session): Session[] {
  const cur = list.find((x) => x.id === s.id)
  // Visibility, queue and preference events can all share the same activity timestamp.
  if (snapshot && cur !== snapshot) return list
  return cur && cur.lastActivityAt > s.lastActivityAt ? list : upsert(list, localSession(s))
}

export async function updateExistingSession(id: string, request: () => Promise<Session | undefined>) {
  const snapshot = getState().sessions.find(s => s.id === id)
  if (!snapshot) return
  const saved = await request()
  if (saved) setState(st => ({ sessions: upsertSession(st.sessions, saved, snapshot) }))
}

// ---------- navigation: screens, worktrees, tabs ----------

const detailKey = (d?: Detail) => (!d ? '' : d.kind === 'task' ? `/t:${d.id}` : `/p:${d.pr.url || `${d.pr.repo}#${d.pr.index}`}`)
const locKey = (l: Loc) => 'screen' in l ? `@${l.screen}${detailKey(l.detail)}` : JSON.stringify([wtKey(l.cwd), l.tab])

export const activeTabOfView = (s: Pick<State, 'view' | 'wt'>) =>
  s.view.kind === 'wt' && !s.view.overview ? s.wt[wtKey(s.view.cwd)]?.active ?? null : null

const currentLoc = (s: Pick<State, 'view' | 'wt'>): Loc =>
  s.view.kind === 'screen' ? { screen: s.view.screen, detail: s.view.detail } : { cwd: s.view.cwd, tab: activeTabOfView(s) }

/** A history location with no tab shows the worktree overview and preserves its remembered tab. */
function applyLoc(wt: Record<string, WtTabs>, loc: Loc): Pick<State, 'view' | 'wt'> {
  if ('screen' in loc) return { view: { kind: 'screen', screen: loc.screen, detail: loc.detail }, wt }
  const k = wtKey(loc.cwd)
  const entry = wt[k] ?? { cwd: loc.cwd, tabs: [], active: null }
  const active = loc.tab ?? entry.active
  const view: View = loc.tab ? { kind: 'wt', cwd: entry.cwd } : { kind: 'wt', cwd: entry.cwd, overview: true }
  return { view, wt: wt[k] && entry.active === active ? wt : { ...wt, [k]: { ...entry, active } } }
}

/** Go somewhere and remember where we came from (unless it is the same place). */
function go(s: State, loc: Loc, wt = s.wt): Partial<State> {
  const from = currentLoc(s)
  const next = applyLoc(wt, loc)
  if (locKey(from) === locKey(currentLoc(next))) return next
  return { ...next, back: [...s.back.slice(-49), from], forward: [] }
}

export const openScreen = (screen: Screen) => setState((s) => go(s, { screen }))
export const openAgentModels = (agent: string) => setState((s) => ({
  ...go(s, { screen: 'settings' }), settingsCategory: 'Субагенты', settingsModelAgent: agent,
}))

export function leaveSettings() {
  if (canNavigate(getState(), 'back')) navigate('back')
  else openScreen('home')
}
export const openWorktree = (cwd: string) => setState((s) => {
  const root = containingWorktree(cwd, worktreePaths(s, s.sessions)) ?? cwd
  return go(s, { cwd: root, tab: s.wt[wtKey(root)]?.active ?? null })
})
export const openWorktreeOverview = (cwd: string) => setState((s) => go(s, { cwd, tab: null }))

function worktreePaths(s: Pick<State, 'workspaces' | 'worktrees'>, sessions: Session[]) {
  return [
    ...Object.values(s.worktrees).flatMap((list) => list.filter((w) => !w.orphan).map((w) => w.path)),
    ...sessions.flatMap((session) => session.worktreePath ? [session.worktreePath] : []),
    ...s.workspaces.filter((w) => w.isGit && w.kind !== 'folder' && w.kind !== 'root').map((w) => w.path),
  ]
}

export const sessionWorktree = (session: Session, paths: string[]) => session.worktreePath || containingWorktree(session.cwd, paths) || session.cwd

function findContinuitySession(id: string, lookup: (id: string) => Session | undefined): Session | undefined {
  let session = lookup(id)
  const seen = new Set([id])
  while (session?.continuityRootId && !seen.has(session.continuityRootId)) {
    const next = lookup(session.continuityRootId)
    if (!next) break
    session = next
    seen.add(session.id)
  }
  return session
}

export function sessionContinuityId(sessions: Session[], id: string): string {
  return findContinuitySession(id, (key) => sessions.find((session) => session.id === key))?.id ?? id
}

function placeTab(tab: Tab, sessions: Map<string, Session>, paths: string[]): { cwd: string; tab: Tab } | null {
  if (tab.kind === 'session') {
    const s = findContinuitySession(tab.id, (id) => sessions.get(id))
    return s && !s.archived ? { tab: s.id === tab.id ? tab : { ...tab, id: s.id }, cwd: sessionWorktree(s, paths) } : null
  }
  if (tab.kind === 'recorded-diff') return { tab, cwd: tab.cwd }
  const cwd = containingWorktree(tab.cwd, paths) ?? tab.cwd
  if (tab.kind === 'history') return { tab, cwd }
  if (tab.kind === 'diff' && tab.path === null) return { tab: wtKey(cwd) === wtKey(tab.cwd) ? tab : { ...tab, cwd }, cwd }
  const path = tab.path ?? ''
  if (wtKey(cwd) === wtKey(tab.cwd) || /^([a-z]:|[/\\])/i.test(path) || path.split(/[/\\]/).includes('..')) return { tab, cwd: tab.cwd }
  const relative = tab.cwd.slice(cwd.replace(/[/\\]+$/, '').length + 1).replaceAll('\\', '/')
  return { cwd, tab: { ...tab, cwd, path: relative + '/' + path } }
}

export function reconcileTabs(s: State, sessions: Session[]): Pick<State, 'view' | 'wt' | 'back' | 'forward'> {
  const byId = new Map(sessions.map((session) => [session.id, session]))
  const paths = worktreePaths(s, sessions)
  const wt: Record<string, WtTabs> = {}
  const moved = new Map<string, Loc>()
  const here = currentLoc(s)
  for (const entry of Object.values(s.wt)) {
    const staying: Tab[] = []
    for (const tab of entry.tabs) {
      const key = tabKey(tab)
      const place = s.dirty[dirtyKey(entry.cwd, key)] ? { cwd: entry.cwd, tab } : placeTab(tab, byId, paths)
      if (!place) continue
      if (wtKey(entry.cwd) === wtKey(place.cwd) && key === tabKey(place.tab)) {
        staying.push(tab)
      } else {
        const loc = { cwd: place.cwd, tab: tabKey(place.tab) }
        moved.set(locKey({ cwd: entry.cwd, tab: key }), loc)
        mergeTabs(wt, loc.cwd, [place.tab], locKey(here) === locKey({ cwd: entry.cwd, tab: key }) ? loc.tab : null)
      }
    }
    const selected = staying.some((t) => tabKey(t) === entry.active) ? entry.active : null
    if (staying.length || !entry.tabs.length) mergeTabs(wt, entry.cwd, staying, selected)
  }
  const current = moved.get(locKey(here))
  if (current && 'cwd' in current && current.tab) wt[wtKey(current.cwd)].active = current.tab

  // Keep the overview reachable after the last tab disappears and reuse unchanged buckets.
  if ('cwd' in here && !current && !wt[wtKey(here.cwd)]) mergeTabs(wt, here.cwd, [], null)
  for (const [key, entry] of Object.entries(wt)) {
    const old = s.wt[key]
    if (old && old.active === entry.active && old.tabs.length === entry.tabs.length && old.tabs.every((tab, i) => tab === entry.tabs[i])) wt[key] = old
  }
  const remap = (stack: Loc[]) => {
    const next = stack.map((l) => moved.get(locKey(l)) ?? l).filter((l) => hasTab({ wt }, l))
    return next.length === stack.length && next.every((l, i) => l === stack[i]) ? stack : next
  }
  const view: View = current && 'cwd' in current ? { kind: 'wt', cwd: wt[wtKey(current.cwd)].cwd } : s.view
  return {
    view,
    wt: Object.keys(wt).length === Object.keys(s.wt).length && Object.keys(wt).every((key) => wt[key] === s.wt[key]) ? s.wt : wt,
    back: remap(s.back),
    forward: remap(s.forward),
  }
}

/** Open a tab in its worktree (created next to the active one) and switch there. */
export function openTab(tab: Tab, activate = true) {
  setState((s) => {
    const sessions = new Map(s.sessions.map((session) => [session.id, session]))
    const paths = worktreePaths(s, s.sessions)
    const place = placeTab(tab, sessions, paths)
    if (!place) return {}
    const { cwd, tab: placed } = place
    if (placed.kind === 'file') {
      // A late worktree discovery must not replace a still-unsaved editor with a second copy.
      for (const entry of Object.values(s.wt)) {
        const unsaved = entry.tabs.find((t) => {
          if (t.kind !== 'file' || !s.dirty[dirtyKey(entry.cwd, tabKey(t))]) return false
          const same = placeTab(t, sessions, paths)
          return same && wtKey(same.cwd) === wtKey(cwd) && tabKey(same.tab) === tabKey(placed)
        })
        if (unsaved) return go(s, { cwd: entry.cwd, tab: tabKey(unsaved) })
      }
    }
    const k = wtKey(cwd)
    const entry = s.wt[k] ?? { cwd, tabs: [], active: null }
    const key = tabKey(placed)
    let tabs = entry.tabs
    if (!tabs.some((t) => tabKey(t) === key)) {
      const at = tabs.findIndex((t) => tabKey(t) === entry.active)
      tabs = at < 0 ? [...tabs, placed] : [...tabs.slice(0, at + 1), placed, ...tabs.slice(at + 1)]
    }
    const wt = { ...s.wt, [k]: { ...entry, tabs } }
    return activate ? { ...go(s, { cwd: entry.cwd, tab: key }, wt), panelOverlay: false } : { wt }
  })
}

export const openSession = (id: string, activate = true) => openTab({ kind: 'session', id }, activate)
export const activateTab = (cwd: string, key: string) => setState((s) => hasTab(s, { cwd, tab: key }) ? go(s, { cwd, tab: key }) : {})

export function moveTab(cwd: string, source: string, target: string) {
  setState((s) => {
    const key = wtKey(cwd)
    const entry = s.wt[key]
    if (!entry || source === target) return {}
    const from = entry.tabs.findIndex((tab) => tabKey(tab) === source)
    const to = entry.tabs.findIndex((tab) => tabKey(tab) === target)
    if (from < 0 || to < 0) return {}
    const tabs = [...entry.tabs]
    const [moving] = tabs.splice(from, 1)
    tabs.splice(to, 0, moving)
    return { wt: { ...s.wt, [key]: { ...entry, tabs } } }
  })
}

export function reopenClosedTab(cwd: string) {
  const key = wtKey(cwd)
  const tab = state.closedTabs[key]
  if (!tab) return
  const closedTabs = { ...state.closedTabs }
  delete closedTabs[key]
  setState({ closedTabs })
  openTab(tab)
}

function hasTab(s: Pick<State, 'wt'>, l: Loc): boolean {
  if ('screen' in l) return true
  const entry = s.wt[wtKey(l.cwd)]
  return !!entry && (l.tab === null || entry.tabs.some((t) => tabKey(t) === l.tab))
}

export const canNavigate = (s: State, dir: 'back' | 'forward') => {
  const here = locKey(currentLoc(s))
  return s[dir].some((l) => hasTab(s, l) && locKey(l) !== here)
}

/** Step through history across screens and worktree tabs, skipping tabs closed since. */
export function navigate(dir: 'back' | 'forward') {
  setState((s) => {
    const back = s.back.filter((l) => hasTab(s, l))
    const forward = s.forward.filter((l) => hasTab(s, l))
    const [from, to] = dir === 'back' ? [back, forward] : [forward, back]
    const here = locKey(currentLoc(s))
    let loc = from.pop()
    while (loc && locKey(loc) === here) loc = from.pop()
    if (!loc) return { back, forward }
    to.push(currentLoc(s))
    return { ...applyLoc(s.wt, loc), back, forward }
  })
}

/** Unsaved-file flags are per worktree tab. */
export const dirtyKey = (cwd: string, key: string) => `${wtKey(cwd)}|${key}`

/** Close a tab of a worktree; if it was active, the tab used before it there (else its left neighbour) takes over. */
export function closeTab(cwd: string, key: string, force = false) {
  const s = state
  const k = wtKey(cwd)
  const entry = s.wt[k]
  const i = entry ? entry.tabs.findIndex((t) => tabKey(t) === key) : -1
  if (!entry || i < 0) return
  const dk = dirtyKey(cwd, key)
  if (s.dirty[dk] && !force) {
    openDialog({ kind: 'confirm', title: 'Закрыть без сохранения?', text: 'В файле есть несохранённые изменения — они пропадут.', ok: 'Закрыть без сохранения', danger: true, onConfirm: () => closeTab(cwd, key, true) })
    return
  }
  const tabs = entry.tabs.filter((_, j) => j !== i)
  const dirty = { ...s.dirty }
  delete dirty[dk]
  let active = entry.active
  if (active === key) {
    const open = new Set(tabs.map(tabKey))
    const prev = [...s.back].reverse().find((l): l is { cwd: string; tab: string } => 'cwd' in l && wtKey(l.cwd) === k && !!l.tab && open.has(l.tab))
    active = prev?.tab ?? (tabs.length ? tabKey(tabs[Math.max(0, i - 1)]) : null)
  }
  const closing = entry.tabs[i]
  const canReopen = closing.kind !== 'session' || s.sessions.some((session) => session.id === closing.id && session.kind === 'chat' && !session.archived)
  const wt = { ...s.wt, [k]: { ...entry, tabs, active } }
  // A clipboard preview has no workspace overview of its own.
  if (!active && isClipboardDirectory(cwd) && s.view.kind === 'wt' && wtKey(s.view.cwd) === k) {
    const back = s.back.filter(loc => hasTab({ wt }, loc) && (!('cwd' in loc) || wtKey(loc.cwd) !== k))
    setState({ ...applyLoc(wt, back.pop() ?? { screen: 'home' }), back, dirty })
    return
  }
  setState({ wt, dirty,
    closedTabs: canReopen ? { ...s.closedTabs, [k]: closing } : s.closedTabs })
}

/** A deleted session disappears from whichever worktree holds its tab. */
export function closeSessionTab(id: string) {
  const key = tabKey({ kind: 'session', id })
  for (const e of Object.values(state.wt)) if (e.tabs.some((t) => tabKey(t) === key)) closeTab(e.cwd, key)
}

// Apply local exceptions once on receipt, not on every sidebar render.
function localSession(s: Session) {
  return s.workerAutoClosed && s.sidebarHidden && (showFinishedSubagents(state.settings) || protectWorker(s, state))
    ? { ...s, sidebarHidden: false } : s
}

// Only the edge closes a tab. Opening a hidden worker from its team or history is deliberate.
export function receiveSession(previous: Session | undefined, current: Session) {
  const session = localSession(current)
  if (previous && !previous.workerAutoClosed && session.workerAutoClosed && session.sidebarHidden &&
      canKeepWorker(session)) closeSessionTab(session.id)
  return session
}

/** Folder the workspace panel and «new chat here» are bound to: the worktree on screen. */
export const useActiveCwd = () => useStore((s) => (s.view.kind === 'wt' ? s.view.cwd : null))

/** A task's page over «Задачи»; a PR's page over «Пулл-реквесты». */
export const openTask = (id: string) => setState((s) => go(s, { screen: 'board', detail: { kind: 'task', id } }))
export const openPr = (pr: PrItem) => setState((s) => go(s, { screen: 'prs', detail: { kind: 'pr', pr } }))

/** Back from a detail page to its list: a step back when the list is where we came from (filters, scroll kept). */
export function closeDetail() {
  const v = state.view
  if (v.kind !== 'screen' || !v.detail) return
  const prev = state.back[state.back.length - 1]
  if (prev && 'screen' in prev && prev.screen === v.screen && !prev.detail) navigate('back')
  else openScreen(v.screen)
}

export function setDirty(key: string, value: boolean) {
  if (!!state.dirty[key] === value) return
  setState((s) => ({ dirty: { ...s.dirty, [key]: value } }))
}

export function panelChatId(s: State) {
  const active = activeTabOfView(s)
  return active?.startsWith('s:') ? s.sessions.find((session) => session.id === active.slice(2) && session.kind === 'chat')?.id ?? null : null
}

export const panelContext = (cwd: string, chatId: string | null) => JSON.stringify([wtKey(cwd), chatId])

// The root chat has no repository diff of its own. Show its team automatically
// when work begins, unless the user already chose a layout for the shared folder.
function sharedFolder(s: State) {
  const view = s.view
  return view.kind === 'wt' && s.workspaces.some(w => w.kind === 'root' && wtKey(w.path) === wtKey(view.cwd))
}

export function desktopPanel(s: State) {
  return sharedFolder(s) ? s.sharedPanel ?? panelOverviewDefault(s) : s.panel
}

function panelState(s: State, open: boolean) {
  return sharedFolder(s) ? { sharedPanel: open } : { panel: open }
}

export function togglePanel(compact: boolean, open?: boolean) {
  setState(s => compact ? { panelOverlay: open ?? !s.panelOverlay, sbOverlay: false }
    : { ...panelState(s, open ?? !desktopPanel(s)), panelOverlay: false })
}

export function panelPreference(s: State) {
  return s.view.kind === 'wt' ? s.panelTabs?.[panelContext(s.view.cwd, panelChatId(s))] : undefined
}

export function panelOverviewDefault(s: State, chatId = panelChatId(s)) {
  return !!chatId && s.sessions.some((session) =>
    session.parentId === chatId || (session.id === chatId && !!(session.nativeWorkflow || session.orchestrationPlan)))
}

function choosePanelTab(s: State, tab: PanelTab): Partial<State> {
  if (s.view.kind !== 'wt' || panelPreference(s) === tab) return {}
  const key = panelContext(s.view.cwd, panelChatId(s))
  return { panelTabs: { ...s.panelTabs, [key]: tab } }
}

export function selectPanelTab(tab: PanelTab) {
  setState((s) => choosePanelTab(s, tab))
}

export function showPanel(tab: PanelTab) {
  setState((s) => ({ ...choosePanelTab(s, tab), ...panelState(s, true), panelOverlay: true }))
}

export function getDraftContents(sessionId: string) {
  if (state.draftContents[sessionId]) return state.draftContents[sessionId]
  if (!legacyDrafts.has(sessionId)) {
    // Вкладка могла открыться позже окна. Отдельные старые ключи нельзя
    // забирать у появившегося за это время черновика другого окна.
    let contents: DraftContents = { files: [], reply: null, pasteIds: {} }
    try {
      const disk = sharedPrefs()
      if (!disk.drafts?.[sessionId] && !disk.draftContents?.[sessionId]) contents = legacyContents(sessionId)
    } catch { /* Нет связи с сохранённым текстом. */ }
    legacyDrafts.set(sessionId, contents)
  }
  return legacyDrafts.get(sessionId)!
}

export function setDraftReply(sessionId: string, reply: MessageReply | null) {
  setDraft(sessionId, state.drafts[sessionId] ?? '', getDraftContents(sessionId).files, reply)
}

export function setDraft(sessionId: string, text: string, files?: DraftFile[], reply?: MessageReply | null) {
  setState((s) => {
    const drafts = { ...s.drafts }
    const draftContents = { ...s.draftContents }
    const current = getDraftContents(sessionId)
    const next: DraftContents = { reply: reply === undefined ? current.reply : reply, files: files ?? current.files, pasteIds: pasteIds(sessionId, text) }
    if (next.reply || next.files.length || Object.keys(next.pasteIds).length) next.sourceText = text
    if (text) drafts[sessionId] = text
    else delete drafts[sessionId]
    if (text || next.files.length || next.reply) draftContents[sessionId] = next
    else {
      delete draftContents[sessionId]
      if (!s.draftContents[sessionId] && (current.reply || current.files.length)) {
        pendingDrafts.set(sessionId, { before: null, beforeContents: current, text: null })
      }
      legacyDrafts.set(sessionId, next)
    }
    return { drafts, draftContents }
  })
}

export const openDialog = (dialog: DialogRequest) => setState({ dialog })
export const closeDialog = () => setState({ dialog: null })

// ---------- toasts ----------

let toastSeq = 0
export function toast(text: string, tone: Toast['tone'] = 'info', href?: string) {
  if (state.toasts.some(t => !t.leaving && t.text === text && t.tone === tone && t.href === href)) return
  const id = ++toastSeq
  setState((s) => ({ toasts: [...s.toasts.slice(-3), { id, text, tone, href }] }))
  window.setTimeout(() => dismissToast(id), tone === 'error' ? 9000 : 5000)
}

/** Mark as leaving first so the exit transition can run, then drop it. */
export function dismissToast(id: number) {
  if (!state.toasts.some((t) => t.id === id && !t.leaving)) return
  setState((s) => ({ toasts: s.toasts.map((t) => (t.id === id ? { ...t, leaving: true } : t)) }))
  window.setTimeout(() => setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), 160)
}
