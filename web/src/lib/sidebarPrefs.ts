/** «Параметры рабочих пространств» (the sidebar's sliders popover): defaults, filters, grouping, ordering — pure. */

export function matchesProject(project: { name: string; path: string }, query: string, alias?: string): boolean {
  const match = query.trim().toLowerCase().replaceAll('\\', '/')
  return !!match && [project.name, project.path, alias ?? ''].some((value) => value.toLowerCase().replaceAll('\\', '/').includes(match))
}

export function withProjectName(names: SbPrefs['projectNames'], id: string, value: string) {
  const next = { ...names, [id]: value.trim() }
  if (!next[id]) delete next[id]
  return next
}

export interface ProjectIconPrefs {
  symbol: 'auto' | 'letters' | 'code' | 'data' | 'web' | 'book' | 'chart'
  color: 'auto' | 'blue' | 'teal' | 'green' | 'amber' | 'rose' | 'purple'
}

export const projectInitial = (name: string) => name.normalize().toUpperCase().match(/[\p{L}\p{N}]/u)?.[0] ?? ''

export function pinnedChats<T extends { kind: string; pinnedAt?: number | null; archived?: boolean }>(sessions: T[]): T[] {
  return sessions.filter((s) => s.kind === 'chat' && !!s.pinnedAt && !s.archived)
    .sort((a, b) => a.pinnedAt! - b.pinnedAt!)
}

export type GroupBy = 'none' | 'status' | 'pr' | 'project'
export type SortBy = 'activity' | 'name' | 'new' | 'changes'
export type ProjectOrder = 'manual' | 'alpha' | 'activity'

export interface SbPrefs {
  teamView: boolean
  projectNames: Record<string, string>
  projectIcons?: Record<string, ProjectIconPrefs>
  hiddenProjects: string[] // «Показать → Проекты»: unchecked ones
  folders: boolean // «Общая папка» and plain folders
  group: GroupBy
  sort: SortBy // worktrees inside a project / group
  order: ProjectOrder
  projectOrder: string[] // the dragged order (manual), project ids
  cards: 'compact' | 'detailed'
  showAction: boolean
  showModel: boolean
  showTime: boolean
  hideSleeping: boolean
  runningOnly: boolean
  hideMain: boolean
  hideAgentMade: boolean
  hideDetached: boolean
  hideEmpty: boolean // without sessions and changes
  showCli: boolean // «Из CLI»: chats adopted from the CLI history and worktrees made outside the harness
  chatsMaxAgeDays: number // 0: all chats; else idle chats untouched for longer are hidden
}

export const DEFAULT_PREFS: SbPrefs = {
  teamView: false, projectNames: {}, hiddenProjects: [], folders: true, group: 'project', sort: 'activity', order: 'manual', projectOrder: [],
  cards: 'compact', showAction: true, showModel: true, showTime: true,
  hideSleeping: false, hideMain: false, hideAgentMade: false, hideDetached: false, hideEmpty: false,
  showCli: true, chatsMaxAgeDays: 1, runningOnly: false,
}

/** Saved prefs of any version: the old «Скрыть созданные вне harness (CLI)» is now the off position of «Из CLI». */
export function loadPrefs(saved: (Partial<SbPrefs> & { hideExternal?: boolean }) | null | undefined): SbPrefs {
  const { hideExternal, ...rest } = saved ?? {}
  return { ...DEFAULT_PREFS, ...rest, ...(hideExternal ? { showCli: false } : {}) }
}

/** Something is hidden by the choice: the dot on the sliders button. */
export const hidesSomething = (p: SbPrefs) =>
  p.runningOnly || p.hiddenProjects.length > 0 || !p.folders || !p.showCli || p.chatsMaxAgeDays > 0 && p.chatsMaxAgeDays !== DEFAULT_PREFS.chatsMaxAgeDays || p.hideSleeping || p.hideMain || p.hideAgentMade || p.hideDetached || p.hideEmpty

export function hiddenProjectIds(projects: { id: string; isGit?: boolean; kind?: string | null }[], p: SbPrefs) {
  const hidden = new Set(p.hiddenProjects)
  if (!p.folders) for (const w of projects) if (!w.isGit || w.kind === 'folder') hidden.add(w.id)
  return hidden
}

