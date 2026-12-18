import type { Session, Settings } from '../types'
import type { State } from '../store'
import { loadDraft } from './draft.ts'
import { activeChat } from './sidebarPrefs.ts'

export function canKeepWorker(s: Session) {
  return typeof s.workerKeepOpen === 'boolean' && s.kind === 'chat' && !!s.parentId &&
    (s.role === 'worker' || s.role === 'reviewer') && !s.virtual && !s.system && !s.archived && s.origin !== 'cli' &&
    !s.continuedTo && !s.continuityRootId
}

export const workerAction = (s: Session) => `worker-keep:${s.id}`

// An automatic hide is shared. Drafts and the last answer seen in this browser are local.
export function protectWorker(s: Session, local: Pick<State, 'drafts' | 'messages' | 'jobs'>) {
  if (s.workerKeepOpen || s.pinnedAt || activeChat(s) || s.openQuestionRefs?.length || s.stopping || s.pid ||
      s.workerLiveness?.state === 'verified_running' || s.startRetryAt || s.queue?.length || local.drafts[s.id] ||
      local.jobs.some(job => job.actionKey === workerAction(s))) return true
  if (loadDraft('reply:' + s.id) || loadDraft('chat-queue-draft:' + s.id) ||
      loadDraft<unknown[]>('chat-attachments:' + s.id)?.length) return true
  const seen = loadDraft<number>('seen:' + s.id)
  const messages = local.messages[s.id]
  const answer = messages?.findLast(m => m.kind === 'assistant')
  if (seen != null) return (answer?.at ?? s.finishedAt ?? 0) > seen
  return !!answer && messages.some(m => m.turn === answer.turn && m.kind === 'user' && (!m.from || m.from === 'user'))
}

export function showFinishedSubagents(settings: Settings | null): boolean {
  const orchestration = settings?.orchestration
  return orchestration?.showFinishedSubagents ?? orchestration?.subagentRetention === 'keep'
}

export function isSettledSubagent(session: Session): boolean {
  return session.kind === 'chat' && !!session.parentId && !session.continuityRootId &&
    !session.workerKeepOpen && !session.workerClosesAt &&
    !session.persistent && !session.pinnedAt && !session.queued && !session.waitingFor && !session.openQuestionCount && !session.interrupted &&
    (['done', 'failed', 'stopped'].includes(session.status) || session.status === 'idle' && !!session.report)
}

export function isLegacyArchivedSubagent(session: Session): boolean {
  return !!session.archived && !session.archiveSource && isSettledSubagent(session)
}

export function splitSubagents(children: Session[], all: Map<string, Session[]>, showFinished: boolean) {
  const active: Session[] = []
  const finished: Session[] = []
  const canFold = (s: Session) => !s.workerAutoClosed && isSettledSubagent(s) && (s.archived || (s.status !== 'failed' &&
    !['failed', 'timeout', 'no_report'].includes(s.report?.status ?? '')))
  function hasActiveChild(session: Session, seen: Set<string>): boolean {
    if (seen.has(session.id)) return false
    seen.add(session.id)
    return (all.get(session.id) ?? []).some(child => !child.archived &&
      (!canFold(child) || hasActiveChild(child, seen)))
  }
  for (const child of children) {
    if (child.archived && !isLegacyArchivedSubagent(child)) continue
    if (!showFinished && canFold(child) && !hasActiveChild(child, new Set())) finished.push(child)
    else active.push(child)
  }
  return { active, finished }
}
