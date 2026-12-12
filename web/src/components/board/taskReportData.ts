import type { Session, Task, TaskLogEntry, Workspace } from '../../types.ts'

export interface Report {
  at: number
  summary: string
  sessionId?: string
  failed: boolean
  notes?: string
  evidence: TaskLogEntry[]
}

export function taskReports(task: Task, session?: Session) {
  const previous: Report[] = []
  let current: Report | undefined
  let notes: string | undefined
  let boundary = -1
  for (const entry of task.log) {
    if (entry.type === 'rework' || entry.type === 'started') {
      if (current) previous.push(current)
      current = undefined
      boundary = entry.at
      notes = typeof entry.data?.notes === 'string' ? entry.data.notes : undefined
    } else if (entry.type === 'agent_done' || entry.type === 'agent_failed') {
      if (current) previous.push(current)
      current = {
        at: entry.at, failed: entry.type === 'agent_failed', notes, evidence: [],
        sessionId: typeof entry.data?.sessionId === 'string' ? entry.data.sessionId : entry.by,
        summary: typeof entry.data?.summary === 'string' ? entry.data.summary : '',
      }
      notes = undefined
    } else if (current && ['checks', 'review', 'review_stopped'].includes(entry.type ?? '')) {
      current.evidence.push(entry)
    }
  }
  const report = session?.report
  if (!current && report?.summary && report.at > boundary && session?.id === task.assigneeSessionId &&
      (report.status === 'done' || report.status === 'failed')) {
    current = { at: report.at, summary: report.summary, failed: report.status === 'failed', sessionId: session.id, notes, evidence: [] }
  }
  const canAccept = !!current && !current.failed && task.status !== 'done' &&
    (task.agentState === 'done' || task.agentState === 'approved') &&
    (!current.sessionId || current.sessionId === task.assigneeSessionId) &&
    (!task.checks || task.checks.state === 'passed') && (!task.review || task.review.state === 'approved') &&
    session?.status !== 'running' && !session?.waitingFor && !session?.queued
  return { current, previous: previous.reverse(), canAccept }
}

export function reportGitRoot(task: Task, session: Session | undefined, spaces: Workspace[]) {
  if (session?.worktreePath) return session.worktreePath
  const tree = task.worktrees?.find(w => w.path === session?.cwd) ?? (task.worktrees?.length === 1 ? task.worktrees[0] : undefined)
  if (tree) return tree.path
  const space = spaces.find(w => w.id === (session ? session.workspaceId : task.workspaceId))
  return space?.isGit ? space.path : null
}
