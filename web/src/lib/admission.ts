import type { ExecutionBudget, Session } from '../types'

const labels = {
  memory: 'Ждёт свободной памяти',
  provider: 'Все подключения ACP заняты',
  paused: 'Фоновые запуски приостановлены',
  build: 'Ждёт завершения другой сборки',
  slot: 'Достигнут лимит параллельных запусков',
}

export function admissionLabel(reason?: ExecutionBudget['waitReasons'][string], connection?: NonNullable<Session['acpConnection']>['waitReason']) {
  const wait = reason ?? (connection === 'capacity' ? 'provider' : connection)
  return wait && labels[wait] || 'В очереди на запуск'
}
