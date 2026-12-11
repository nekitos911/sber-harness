const stateNames: Record<string, string> = {
  pending: 'Ожидают', running: 'В работе', dispatching: 'Запускаются', recovering: 'Восстановление',
  verifying: 'На проверке', accepted: 'Приняты', blocked: 'Заблокированы', cancelled: 'Остановлены', failed: 'С ошибкой',
}

/** Read the persisted Harness summary at the time it was sent, independently of later plan revisions. */
export function planNotice(text: string) {
  const [first, ...lines] = text.trim().split(/\r?\n/)
  const header = /^План: принято (\d+) из (\d+)\.$/.exec(first)
  if (!header || Number(header[2]) !== lines.length) return null
  const groups = new Map<string, { state: string; label: string; reason: string; ids: string[] }>()
  let accepted = 0
  for (const line of lines) {
    const row = /^- (.+?): ([a-z_]+)(?: · (.+))?$/.exec(line)
    if (!row || !Object.hasOwn(stateNames, row[2])) return null
    const [, id, state, reason = ''] = row
    if (state === 'accepted') accepted++
    const key = state + '\n' + reason
    const group = groups.get(key)
    if (group) group.ids.push(id)
    else groups.set(key, { state, label: stateNames[state], reason, ids: [id] })
  }
  if (accepted !== Number(header[1])) return null
  return { accepted, total: lines.length, groups: [...groups.values()] }
}
