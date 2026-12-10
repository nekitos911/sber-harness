import { useState } from 'react'
import { api, errorText, tryApi } from '../../api'
import { openScreen, openSession, showPanel } from '../../store'
import { continueInNewChat } from '../../lib/sessionActions'
import type { Message, Session } from '../../types'
import { Button } from '../ui'
import { hookDiagnostic } from '../../lib/hookDiagnostic'
import { diagnosticText, errorDiagnostic } from '../../lib/errorDiagnostic'
import { HookFailureHeading } from './HookFailure'
import { ErrorDetails } from './ErrorDetails'

interface Props {
  session: Session
  summary: string
  errorMessage?: Message | null
  retryIn: number
  reviveOn: boolean
  reconnect?: () => void
  reset: () => void
  onRecoveryStart: () => void
}

export function ChatFailure({ session, summary, errorMessage, retryIn, reviveOn, reconnect, reset, onRecoveryStart }: Props) {
  const hook = errorMessage ? hookDiagnostic(errorMessage, session.launcherId) : null
  const technical = !hook && errorMessage ? errorDiagnostic(errorMessage, session.launcherId) : null
  const hideRawDiagnostics = !!hook
  const [busy, setBusy] = useState(false)
  const [log, setLog] = useState<string | null>(null)
  const [loadingLog, setLoadingLog] = useState(false)
  const url = `/sessions/${encodeURIComponent(session.id)}`
  const recovery = session.acpRecovery
  const transferred = session.continuedTo
  const working = recovery?.state === 'running'
  const exhausted = recovery?.state === 'exhausted'
  const queued = session.queued ?? 0
  const sandbox = session.sandboxBlocked && !recovery && !transferred
  const detail = recovery?.detail && !log?.includes(recovery.detail) ? recovery.detail : null

  const run = async (action: string) => {
    setBusy(true)
    try { await tryApi('POST', `${url}/${action}`, action === 'revive' && recovery?.attemptId ? { expectedAttemptId: recovery.attemptId } : undefined) }
    finally { setBusy(false) }
  }
  const loadLog = async () => {
    setLoadingLog(true)
    try {
      const result = await api<{ text: string }>('GET', `${url}/log`)
      setLog(result.text || 'Лог пуст.')
    } catch (e) {
      setLog(errorText(e))
    } finally {
      setLoadingLog(false)
    }
  }

  let title = retryIn > 0 ? 'Агент повторит запуск' : 'Ход прервался'
  let description = retryIn > 0 ? `Следующая попытка через ${retryIn} с.` : technical?.summary ?? diagnosticText(summary)
  if (recovery) {
    title = working ? 'Сверяем состояние работы' : exhausted ? 'Сверка прервалась' : 'Работа прервалась'
    const history = queued > 0 ? `История сохранена. Сообщений в очереди: ${queued}.` : 'История чата сохранена.'
    description = working ? 'Агент проверяет рабочую папку в новой сессии.'
      : exhausted ? `${history} Перед продолжением проверьте изменения.`
        : `${history} Агент сверит рабочую папку в новой сессии.`
  }
  if (transferred) {
    title = 'Работа перенесена'
    description = 'История и очередь остались в этом чате.'
  }
  if (sandbox) {
    const operation = session.sandboxFailure === 'operation'
    title = operation ? 'Команда остановилась из-за ошибки песочницы' : 'Песочница GigaCode не запустилась'
    const hardlink = /acl-object-hardlink\s*\(Win32 50\)/i.test(errorMessage?.text ?? '')
    description = [
      hardlink && 'Windows отклонила создание жёсткой ссылки (Win32 50).',
      operation ? 'Проверьте изменения и результат команды перед продолжением.' : 'Проверьте настройки перед отправкой сохранённой очереди.',
      'Режим подтверждений и изоляция сохранены.',
    ].filter(Boolean).join(' ')
  }

  return <section className="chat-failure" aria-label="Состояние работы агента">
    <div className="chat-failure-main">
      <div className="chat-failure-status" role="status">
        {hook && !recovery && !transferred && !retryIn ? <HookFailureHeading diagnostic={hook} /> : <>
          <strong>{title}</strong>
          <p>{description}</p>
          {hook && <HookFailureHeading diagnostic={hook} />}
        </>}
      </div>
      {sandbox ? <Button onClick={() => session.sandboxFailure === 'operation' ? showPanel('changes') : openScreen('settings')}>
        {session.sandboxFailure === 'operation' ? 'Проверить изменения' : 'Открыть настройки'}
      </Button> : transferred ? <Button variant="primary" onClick={() => openSession(transferred)}>Открыть продолжение</Button>
        : working ? <Button busy={busy} onClick={() => void run('stop')}>Остановить сверку</Button>
          : exhausted ? <Button variant="primary" busy={busy} onClick={() => { onRecoveryStart(); void run('revive') }}>Повторить сверку</Button>
            : recovery ? <Button variant="primary" busy={busy} onClick={() => { onRecoveryStart(); void run('revive') }}>Проверить и продолжить</Button>
              : retryIn > 0 ? <Button busy={busy} onClick={() => void run('cancel-retry')}>Отменить повтор</Button>
                : reviveOn ? <Button variant="primary" busy={busy} onClick={() => void run('revive')}>Повторить запуск</Button>
                  : <Button onClick={() => void continueInNewChat(session)}>Продолжить работу</Button>}
    </div>
    <ErrorDetails text={hook?.details ?? technical?.details ?? null} metadata={technical?.metadata} />
    <details className="chat-failure-details">
      <summary>{hideRawDiagnostics ? 'Действия' : 'Диагностика'}</summary>
      <div className="chat-failure-actions">
        {!hideRawDiagnostics && <Button size="sm" busy={loadingLog} onClick={() => void loadLog()}>{log === null ? 'Загрузить лог агента' : 'Обновить лог агента'}</Button>}
        {!transferred && (exhausted || (!recovery && (reviveOn || retryIn > 0))) && <Button size="sm" onClick={() => void continueInNewChat(session, true)}>Создать отдельное ответвление</Button>}
        {!transferred && recovery?.state === 'required' && <Button size="sm" onClick={() => showPanel('changes')}>Посмотреть изменения</Button>}
        {!transferred && !recovery && retryIn > 0 && reviveOn && <Button size="sm" busy={busy} onClick={() => void run('revive')}>Повторить сейчас</Button>}
        {!transferred && !recovery && reconnect && <Button size="sm" onClick={reconnect}>Переподключить MCP</Button>}
        {!transferred && !recovery && <Button size="sm" onClick={reset}>Новая сессия CLI</Button>}
      </div>
      {!hideRawDiagnostics && (detail || log !== null) && <pre tabIndex={0} aria-label="Диагностика агента">
        {diagnosticText([detail, log].filter(Boolean).join('\n\n'))}
      </pre>}
    </details>
  </section>
}
