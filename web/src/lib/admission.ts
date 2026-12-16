import type { ExecutionBudget, RuntimeResources, Session } from '../types'

const labels = {
  memory: 'Ждёт свободной памяти',
  memory_sample: 'Проверяем доступную память',
  provider: 'Ждёт подключения ACP · подробнее в «Ресурсах»',
  paused: 'Фоновые запуски приостановлены',
  build: 'Ждёт завершения другой сборки',
  slot: 'Достигнут лимит параллельных запусков',
}

export function withMemorySampleWaitReasons(budget?: ExecutionBudget) {
  if (!budget?.memorySampleWaits?.length) return budget
  const samples = Object.fromEntries(budget.memorySampleWaits.map(id => [id, 'memory_sample' as const]))
  return { ...budget, waitReasons: { ...samples, ...budget.waitReasons } }
}

export function admissionLabel(reason?: ExecutionBudget['waitReasons'][string], connection?: NonNullable<Session['acpConnection']>['waitReason']) {
  const wait = reason ?? (connection === 'capacity' ? 'provider' : connection)
  return wait && labels[wait] || 'В очереди на запуск'
}

const holdLabels = new Map([
  ['no_session_load', 'Нельзя восстановить сессию после выгрузки'],
  ['external_operation', 'Ожидают сверки внешней операции'],
  ['unknown_result', 'Не подтверждён итог хода'],
  ['background', 'Работает фоновая команда'],
  ['permission', 'Ждут разрешения'],
  ['answer', 'Ждут ответа'],
  ['followup', 'Ожидают продолжения'],
  ['rpc', 'Идёт обмен с агентом'],
  ['tool_call', 'Выполняется инструмент'],
  ['provider_identity', 'Требуется сверка сессии'],
  ['provider_changed', 'Изменился профиль агента'],
  ['turn', 'Ход ещё не завершён'],
])

export function acpWaitDetails(pool: RuntimeResources['acp'][number]) {
  if (!pool.waiting) return null
  const occupied = pool.occupied ?? pool.loaded
  const holds = Object.entries(pool.held ?? {}).filter(([, count]) => count > 0)
  const detail = holds.map(([why, n]) => `${holdLabels.get(why) ?? 'Защищены от выгрузки'} · ${n}`).join('. ')
  const blocked = holds.some(([reason]) => ['no_session_load', 'external_operation', 'unknown_result', 'provider_identity',
    'provider_changed', 'protected'].includes(reason))
  const action = blocked && occupied >= pool.limit && occupied < 50
    ? `Если памяти хватает, в настройках ресурсов увеличьте «Чатов в памяти» до ${occupied + 1}.`
    : 'Очередь продолжится, когда освободится подключение.'
  return { title: `ACP · ${pool.provider} · занято ${occupied} из ${pool.limit} · в очереди ${pool.waiting}`, detail, action }
}
