import type { Session, SubAgent } from '../types.ts'

export function sidebarModel(session: Pick<Session, 'kind' | 'cliModel' | 'model'>, configured?: string | null) {
  if (session.kind === 'terminal') return { id: '', source: 'Терминал' }
  const actual = session.cliModel?.trim()
  const requested = session.model?.trim()
  const fallback = configured?.trim()
  return { id: actual || requested || fallback || '', source: actual ? 'Модель' : requested ? 'Запрошенная модель' : fallback ? 'Из настроек CLI' : 'Модель неизвестна' }
}

export function standaloneRegistryAgents(items: SubAgent[], sessions: Pick<Session, 'id' | 'externalSessionId'>[]) {
  const identities = new Set(sessions.flatMap((session) => session.externalSessionId ? [session.id, session.externalSessionId] : [session.id]))
  return [...new Map(items.filter((item) => !identities.has(item.id)).map((item) => [item.id, item])).values()]
}

export function sidebarFamily(chats: Session[], legacy: Session[], teams: boolean, place?: (s: Session) => string) {
  const kids = new Map<string, Session[]>()
  if (!teams && !place) return { roots: chats, kids }
  const byId = new Map(chats.map(s => [s.id, s]))
  const leads = new Map(chats.filter(s => s.routingId && s.role === 'coordinator' && !s.parentId).map(s => [s.routingId, s]))
  const plans = new Map(chats.filter(s => s.orchestrationPlan).map(s => [s.orchestrationPlan!.id, s]))
  const childIds = new Set<string>()
  for (const s of [...chats, ...legacy.filter(s => !byId.has(s.id))]) {
    const owner = (s.parentId && byId.get(s.parentId)) || (s.plan && plans.get(s.plan.planId)) || (s.routingId && leads.get(s.routingId))
    const parent = owner && (teams || place && place(owner) === place(s)) ? owner.id : undefined
    if (!parent || parent === s.id) continue
    const siblings = kids.get(parent) ?? []
    siblings.push(s)
    kids.set(parent, siblings)
    childIds.add(s.id)
  }
  return { roots: chats.filter(s => !childIds.has(s.id)), kids }
}

// A physical copy can host members of several teams. Only durable membership identifies a group.
export function hostedTeams(rows: Session[], sessions: Session[]) {
  const leads = sessions.filter(s => s.role === 'coordinator' || s.orchestrationPlan)
  const byId = new Map(leads.map(s => [s.id, s]))
  const byPlan = new Map(leads.filter(s => s.orchestrationPlan).map(s => [s.orchestrationPlan!.id, s]))
  const byRun = new Map(leads.filter(s => s.routingId && !s.parentId).map(s => [s.routingId, s]))
  const groups = new Map<string, { owner?: Session; rows: Session[] }>()
  for (const s of rows) {
    const owner = (s.parentId && byId.get(s.parentId)) || (s.plan && byPlan.get(s.plan.planId)) || (s.routingId && byRun.get(s.routingId)) || undefined
    const leader = owner && owner.id !== s.id ? owner : undefined
    const key = leader ? 'team:' + leader.id : 'chat:' + s.id
    const group = groups.get(key) ?? { owner: leader, rows: [] }
    group.rows.push(s)
    groups.set(key, group)
  }
  return [...groups.values()]
}
