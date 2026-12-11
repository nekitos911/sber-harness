import type { Session, SessionPlan } from '../types'

type Node = SessionPlan['nodes'][number]

export function workerPlan(worker: Session | undefined, sessions: Session[]) {
  if (!worker?.plan) return undefined
  return sessions.find(s => s.orchestrationPlan?.id === worker.plan!.planId)?.orchestrationPlan
}

/** Labels belong to the accepted node; session and node IDs remain the navigation keys. */
export function workerName(worker: Session | undefined, plan?: SessionPlan, node?: Node) {
  node ??= worker?.plan && plan?.nodes.find(n => n.id === worker.plan!.nodeId && n.sessionId === worker.id)
  if (!node || !plan) return { primary: worker?.title || '', secondary: '', details: worker?.title || '' }
  const goal = node.goal.split('\n').map(s => s.trim()).find(Boolean) || ''
  const workspace = node.workspaceId || node.workspace
  const crossRepo = !!workspace && plan.nodes.some(n => {
    const other = n.workspaceId || n.workspace
    return !!other && other !== workspace
  })
  const generated = worker?.planTitleAuto ?? (worker?.title === `Задание ${node.id}: ${goal}`.slice(0, 80))
  const primary = !generated && worker?.title ? worker.title : (crossRepo && node.workspace) || goal || 'Исполнитель'
  const secondary = goal && goal !== primary ? goal : ''
  const details = [...new Set([primary, node.workspace, node.goal, worker?.title].filter(Boolean))].join('\n')
  return { primary, secondary, details }
}
