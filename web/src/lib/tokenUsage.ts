import type { DeletedTokenUsage, Session, TokenActivity, Workspace, Worktree } from '../types.ts'
import { loadDraft, saveDraft } from './draft.ts'
import { sidebarFamily } from './sidebarAgents.ts'
import { containingWorktree, wtKey } from './workContext.ts'

export type TokenPeriod = 'day' | 'week' | 'month' | 'all'
export type TokenScope = 'all' | 'project' | 'chat'
type TokenRange = { period: Exclude<TokenPeriod, 'all'>; start: number; now: number; days: string[] }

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
  return saved === 'day' || saved === 'week' || saved === 'month' ? saved : 'all'
}

export function saveTokenPeriod(period: TokenPeriod) {
  saveDraft(periodKey, period)
  return readTokenPeriod() === period
}

export function tokenRange(period: TokenPeriod, now = Date.now()): TokenRange | undefined {
  if (period === 'all') return
  const date = new Date(now)
  const offset = period === 'month' ? date.getDate() - 1 : period === 'week' ? (date.getDay() + 6) % 7 : 0
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate() - offset)
  const days = []
  // Calendar days can be 23 or 25 hours. Use the same local keys as the server.
  for (let i = 0; i <= offset; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)
    days.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`)
  }
  return { period, start: start.getTime(), now, days }
}

// Keep the chat's lifetime fields intact for other views. A missing or stale
// meter means no receipts in this interval, even if the chat has a long history.
export function tokenMeterSessions(sessions: Session[], since: number): Session[] {
  if (!since) return sessions
  return sessions.map(s => {
    const meter = s.tokenMeter?.since === since ? s.tokenMeter : undefined
    return {
      ...s, createdAt: Math.max(s.createdAt || 0, since),
      tokensIn: meter?.tokensIn ?? 0, tokensOut: meter?.tokensOut ?? 0,
      tokensCacheInput: meter?.tokensCacheInput, tokensCacheRead: meter?.tokensCacheRead,
      tokenUsagePartial: meter?.tokenUsagePartial, tokenTrackingSince: meter?.tokenTrackingSince,
      tokenDays: meter?.tokenDays, tokenActivity: meter?.tokenActivity,
    }
  })
}

// Providers can omit a counter, in which case the server also writes zero.
const reported = (n: number) => Number.isSafeInteger(n) && n > 0
const activityKinds: (keyof TokenActivity)[] = ['text', 'agents', 'skills', 'mcp', 'files', 'tools', 'answers', 'instructions']

export function tokenTotals(sessions: Session[], range?: TokenRange, removed: DeletedTokenUsage[] = [], since = 0) {
  const usage = sumTokens(sessions, range, removed, since, true)
  // The status bar includes pending measurements. Keep the final figures
  // (including cache coverage) independent of any replaceable step.
  return { ...usage, ...(usage.total.live && { settled: sumTokens(sessions, range, removed, since, false) }) }
}

function sumTokens(sessions: Session[], range: TokenRange | undefined, removed: DeletedTokenUsage[], since: number, live: boolean) {
  let input = 0, output = 0, count = 0, knownIn = 0, knownOut = 0, complete = 0
  let liveIn = 0, liveOut = 0, waiting = false
  let incompleteHistory = false
  let cacheInput = 0, cacheRead = 0
  let activity: TokenActivity | undefined
  const includeActivity = (observed?: TokenActivity) => {
    if (!observed) return
    for (const key of activityKinds) {
      const row = observed[key]
      if (!row || (!reported(row.count) && !reported(row.chars))) continue
      activity ??= {}
      const sum = activity[key] ??= { count: 0, chars: 0 }
      if (reported(row.count)) sum.count += row.count
      if (reported(row.chars)) sum.chars += row.chars
    }
  }
  const includeCache = (total: number, covered?: number, read?: number) => {
    if (covered == null || read == null || !reported(total) || !reported(covered) ||
        covered > total || !Number.isSafeInteger(read) || read < 0 || read > covered) return
    cacheInput += covered
    cacheRead += read
  }
  for (const s of sessions) {
    if (s.kind !== 'chat' || s.virtual) continue
    let received = reported(s.tokensIn) ? s.tokensIn : 0
    let sent = reported(s.tokensOut) ? s.tokensOut : 0
    let hasIn = received > 0, hasOut = sent > 0
    const createdInPeriod = range && Number.isSafeInteger(s.createdAt) && s.createdAt >= range.start && s.createdAt <= range.now
    let hasActivity = false
    if (range && !createdInPeriod) {
      const hadUsage = hasIn || hasOut
      received = sent = 0
      hasIn = hasOut = true
      for (const key of range.days) {
        const day = s.tokenDays?.[key]
        if (!day) continue
        if (day.partial) incompleteHistory = true
        if (day.activity) hasActivity = true
        includeActivity(day.activity)
        includeCache(day.input, day.cacheInput, day.cacheRead)
        if (reported(day.input)) received += day.input
        else hasIn = false
        if (reported(day.output)) sent += day.output
        else hasOut = false
      }
      // Recent activity can signal a gap in history, never an amount to book to that day.
      const recent = hadUsage && s.lastActivityAt >= range.start && s.lastActivityAt <= range.now
      const tracked = s.tokenTrackingSince ?? 0
      const covered = tracked > 0 && tracked <= range.start
      if (!covered && (received || sent || recent)) incompleteHistory = true
    }
    else {
      if (s.tokenUsagePartial || range?.days.some(day => s.tokenDays?.[day]?.partial)) incompleteHistory = true
      hasActivity = !!s.tokenActivity
      includeActivity(s.tokenActivity)
      includeCache(received, s.tokensCacheInput, s.tokensCacheRead)
    }
    // The in-flight receipt is never persisted. A final total can be smaller
    // than the step sum, so thresholds use the settled portion only.
    if (live && s.status === 'running') {
      let stepIn = 0, stepOut = 0
      for (const [key, day] of Object.entries(s.liveTokenDays ?? {})) {
        if (range && !range.days.includes(key)) continue
        includeCache(day.input, day.cacheInput, day.cacheRead)
        if (reported(day.input)) stepIn += day.input
        if (reported(day.output)) stepOut += day.output
      }
      if (!stepIn && !stepOut) waiting = true
      liveIn += stepIn
      liveOut += stepOut
      if (!received && !sent && (stepIn || stepOut)) {
        hasIn = stepIn > 0
        hasOut = stepOut > 0
      }
      received += stepIn
      sent += stepOut
    }
    // A newly created local chat has not requested any tokens. Imported
    // history and turns with missing measurements remain explicitly partial.
    const unused = !s.turnCount && !s.externalSessionId && !s.origin && !s.tokenUsagePartial &&
      s.createdAt > 0 && s.tokenTrackingSince === s.createdAt
    if ((range || since || unused) && !received && !sent && !hasActivity) continue
    count++
    input += received
    output += sent
    if (hasIn) knownIn++
    if (hasOut) knownOut++
    if (hasIn && hasOut) complete++
  }
  let deleted = 0
  for (const row of removed) {
    let bucket = range ? row[range.period] : row.all
    if (range?.period === 'month' && !row.month) {
      // Older records retain just two overlapping intervals. Never sum them
      // or carry a week starting in the previous month into this one.
      bucket = [row.week, row.day].find(part => part && range.days.includes(part.start))
      if (!bucket) continue
      incompleteHistory = true
    } else if (!bucket || range && (!('start' in bucket) || bucket.start !== range.days[0])) continue
    includeActivity(bucket.activity)
    const received = reported(bucket.input) ? bucket.input : 0
    const sent = reported(bucket.output) ? bucket.output : 0
    if (bucket.partial) incompleteHistory = true
    input += received
    output += sent
    deleted += received + sent
    includeCache(received, bucket.cacheInput, bucket.cacheRead)
  }
  const emptyMeter = since > 0 && !input && !output && !activity && !incompleteHistory
  const amount = (value: number, known: number, live: number) => ({
    value: value || (emptyMeter ? 0 : null), partial: value > 0 && (known < count || incompleteHistory), ...(live && { live }),
  })
  return { count, input: amount(input, knownIn, liveIn), output: amount(output, knownOut, liveOut),
    total: amount(input + output, complete, liveIn + liveOut), ...(waiting && { waiting }), ...(deleted && { deleted }),
    ...(cacheInput > 0 && { cache: { read: cacheRead, uncached: cacheInput - cacheRead, unknown: input - cacheInput } }),
    ...(activity && { activity }), ...(incompleteHistory && { incompleteHistory }) }
}

export type TokenTotals = ReturnType<typeof tokenTotals>

export function tokenBreakdown(sessions: Session[], activeId: string | null, cwd: string | null,
  workspaces: Workspace[], trees: Record<string, Worktree[]>, range?: TokenRange, removed: DeletedTokenUsage[] = [], since = 0) {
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
  const names = new Map(workspaces.map(ws => [ws.id, ws.kind === 'root' ? 'Общая папка' : ws.name]))
  const team: Session[] = []
  for (const s of chats) {
    if (s.virtual) continue
    if (members.has(s.id)) team.push(s)
    const id = projectOf(s.cwd, s)
    const group = byProject.get(id)
    if (group) group.push(s)
    else byProject.set(id, [s])
  }
  const deletedByProject = new Map<string | null, DeletedTokenUsage[]>()
  for (const row of removed) {
    const id = row.workspaceId && names.has(row.workspaceId) ? row.workspaceId : null
    if (!byProject.has(id)) byProject.set(id, [])
    const group = deletedByProject.get(id)
    if (group) group.push(row)
    else deletedByProject.set(id, [row])
  }
  const projects = Array.from(byProject, ([id, rows]) => ({
    id, name: id ? names.get(id) ?? id : 'Без проекта', usage: tokenTotals(rows, range, deletedByProject.get(id), since),
  })).sort((a, b) => (b.usage.total.value ?? 0) - (a.usage.total.value ?? 0))
  return { active, team, projects, project: current ? projects.find(p => p.id === current) : undefined }
}

export function tokenThreshold(text: string) {
  const n = Number(text)
  return /^\d+$/.test(text) && Number.isSafeInteger(n) && n > 0 ? n : null
}
