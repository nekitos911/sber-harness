import type { Session, SessionPlan } from '../types'

type Node = SessionPlan['nodes'][number]

const roleNumbers = new WeakMap<SessionPlan, Map<string, string>>()

/** Live nodes and historical reports both use plan order, before grouping by status. */
export function numberedRoles<T extends { id: string }>(steps: readonly T[], roleOf: (step: T) => string | undefined) {
  const numbers = new Map<string, string>()
  const roles = new Map<string, string[]>()
  for (const step of steps) {
    const role = roleOf(step)?.trim()
    if (!role) continue
    if (!roles.has(role)) roles.set(role, [])
    roles.get(role)!.push(step.id)
  }
  for (const [role, ids] of roles) {
    if (ids.length > 1) ids.forEach((id, i) => numbers.set(id, `${role} №${i + 1}`))
  }
  return numbers
}

export function planRole(plan: SessionPlan, node: Node) {
  const label = node.teamRoleLabel?.trim()
  if (!label) return ''
  let numbers = roleNumbers.get(plan)
  if (!numbers) {
    numbers = numberedRoles(plan.nodes, step => step.teamRoleLabel)
    roleNumbers.set(plan, numbers)
  }
  return numbers.get(node.id) ?? label
}

export function workerPlan(worker: Session | undefined, sessions: Session[]) {
  if (!worker?.plan) return undefined
  return sessions.find(s => s.orchestrationPlan?.id === worker.plan!.planId)?.orchestrationPlan
}

export function builtInLabel(chat: Session) {
  if (chat.cliRecorded) return 'Запись внешнего CLI'
  return (chat.nativeSource ?? chat.agent) === 'gigacode' ? 'Встроенный GigaCode' : 'Встроенный субагент'
}

/** Match the participant labels in the plan even when several goals are identical. */
export function participantName(chat: Session, sessions: Session[]) {
  if (chat.role === 'coordinator' || chat.orchestrationPlan) return 'Координатор'
  const plan = workerPlan(chat, sessions)
  const node = plan?.nodes.find(n => n.id === chat.plan?.nodeId && n.sessionId === chat.id)
  if (plan && node) return planRole(plan, node) || node.goal.trim() || chat.title
  return chat.title || (chat.role === 'reviewer' ? 'Ревьюер' : chat.parentId ? 'Исполнитель' : 'Агент')
}

/** Revisions can retain existing workers. Only a replaced binding is historical. */
export function attemptLabel(worker: Session, plan?: SessionPlan) {
  const attempt = worker.plan
  if (!attempt || !plan || attempt.planId !== plan.id || !attempt.revision) return
  const node = plan.nodes.find(n => n.id === attempt.nodeId)
  const past = plan.revision > attempt.revision && node?.sessionId !== worker.id
  return { revision: attempt.revision, past, role: node && !past ? planRole(plan, node) : '' }
}

/** Labels belong to the accepted node; session and node IDs remain the navigation keys. */
export function workerName(worker: Session | undefined, plan?: SessionPlan, node?: Node) {
  node ??= worker?.plan && plan?.nodes.find(n => n.id === worker.plan!.nodeId && n.sessionId === worker.id)
  if (!node || !plan) return { primary: worker?.title || '', secondary: '', details: worker?.title || '', description: '', teamRole: '' }
  const goal = node.goal.split('\n').map(s => s.trim()).find(Boolean) || ''
  const workspace = node.workspaceId || node.workspace
  const crossRepo = !!workspace && plan.nodes.some(n => {
    const other = n.workspaceId || n.workspace
    return !!other && other !== workspace
  })
  const generated = worker?.planTitleAuto ?? (worker?.title === `Задание ${node.id}: ${goal}`.slice(0, 80))
  const primary = !generated && worker?.title ? worker.title : (crossRepo && node.workspace) || goal || 'Исполнитель'
  const secondary = goal && goal !== primary ? goal : ''
  const teamRole = planRole(plan, node)
  const parts = [...new Set([primary, teamRole, node.workspace, node.goal, worker?.title].filter(Boolean))]
  return { primary, secondary, details: parts.join('\n'), description: parts.slice(1).join('\n'), teamRole: teamRole === primary ? '' : teamRole }
}