interface HistoryChat {
  status: string; lastActivityAt: number; origin?: string | null; phase?: string | null
  waitingFor?: string | null; openQuestionCount?: number; deferredQuestionCount?: number; pendingPlanQuestions?: string[]
  queued?: number; bgShells?: string[]; executionQueued?: boolean; startWait?: number; turnClosing?: boolean
}

const needsReply = (s: HistoryChat) => !!(s.waitingFor || s.openQuestionCount || s.deferredQuestionCount || s.pendingPlanQuestions?.length || s.phase === 'auth')

export function activeChat(s: HistoryChat) {
  return s.status === 'running' || needsReply(s) || !!(s.queued || s.bgShells?.length || s.executionQueued || s.startWait || s.turnClosing)
}

export function chatHidden(p: SbPrefs, s: HistoryChat, now: number, selected: boolean, searching: boolean, busy: boolean) {
  if (selected || needsReply(s)) return false
  return (p.runningOnly && !busy) || (!p.showCli && s.origin === 'cli') || (!searching && !busy && staleChat(p, s, now))
}

/** Keys already normalized by wtKey. Look up parents instead of scanning every project for each chat. */
export function containingKey(path: string, paths: ReadonlyMap<string, string>): string | null {
  while (path) {
    if (paths.has(path)) return path
    const slash = path.lastIndexOf('/')
    if (slash < 0) break
    if (slash === 0) return paths.has('/') ? '/' : null
    path = path.slice(0, slash)
  }
  return null
}

export function byProject<T>(rows: T[], owner: (row: T) => string | null) {
  const result = new Map<string, T[]>()
  for (const row of rows) {
    const id = owner(row)
    if (!id) continue
    const list = result.get(id)
    if (list) list.push(row)
    else result.set(id, [row])
  }
  return result
}

/** Every setting at its default (the manual order is the user's arrangement, not a setting). */
export const isDefault = (p: SbPrefs) =>
  (Object.keys(DEFAULT_PREFS) as (keyof SbPrefs)[]).every((k) => k === 'projectOrder' || k === 'projectNames' || JSON.stringify(p[k]) === JSON.stringify(DEFAULT_PREFS[k]))

/** Folder history uses the time shown on the row. A restart marker is not a running turn. */
export function staleChat(p: SbPrefs, s: HistoryChat, now: number): boolean {
  return p.chatsMaxAgeDays > 0 && now - s.lastActivityAt > Math.round(p.chatsMaxAgeDays * 86400000) && !activeChat(s)
}

export interface WtFacts { main: boolean; detached: boolean; sleeping: boolean; createdBy?: string | null; empty: boolean; chats?: boolean }

/** A worktree the filters hide; the caller keeps the ones needing attention and the one on screen. */
export function filteredOut(p: SbPrefs, w: WtFacts): boolean {
  return !!worktreeFilterReason(p, w)
}

export function worktreeFilterReason(p: SbPrefs, w: WtFacts) {
  if (p.hideSleeping && w.sleeping) return 'скрыты деревья в режиме сна'
  if (p.hideMain && w.main) return 'фильтр основных копий'
  if (p.hideAgentMade && w.createdBy === 'agent') return 'фильтр деревьев агентов'
  if (!p.showCli && !w.main && !w.chats && (!w.createdBy || w.createdBy === 'external')) return 'скрыты внешние рабочие деревья'
  if (p.hideDetached && w.detached) return 'фильтр деревьев без ветки'
  if (p.hideEmpty && w.empty) return 'фильтр пустых деревьев'
  return ''
}

export type StatusGroup = 'attention' | 'busy' | 'idle' | 'done' | 'error'
export const STATUS_GROUPS: [StatusGroup, string][] = [
  ['attention', 'Ждут вас'], ['busy', 'Работают'], ['idle', 'Свободны'], ['done', 'Готово'], ['error', 'Ошибки'],
]
const WAITING = new Set(['waiting_answer', 'waiting_permission', 'stalled', 'auth'])

/** A worktree's group by the visual states of its chats; `failed` = its own last operation failed. */
export function statusGroup(states: string[], failed: boolean, taskDone: boolean): StatusGroup {
  if (states.some((v) => WAITING.has(v))) return 'attention'
  if (failed || states.includes('error')) return 'error'
  if (states.some((v) => v === 'running' || v === 'starting' || v === 'queued')) return 'busy'
  if (taskDone) return 'done'
  return 'idle'
}

