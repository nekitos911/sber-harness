import type { Message, SkillDelivery, ToolCall } from '../types'

const delivery: Record<SkillDelivery['state'], string> = {
  inline: 'инструкция в запросе',
  partial: 'инструкция передана частично',
  native: 'запрошен вызов skill',
  reference: 'передана ссылка для чтения',
  procedure: 'предложена процедура',
  disabled: 'отключён в настройках',
  manual: 'запускается только вручную',
  scoped: 'требует конкретной роли или этапа',
  unavailable: 'инструкция недоступна',
}
const callState: Record<ToolCall['status'], string> = {
  running: 'выполняется', ok: 'вызов завершён', error: 'ошибка вызова', skipped: 'вызов пропущен',
}
const validName = (name: unknown): name is string =>
  typeof name === 'string' && /^[a-z0-9][\w.-]{0,79}(?::[a-z0-9][\w.-]{0,79})?$/i.test(name)

// Do not infer use from a mention in free text or from a loaded instruction.
export function skillActivity(messages?: Message[]) {
  const rows: { id: string; turn: number; name: string; detail: string }[] = []
  for (const msg of messages ?? []) {
    if (msg.imported) continue
    for (const event of msg.runInfo?.skillEvents ?? []) {
      if (!validName(event.name) || !Object.hasOwn(delivery, event.state)) continue
      const origin = event.source === 'profile' ? 'Профиль' : 'Выбор в чате'
      rows.push({ id: msg.id + '/' + event.source + '/' + event.name, turn: msg.turn, name: event.name,
        detail: origin + ' · ' + delivery[event.state] })
    }
    const tool = msg.tool
    if (!tool || msg.kind !== 'tool' || !tool.input || typeof tool.input !== 'object') continue
    const input = tool.input as Record<string, unknown>
    const native = tool.name === 'skill'
    if (!native && !/^(?:mcp__harness__|harness\.)?workflow_skill$/.test(tool.name)) continue
    const name = native ? input.skill ?? input.name : input.name
    if (validName(name)) rows.push({ id: msg.id, turn: msg.turn, name, detail:
      (native ? 'skill' : 'workflow_skill') + ' · ' + callState[tool.status] })
  }
  return rows
}
