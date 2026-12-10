import type { Session, Settings } from '../types'

export function showFinishedSubagents(settings: Settings | null): boolean {
  const orchestration = settings?.orchestration
  return orchestration?.showFinishedSubagents ?? orchestration?.subagentRetention === 'keep'
}

export function isSettledSubagent(session: Session): boolean {
  return session.kind === 'chat' && !!session.parentId && !session.continuityRootId &&
    !session.persistent && !session.pinnedAt && !session.queued && !session.waitingFor && !session.openQuestionCount && !session.interrupted &&
    (['done', 'failed', 'stopped'].includes(session.status) || session.status === 'idle' && !!session.report)
}

export function isLegacyArchivedSubagent(session: Session): boolean {
  return !!session.archived && !session.archiveSource && isSettledSubagent(session)
}

export function splitSubagents(children: Session[], all: Map<string, Session[]>, showFinished: boolean) {
  const active: Session[] = []
  const finished: Session[] = []
  const canFold = (s: Session) => isSettledSubagent(s) && (s.archived || (s.status !== 'failed' &&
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
