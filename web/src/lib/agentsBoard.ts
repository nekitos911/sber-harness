import type { Session } from '../types'
import type { VisualState } from './sessionState'

export type Cat = 'you' | 'fail' | 'run' | 'done'
export type Filter = 'all' | Cat | 'review' | 'blocked' | 'archive'
export type GroupBy = 'project' | 'status' | 'none'

const CAT: Record<VisualState, Cat> = {
  waiting_answer: 'you', waiting_permission: 'you', auth: 'you', interrupted: 'you',
  error: 'fail', exited: 'fail',
  queued: 'run', running: 'run', starting: 'run', stalled: 'run',
  idle: 'done', done: 'done', stopped: 'done', terminal: 'done',
}
export const catOf = (v: VisualState): Cat => CAT[v]
export const RANK: Record<Cat, number> = { you: 0, fail: 1, run: 2, done: 3 }
export const CAT_LABEL: Record<Cat, string> = { you: 'Ждут вас', fail: 'Ошибки', run: 'Работают', done: 'Без активности' }

export interface TeamMember { s: Session; depth: number }

export interface Row {
  s: Session
  taskId: string | null
  kids: Session[]
  team: TeamMember[]
  related: Session[]
  cat: Cat
  who: Session
  review: boolean
  blocked?: boolean
}

type State = (s: Session) => VisualState
type Linked = Session & { continuedTo?: string | null; continuedFrom?: string | null }
type WorkOptions = { preferred?: Map<string, string>; reviews?: Set<string>; reviewTasks?: Set<string>; taskOf?: (s: Session) => string | null }
const isChat = (s: Session) => s.kind === 'chat' && !s.system
const newest = (a: Session, b: Session) => b.createdAt - a.createdAt || b.lastActivityAt - a.lastActivityAt || a.id.localeCompare(b.id)

/** Only explicit session links identify the same work. Display names can be edited and reused. */
function continuations(chats: Linked[], byId: Map<string, Linked>) {
  const links = new Map<string, string>()
  function link(from: string, to: string) {
    if (from !== to && byId.has(from) && byId.has(to) && !byId.get(from)?.virtual && !byId.get(to)?.virtual) links.set(from, to)
  }
  for (const s of chats) {
    if (s.virtual) continue
    if (s.continuityRootId) link(s.id, s.continuityRootId)
    else if (s.continuedTo) link(s.id, s.continuedTo)
    else if (s.continuedFrom) link(s.continuedFrom, s.id)
  }
  return (id: string) => {
    const seen = new Set<string>()
    let next = id
    while (links.has(next)) {
      if (seen.has(next)) return id
      seen.add(next)
      next = links.get(next)!
    }
    return next
  }
}

/** Use the live continuation or assigned chat as the one entry for a linked task. Keep previous chats available in details. */
export function agentRows(sessions: Session[], state: State, archive: boolean, options: WorkOptions = {}): Row[] {
  const byId = new Map(sessions.filter(isChat).map((s) => [s.id, s as Linked]))
  const chats = [...byId.values()]
  const currentId = continuations(chats, byId)
  const sources = new Map<string, Session[]>()
  const byParent = new Map<string, Session[]>()
  for (const s of chats) {
    const current = currentId(s.id)
    if (s.id !== current) {
      const bucket = sources.get(current) ?? []
      bucket.push(s)
      sources.set(current, bucket)
    }
  }
  for (const s of chats) {
    if (s.id === currentId(s.id)) {
      const originalParent = s.parentId ?? sources.get(s.id)?.find((x) => x.parentId)?.parentId
      const parent = originalParent && currentId(originalParent)
      if (parent) {
        const bucket = byParent.get(parent) ?? []
        bucket.push(s)
        byParent.set(parent, bucket)
      }
    }
  }

  const historical = (s: Session) => s.origin === 'cli' && !s.cliImportedAt && ['done', 'fail'].includes(catOf(state(s)))
  const listed = chats.filter((s) => !s.virtual && s.id === currentId(s.id) && !!s.archived === archive && (archive || !historical(s)))
  const ids = new Set(listed.map((s) => s.id))
  const hasListedParent = (s: Session) => {
    let parent = s.parentId ?? sources.get(s.id)?.find((x) => x.parentId)?.parentId
    const seen = new Set([s.id])
    while (parent) {
      const id = currentId(parent)
      if (seen.has(id)) return false
      if (ids.has(id)) return true
      const next = byId.get(id)
      if (!next?.virtual) return false
      seen.add(id)
      parent = next.parentId
    }
    return false
  }
  const taskOf = (s: Session) => options.taskOf?.(s) ?? s.taskId ?? null
  const bundles = new Map<string, { taskId: string | null; roots: Session[] }>()
  for (const s of listed) {
    if (hasListedParent(s)) continue
    const taskId = taskOf(s) ?? sources.get(s.id)?.map(taskOf).find(Boolean) ?? null
    const key = s.routingId ? 'run:' + s.routingId : taskId ? 'task:' + taskId : 'chat:' + s.id
    const bundle = bundles.get(key) ?? { taskId, roots: [] }
    bundle.roots.push(s)
    bundles.set(key, bundle)
  }

  return [...bundles.values()].map(({ taskId, roots }) => {
    const preferred = taskId ? options.preferred?.get(taskId) : undefined
    const candidates = [...roots].sort(newest)
    const s = candidates.find((x) => x.id === (preferred && currentId(preferred)))
      ?? candidates.find((x) => x.role === 'coordinator') ?? candidates[0]
    const related = candidates.filter((x) => x.id !== s.id)
    const seen = new Set(roots.map((x) => x.id))
    const team: TeamMember[] = []
    function walk(id: string, depth: number) {
      for (const child of [...(byParent.get(id) ?? [])].sort((a, b) => newest(b, a))) {
        if (seen.has(child.id)) continue
        seen.add(child.id)
        team.push({ s: child, depth })
        walk(child.id, depth + 1)
      }
    }
    for (const root of [s, ...related]) walk(root.id, 0)
    const kids = team.map((n) => n.s)
    const old = [...related, ...[...seen].flatMap((id) => sources.get(id) ?? [])]
    const effectiveCat = (x: Session) => {
      const visual = state(x)
      const cat = catOf(visual)
      if ((visual === 'waiting_answer' && x.pendingPlanQuestions?.length) ||
          (visual === 'waiting_permission' && x.delegatedPermissionId)) return 'run'
      if (cat === 'done' && x.bgShells?.length) return 'run'
      if (cat === 'done' && (x.report?.status === 'failed' || x.report?.status === 'timeout')) return 'fail'
      return cat
    }
    const who = [s, ...kids.filter((x) => !x.archived), ...related]
      .sort((a, b) => RANK[effectiveCat(a)] - RANK[effectiveCat(b)])[0]
    const cat = effectiveCat(who)
    const review = cat === 'done' && (!!options.reviews?.has(s.id) || !!taskId && !!options.reviewTasks?.has(taskId))
    const blocked = [s, ...kids, ...related].some(x => !x.archived &&
      (x.nativeWorkflow?.phase === 'blocked' || x.orchestrationPlan?.nodes.some(n => n.state === 'blocked') || ['stalled', 'interrupted'].includes(state(x))))
    return { s, taskId, kids, team, related: old, cat, who, review, blocked }
  })
}

