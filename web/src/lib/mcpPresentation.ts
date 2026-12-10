export type CatalogPolicy = {
  available?: boolean
  workerAvailable?: boolean
  chatConfigurable?: boolean
  teamConfigurable?: boolean
  reason?: string | null
}

export type McpCatalogScope = 'agent' | 'overridden' | 'application'

export function mcpCatalogRows<T extends {
  id?: string; name?: string; catalogScope?: McpCatalogScope
}>(rows: readonly T[]) {
  return rows.filter((row): row is T & { id: string; name: string } =>
    !!row.id && !!row.name && (row.catalogScope === undefined || row.catalogScope === 'agent'))
}

export function mcpAccessDisplay(
  policy: CatalogPolicy, team: boolean, chatOff: boolean, teamOff: boolean,
  editableScope: boolean, hasSettings: boolean,
) {
  const configurable = team ? policy.teamConfigurable : policy.chatConfigurable
  const effective = team ? policy.workerAvailable : policy.available
  const inheritedOff = team && (chatOff || (policy.chatConfigurable === true && policy.available === false))
  const off = team ? teamOff : chatOff
  const checked = editableScope && configurable === true && hasSettings ? !off && !inheritedOff : effective === true
  const state = inheritedOff ? 'Наследует запрет чатов'
    : configurable === false && effective !== true
      ? team && policy.available === true ? 'Ограничение роли' : 'Доступ ограничен'
      : off ? 'Переопределено'
        : effective === undefined && configurable !== true ? 'Нет данных' : 'Наследуется'
  return {
    checked, state,
    disabled: !editableScope || !hasSettings || configurable !== true || inheritedOff,
    reason: [state, !editableScope && 'Настройки проекта доступны только для просмотра', policy.reason].filter(Boolean).join('. '),
  }
}

export function mcpObservation(entry: {
  enabled?: boolean; reported?: string | null
  verified?: { state: string; checkedAt: number | null } | null
}) {
  if (entry.enabled === false) return 'Отключён'
  const cli = entry.reported?.toLowerCase()
  if (cli === 'connected') return 'Подключался при последнем запуске'
  if (cli === 'failed' || cli === 'error') return 'Ошибка подключения CLI'
  if (cli === 'disconnected') return 'CLI сообщил об отключении'
  if (entry.verified?.checkedAt && entry.verified.state === 'ready') return 'Проверен приложением'
  if (entry.verified?.checkedAt && entry.verified.state === 'unavailable') return 'Проверка приложения не прошла'
  return 'Подключение неизвестно'
}
