import type { Session } from '../types'

type StartInfo = Pick<Session, 'transport' | 'warm' | 'turnCount' | 'externalSessionId' | 'pid'> & {
  acpConnection?: Pick<NonNullable<Session['acpConnection']>, 'state' | 'reloadReason'>
}

/** ACP enters starting on every turn. A loaded process can still be opening its session. */
export function turnStartLabel(s: StartInfo, answering = false) {
  const state = s.acpConnection?.state
  if (s.transport === 'headless') return 'Запуск агента'
  if (s.transport === 'acp' || state || s.warm !== undefined) {
    if (s.warm && (!state || state === 'loaded')) return answering ? 'Ожидание реакции агента на ответ' : 'Ожидание ответа агента'
    switch (s.acpConnection?.reloadReason) {
      case 'access': return 'Обновление доступа координатора'
      case 'directories': return 'Подключение новых папок'
      case 'settings': return 'Обновление настроек агента'
      case 'launch': return 'Применение параметров запуска'
    }
    if (answering) return 'Подключение для передачи ответа'
    if (s.externalSessionId || (s.turnCount ?? 0) > 1 || state === 'retiring') return 'Подключение к чату'
    if (s.turnCount === 1 && (state === 'reserved' || state === 'loaded' || s.pid)) return 'Запуск агента'
  } else if (s.pid) return 'Запуск агента'
  return 'Подготовка запроса'
}
