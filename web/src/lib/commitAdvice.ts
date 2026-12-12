import type { Session } from '../types'

export type CommitAdvice = {
  mode: 'single' | 'split' | 'uncertain'
  reason: string
  groups?: { title: string; paths: string[] }[]
}

type FileOwner = { path: string; group: string; blocked: string | null; ownerIds: string[] }

export function multipleTasks(files: FileOwner[], paths: string[], sessions: Pick<Session, 'id' | 'taskId'>[]) {
  if (paths.length < 2) return false
  const selected = new Set(paths)
  const owners = new Map(sessions.map(s => [s.id, s.taskId]))
  const tasks = new Set<string>()
  for (const f of files) {
    if (!selected.has(f.path) || f.group !== 'available' || f.blocked || f.ownerIds.length !== 1) continue
    const task = owners.get(f.ownerIds[0])
    if (task) tasks.add(task)
    if (tasks.size > 1) return true
  }
  return false
}