const TASK_KEY = /\b[A-Z][A-Z0-9_]+-\d+\b/i
const bareTitle = (text: string) => text.trim().replace(/^(?:Продолжение · )+/, '')
export const agentTaskKey = (text: string) => /^\/?full-task\b/i.test(bareTitle(text)) ? TASK_KEY.exec(text)?.[0].toUpperCase() ?? null : null

/** SDD URLs and tracker collection URLs aren't useful titles for a row. The transcript keeps the original title. */
export function agentWorkTitle(raw: string, task?: { title: string; key?: string | null }): string {
  const title = task?.title.trim() || bareTitle(raw)
  const command = /^\/?full-task\b[\s:·-]*/i.test(title)
  const key = task?.key ?? agentTaskKey(raw)
  if (!command) return title || 'Чат без названия'
  let cleaned = title.replace(/^\/?full-task\b[\s:·-]*/i, '').replace(/https?:\/\/[^\s<>]+/gi, '').replace(/\s+/g, ' ').trim()
  if (key && cleaned.toUpperCase().startsWith(key.toUpperCase())) cleaned = cleaned.slice(key.length).replace(/^[\s:·-]+/, '')
  return cleaned || (key ? 'Задача ' + key : 'Задача без названия')
}

export function rowMatches(r: Row, query: string, fields: (s: Session) => (string | null | undefined)[]): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return true
  const hay = [r.s, ...r.kids, ...r.related].flatMap(fields).filter(Boolean).join('\n').toLowerCase()
  return words.every((w) => hay.includes(w))
}

export const inFilter = (r: Row, f: Filter) => f === 'all' || f === 'archive' ||
  (f === 'review' ? r.review : f === 'blocked' ? !!r.blocked : r.cat === f)
export const byUrgency = (a: Row, b: Row) => RANK[a.cat] - RANK[b.cat] || Number(b.review) - Number(a.review)
  || b.who.lastActivityAt - a.who.lastActivityAt

export interface Group { key: string; label: string; rows: Row[] }
export function groupRows(rows: Row[], by: GroupBy, project: (s: Session) => string): Group[] {
  const sorted = [...rows].sort(byUrgency)
  if (by === 'none') return sorted.length ? [{ key: 'all', label: '', rows: sorted }] : []
  const map = new Map<string, Group>()
  for (const r of sorted) {
    const key = by === 'status' ? r.cat : project(r.s)
    const g = map.get(key) ?? { key, label: by === 'status' ? CAT_LABEL[r.cat] : key, rows: [] }
    g.rows.push(r)
    map.set(key, g)
  }
  const top = (g: Group) => RANK[g.rows[0].cat]
  return [...map.values()].sort((a, b) => top(a) - top(b) || a.label.localeCompare(b.label, 'ru'))
}

export function countCats(rows: Row[]): Record<Cat, number> {
  const n: Record<Cat, number> = { you: 0, fail: 0, run: 0, done: 0 }
  for (const r of rows) n[r.cat]++
  return n
}

export const archivable = (r: Row, state: State) => !r.s.archived && r.cat === 'done' && !r.review && !r.blocked &&
  [r.s, ...r.kids, ...r.related].filter((s) => !s.archived).every((s) => catOf(state(s)) === 'done'
    && !s.turnClosing && !s.queued && !s.waitingFor && !s.bgShells?.length)
