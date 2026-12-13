import type { Session } from '../types'

type StartInfo = Pick<Session, 'transport' | 'warm' | 'turnCount' | 'externalSessionId' | 'pid'> & {
  acpConnection?: Pick<NonNullable<Session['acpConnection']>, 'state'>
}

/** ACP enters starting on every turn. A loaded process can still be opening its session. */
export function turnStartLabel(s: StartInfo) {
  const state = s.acpConnection?.state
  if (s.transport === 'headless') return 'Запуск агента'
  if (s.transport === 'acp' || state || s.warm !== undefined) {
    if (s.warm && (!state || state === 'loaded')) return 'Ожидание ответа агента'
    if (s.externalSessionId || (s.turnCount ?? 0) > 1 || state === 'retiring') return 'Подключение к чату'
    if (s.turnCount === 1 && (state === 'reserved' || state === 'loaded' || s.pid)) return 'Запуск агента'
  } else if (s.pid) return 'Запуск агента'
  return 'Подготовка запроса'
}