export type PrGroup = 'none' | 'open' | 'review' | 'merged'
export const PR_GROUPS: [PrGroup, string][] = [['none', 'Без PR'], ['open', 'Открыт'], ['review', 'На ревью'], ['merged', 'Слит']]

export function prGroup(pr: { state: string; reviewers?: unknown[] } | null | undefined, taskStatus?: string | null): PrGroup {
  if (!pr || pr.state === 'declined') return 'none'
  if (pr.state === 'merged') return 'merged'
  return (pr.reviewers?.length ?? 0) > 0 || taskStatus === 'review' ? 'review' : 'open'
}

/** Keep chats in place while agents stream; only explicit name sorting overrides creation order. */
export function compareChats(sort: SortBy): (a: ChatFacts, b: ChatFacts) => number {
  if (sort === 'name') return (a, b) => a.title.localeCompare(b.title, 'ru', { numeric: true }) || b.createdAt - a.createdAt
  return (a, b) => b.createdAt - a.createdAt
}
export interface ChatFacts { title: string; createdAt: number; lastActivityAt: number }

export interface RowFacts { rank: number; last: number; name: string; created: number; changes: number }
const byName = (a: RowFacts, b: RowFacts) => a.name.localeCompare(b.name, 'ru', { numeric: true })

/** Worktree order: «Активность агентов» = needs you, working, then the latest; the others say what they sort by. */
export function compareRows(sort: SortBy): (a: RowFacts, b: RowFacts) => number {
  switch (sort) {
    case 'name': return byName
    case 'new': return (a, b) => b.created - a.created || byName(a, b)
    case 'changes': return (a, b) => b.changes - a.changes || a.rank - b.rank || b.last - a.last || byName(a, b)
    default: return (a, b) => a.rank - b.rank || b.last - a.last || byName(a, b)
  }
}

const projectCollator = new Intl.Collator('ru', { numeric: true })

/** Projects in the chosen order; manual = the dragged order, projects it does not know yet after, as the server lists them. */
export function orderProjects<T extends { id: string; name: string }>(list: T[], p: SbPrefs, lastOf: (x: T) => number, labels?: ReadonlyMap<string, string>): T[] {
  if (p.order === 'alpha') {
    const name = (w: T) => labels?.get(w.id) || p.projectNames[w.id] || w.name
    return [...list].sort((a, b) => projectCollator.compare(name(a), name(b)))
  }
  if (p.order === 'activity') {
    const last = new Map(list.map(w => [w.id, lastOf(w)]))
    return [...list].sort((a, b) => last.get(b.id)! - last.get(a.id)!)
  }
  return keepOrder(list, (x) => x.id, p.projectOrder)
}

/** `list` in the order of the keys `held` (items it does not know after, in their own order). */
export function keepOrder<T>(list: T[], key: (x: T) => string, held: string[]): T[] {
  if (!held.length) return [...list]
  const positions = new Map(held.map((k, i) => [k, i]))
  const at = (x: T) => positions.get(key(x)) ?? held.length
  return [...list].sort((a, b) => at(a) - at(b))
}

export type TurnStarts = Map<string, { at: number; running: boolean }>
/**
 * When each chat last started a turn (the person wrote, an agent woke it): what the activity orders go by. The server
 * bumps lastActivityAt on every streamed event; ordering by it made rows jump while agents worked. Idempotent.
 */
export function turnStarts(prev: TurnStarts, sessions: { id: string; status: string; lastActivityAt: number }[]): TurnStarts {
  const next: TurnStarts = new Map()
  for (const s of sessions) {
    const p = prev.get(s.id)
    const running = s.status === 'running'
    next.set(s.id, { running, at: !p || (running && !p.running) ? s.lastActivityAt : p.at })
  }
  return next
}

/** `id` moved onto `target`'s place: after it when moving down, before it when moving up. */
export function moveTo(ids: string[], id: string, target: string): string[] {
  const from = ids.indexOf(id)
  const to = ids.indexOf(target)
  if (from < 0 || to < 0 || from === to) return ids
  const out = ids.filter((x) => x !== id)
  out.splice(to, 0, id)
  return out
}
