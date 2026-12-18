import type { ResourceTerminal, ResourceUsage, RuntimeResources, Session } from '../types'
import { containingWorktree, wtKey } from './workContext.ts'

type Group = RuntimeResources['groups'][number]
type Row = Group['sessions'][number]

export function processGroups(groups: Group[], sessions: Map<string, Session>, terminals: boolean, query: string, sort: keyof ResourceUsage) {
  const search = query.trim().toLowerCase()
  const compare = (a: ResourceUsage, b: ResourceUsage) => (b[sort] ?? -1) - (a[sort] ?? -1)
  return groups.flatMap(group => {
    const match = !search || [group.project, group.worktree].some(value => value?.toLowerCase().includes(search))
    const rows = (group.sessions ?? []).filter(row => {
      const session = sessions.get(row.id)
      if (terminals && (row.kind !== 'terminal' || session?.status === 'exited')) return false
      return match || session?.title?.toLowerCase().includes(search)
    }).sort(compare)
    if (!rows.length && (terminals || !match)) return []
    if (!terminals) return [{ ...group, sessions: rows }]
    const sum = (field: keyof ResourceUsage) => rows.some(row => row[field] == null) ? null : rows.reduce((v, row) => v + row[field]!, 0)
    return [{ ...group, sessions: rows, cpu: sum('cpu'), bytes: sum('bytes') }]
  }).sort(compare)
}

// Only the rows shown in the confirmation can be stopped. A newer PTY in the same tab has a different token.
export function terminalTargets(rows: Row[], sessions: Map<string, Session>): ResourceTerminal[] {
  const targets: ResourceTerminal[] = []
  for (const { id, kind, stopToken } of rows) {
    const session = sessions.get(id)
    if (kind !== 'terminal' || !stopToken || session?.kind !== 'terminal' || session.archived ||
        !['idle', 'running'].includes(session.status) || session.stopping || session.system) return []
    targets.push({ id, stopToken })
  }
  return targets
}

// A group without a recorded worktree can contain identically named projects.
export function groupLocation(group: Group, sessions: Map<string, Session>, roots: string[] = []) {
  if (group.worktree) return group.worktree
  const paths = group.sessions.map(row => {
    const s = sessions.get(row.id)
    return s && (s.worktreePath || containingWorktree(s.cwd, roots) || s.cwd)
  })
  const [first] = paths
  return first && paths.every(p => p && wtKey(p) === wtKey(first)) ? first : null
}
