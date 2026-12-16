import type { Message, SkillDelivery } from '../types'
import { messageSkillActivity, skillRefusals, SKILL_ACTIVITY_LIMIT, workflowReceiptTurns,
  type SkillActivityPage, type SkillActivityRow, type SkillCallState } from '../../../server/transcript-view.js'

export type { SkillActivityPage }

const delivery: Record<SkillDelivery['state'], string> = {
  inline: 'инструкция в запросе',
  partial: 'инструкция передана частично',
  native: 'предложен вызов skill',
  reference: 'передана ссылка для чтения',
  procedure: 'предложена процедура',
  disabled: 'отключён в настройках',
  manual: 'запускается только вручную',
  scoped: 'требует конкретной роли или этапа',
  unavailable: 'инструкция недоступна',
}
const callState: Record<SkillCallState, string> = {
  running: 'ожидает результата', ok: 'вызов завершён', error: 'ошибка вызова', skipped: 'вызов пропущен',
  denied: 'в вызове отказано',
}

export function skillActivity(messages: Message[] | undefined, offset = 0, sessionId?: string): SkillActivityPage {
  if (!messages?.length) return { items: [], total: 0 }
  const inSession = (msg: Message) => sessionId === undefined || msg.sessionId === sessionId
  const scoped = messages.filter(inSession)
  const refusals = skillRefusals(scoped)
  const turns = workflowReceiptTurns(scoped)
  const items = messages.flatMap((msg, index) => inSession(msg) ? messageSkillActivity(msg, offset + index, refusals) : [])
  return { items, total: items.length, ...(turns.size > 0 && { workflowReceiptTurns: [...turns] }) }
}

export function describeSkillActivity(row: SkillActivityRow) {
  if (row.kind !== 'delivery') return row.kind + ' · ' + callState[row.state]
  if (row.source === 'workflow') {
    const result = row.state === 'inline' ? 'инструкция в ответе'
      : row.state === 'partial' ? 'часть инструкции в ответе' : delivery[row.state]
    return 'workflow_skill · ' + result
  }
  const origin = row.source === 'profile' ? 'Профиль' : row.source === 'automatic' ? 'Автоподбор' : 'Выбор в чате'
  return origin + ' · ' + delivery[row.state]
}

export function skillActivityKey(row: SkillActivityRow) {
  return row.kind === 'delivery' ? [row.position, row.turn, row.source, row.name, row.state].join('/') : String(row.position)
}

export function mergeSkillActivity(history: SkillActivityPage | undefined, live: SkillActivityPage): SkillActivityPage {
  const snapshot = history?.items ?? []
  const omitted = (history?.total ?? 0) - snapshot.length
  const earliest = omitted ? snapshot[0]?.position ?? 0 : -1
  const merged = new Map(snapshot.map(row => [skillActivityKey(row), row]))
  // Several deliveries can live on one carrier. The first visible key marks
  // the cut inside that message, so do not reinsert the omitted prefix.
  const boundary = omitted && snapshot.length ? skillActivityKey(snapshot[0]) : null
  let atBoundary = false
  for (const row of live.items) {
    const key = skillActivityKey(row)
    if (key === boundary) atBoundary = true
    const previous = merged.get(key)
    // A GET may see a completed call before the matching WS frame arrives.
    if (row.state === 'running' && previous && previous.state !== 'running') continue
    if (previous?.state === 'ok' && row.state === 'denied') continue
    if (previous?.state === 'denied' && row.state !== 'ok') continue
    if (previous || row.position > earliest || row.position === earliest && atBoundary) merged.set(key, row)
  }
  const items = [...merged.values()].sort((a, b) => a.position - b.position)
  return { items: items.slice(-SKILL_ACTIVITY_LIMIT), total: omitted + items.length }
}
