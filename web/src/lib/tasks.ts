import type { Task } from '../types'

/** Tracker key of the root task (subtasks share it), else the root's local id. */
export function taskKey(task: Task, byId: Map<string, Task>): string {
  let root = task
  for (let i = 0; i < 20 && root.parentId && byId.has(root.parentId); i++) root = byId.get(root.parentId)!
  return root.externalId ?? root.id
}

/** Ids of deps that are not done yet (a dep that no longer exists does not block). */
export const pendingDeps = (task: Task, byId: Map<string, Task>) =>
  task.deps.filter((d) => byId.has(d) && byId.get(d)!.status !== 'done')

const DEFAULT_TARGETS = new Set(['develop', 'main', 'master'])

/** Targets are worth showing on a card only when they are not the plain default branch. */
export const unusualTargets = (task: Task) =>
  task.targets.length > 1 || (task.targets[0] !== undefined && !DEFAULT_TARGETS.has(task.targets[0]))

export const byOrder = (a: Task, b: Task) => a.order - b.order || a.createdAt - b.createdAt


const norm = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, '')
const COLUMN_NAMES: Record<string, string[]> = {
  backlog: ['backlog', 'бэклог'],
  todo: ['todo', 'кработе'],
  in_progress: ['inprogress', 'вработе'],
  review: ['review', 'inreview', 'ревью', 'наревью'],
  done: ['done', 'готово', 'closed', 'закрыто'],
}

/** Tracker status worth showing on the card: it exists and does not read like the card's column. */
export const trackerDiffers = (t: Task) =>
  !!t.externalStatus && !(COLUMN_NAMES[t.status] ?? []).includes(norm(t.externalStatus))

/** Tracker details are available to tasks linked by key as well as imported tasks. */
export const isImported = (t: Task) => !!(t.source || t.externalId)

/** Matches remove() in server/tasks.js. A pasted key alone leaves the task local. */
export const hidesOnDelete = (task: Task) => !!task.source

export type BoardScope = 'tracker' | 'mine' | 'local' | 'all'
export function boardScope(saved: unknown, connected: boolean): BoardScope {
  if (saved === 'mine' || saved === 'tracker' || saved === 'local' || saved === 'all') return saved
  return connected ? 'tracker' : 'all'
}

// An external reference alone can be a placeholder made from a pasted link.
export function inBoardScope(task: Task, scope: BoardScope) {
  if (scope === 'all') return true
  const imported = !!task.source
  if (scope === 'mine') return imported && !!task.externalId && task.trackerMine === true
  return scope === 'tracker' ? imported : !imported
}

/** Navigation uses each card's own number. Branches keep the root key. */
export const cardKey = (task: Task) => task.externalId || task.id

/** A local link can share its key with an imported card. Only the matching source identifies a related issue. */
export function trackerReference(tasks: Task[], source: Task['source'], key: string) {
  const matches = tasks.filter(task => task.externalId === key && !!task.source && (!source || task.source === source))
  return matches.length === 1 ? matches[0] : undefined
}

export const expectedBinding = (task: Task) => ({
  expectedSource: task.source ?? null, expectedExternalId: task.externalId ?? null,
})

/** A WS update or removal received during the request wins over its response or rollback. */
export function settleTask(rows: Task[], submitted: Task, result: Task): Task[] {
  const index = rows.indexOf(submitted)
  return index < 0 ? rows : rows.with(index, result)
}
