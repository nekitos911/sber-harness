import type { Session, SessionPlan } from '../types'

type Target = { taskId: string; workspaceId?: string | null; externalId?: string | null }
type BatchSession = Session & {
  workRoute?: { targets?: Target[] }
  orchestrationPlan?: { targets?: Target[]; settledAt?: number | null }
}

export function batchTargets(session: BatchSession) {
  const plan = session.orchestrationPlan
  const states = new Map(plan?.nodes.map(node => ['taskId' in node ? node.taskId : undefined, node.state]))
  return (plan?.targets ?? session.workRoute?.targets ?? []).map(target => ({
    ...target, state: states.get(target.taskId) ?? 'pending' as const,
  }))
}

/** A prepared card belongs to its coordinator even before its worker gets a slot. */
export function batchOwners(sessions: BatchSession[]) {
  const owners = new Map<string, { session: Session; state: SessionPlan['nodes'][number]['state'] }>()
  for (const session of sessions) {
    if (session.archived || session.role !== 'coordinator' || session.workRoute?.completed ||
        session.workRoute?.state === 'cancelled' || session.orchestrationPlan?.settledAt ||
        ['done', 'failed', 'stopped'].includes(session.status)) continue
    for (const target of batchTargets(session)) owners.set(target.taskId, { session, state: target.state })
  }
  return owners
}
