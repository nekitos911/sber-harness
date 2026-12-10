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
