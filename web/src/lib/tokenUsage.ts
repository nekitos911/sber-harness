import type { Session, Workspace, Worktree } from '../types.ts'
import { loadDraft, saveDraft } from './draft.ts'
import { sidebarFamily } from './sidebarAgents.ts'
import { containingWorktree, wtKey } from './workContext.ts'

export type TokenPeriod = 'day' | 'week' | 'all'
export type TokenScope = 'all' | 'project' | 'chat'
type TokenRange = { start: number; now: number; days: string[] }

const periodKey = 'tokens:period'
const scopeKey = 'tokens:scope'

export function readTokenScope(): TokenScope {
  const saved = loadDraft<unknown>(scopeKey)
  return saved === 'chat' || saved === 'project' ? saved : 'all'
}

export function saveTokenScope(scope: TokenScope) {
  saveDraft(scopeKey, scope)
  return readTokenScope() === scope
}

/** Existing installations stored just the all-chat, lifetime threshold. */
export function tokenWarningKey(period: TokenPeriod, scope: TokenScope, id?: string | null) {
  if (scope === 'all' && period === 'all') return 'harness.tokenWarning'
  if (scope !== 'all' && !id) return null
  return ['harness.tokenWarning', period, scope, ...(scope === 'all' ? [] : [id])].join(':')
}

export function readTokenPeriod(): TokenPeriod {
  const saved = loadDraft<unknown>(periodKey)
  return saved === 'day' || saved === 'week' ? saved : 'all'
}

export function saveTokenPeriod(period: TokenPeriod) {
  saveDraft(periodKey, period)
  return readTokenPeriod() === period
}

export function tokenRange(period: TokenPeriod, now = Date.now()): TokenRange | undefined {
  if (period === 'all') return
  const date = new Date(now)
  const offset = period === 'week' ? (date.getDay() + 6) % 7 : 0
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate() - offset)
  const days = []
  // Calendar days can be 23 or 25 hours. Use the same local keys as the server.
  for (let i = 0; i <= offset; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)
    days.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`)
  }
  return { start: start.getTime(), now, days }
}

// Providers can omit a counter, in which case the server also writes zero.
const reported = (n: number) => Number.isSafeInteger(n) && n > 0

export function tokenTotals(sessions: Session[], range?: TokenRange) {
  let input = 0, output = 0, count = 0, knownIn = 0, knownOut = 0, complete = 0
  let incompleteHistory = false
  for (const s of sessions) {
    if (s.kind !== 'chat' || s.virtual) continue
    let received = reported(s.tokensIn) ? s.tokensIn : 0
    let sent = reported(s.tokensOut) ? s.tokensOut : 0
    let hasIn = received > 0, hasOut = sent > 0
    const createdInPeriod = range && Number.isSafeInteger(s.createdAt) && s.createdAt >= range.start && s.createdAt <= range.now
    const partial = range ? range.days.some(day => s.tokenDays?.[day]?.partial) : s.tokenUsagePartial
    if (partial) incompleteHistory = true
    if (range && !createdInPeriod) {
      const hadUsage = hasIn || hasOut
      received = sent = 0
      hasIn = hasOut = true
      for (const key of range.days) {
        const day = s.tokenDays?.[key]
        if (!day) continue
        if (reported(day.input)) received += day.input
        else hasIn = false
        if (reported(day.output)) sent += day.output
        else hasOut = false
      }
      // Recent activity can signal a gap in history, never an amount to book to that day.
      const recent = hadUsage && s.lastActivityAt >= range.start && s.lastActivityAt <= range.now
      const since = s.tokenTrackingSince ?? 0
      const covered = since > 0 && since <= range.start
      if (!covered && (received || sent || recent)) incompleteHistory = true
    }
    if (range && !received && !sent) continue
    count++
    input += received
    output += sent
    if (hasIn) knownIn++
    if (hasOut) knownOut++
    if (hasIn && hasOut) complete++
  }
  const amount = (value: number, known: number) => ({ value: value || null, partial: value > 0 && (known < count || incompleteHistory) })
  return { count, input: amount(input, knownIn), output: amount(output, knownOut), total: amount(input + output, complete),
    ...(incompleteHistory && { incompleteHistory }) }
}

export type TokenTotals = ReturnType<typeof tokenTotals>

export function tokenBreakdown(sessions: Session[], activeId: string | null, cwd: string | null,
  workspaces: Workspace[], trees: Record<string, Worktree[]>, range?: TokenRange) {
  const chats = sessions.filter(s => s.kind === 'chat')
  const active = chats.find(s => s.id === activeId)
  const { kids } = sidebarFamily(chats, [], true)
  const parents = new Map<string, string>()
  for (const [id, children] of kids) for (const child of children) parents.set(child.id, id)
  const members = new Set<string>()
  if (active) members.add(active.id)
  for (const id of members) {
    const parent = parents.get(id)
    if (parent) members.add(parent)
    for (const child of kids.get(id) ?? []) members.add(child.id)
  }

  const owners = new Map<string, string>()
  for (const [id, list] of Object.entries(trees)) for (const tree of list) owners.set(wtKey(tree.path), id)
  for (const ws of workspaces) owners.set(wtKey(ws.path), ws.id)
  const paths = [...owners.keys()]
  const projectOf = (path: string, session?: Session) => {
    const root = session?.worktreePath || containingWorktree(path, paths)
    return (root && owners.get(wtKey(root))) || session?.workspaceId || null
  }
  const current = active ? projectOf(active.cwd, active) : cwd ? projectOf(cwd) : null
  const byProject = new Map<string | null, Session[]>()
  if (current) byProject.set(current, [])
  const names = new Map(workspaces.map(ws => [ws.id, ws.name]))
  const team: Session[] = []
  for (const s of chats) {
    if (s.virtual) continue
    if (members.has(s.id)) team.push(s)
    const id = projectOf(s.cwd, s)
    const group = byProject.get(id)
    if (group) group.push(s)
    else byProject.set(id, [s])
  }
  const projects = Array.from(byProject, ([id, rows]) => ({
    id, name: id ? names.get(id) ?? id : 'Без проекта', usage: tokenTotals(rows, range),
  })).sort((a, b) => (b.usage.total.value ?? 0) - (a.usage.total.value ?? 0))
  return { active, team, projects, project: current ? projects.find(p => p.id === current) : undefined }
}

export function tokenThreshold(text: string) {
  const n = Number(text)
  return /^\d+$/.test(text) && Number.isSafeInteger(n) && n > 0 ? n : null
}
