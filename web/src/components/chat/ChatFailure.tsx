import { useRef, useState } from 'react'
import { api, ApiError, errorText } from '../../api'
import { openScreen, openSession, setState, showPanel, toast, upsertSession } from '../../store'
import { useCountdown } from '../../lib/live'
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
  reviveOn: boolean
  reconnect?: () => void
  reset: () => void
  onRecoveryStart: () => void
}

export function ChatFailure({ session, summary, errorMessage, reviveOn, reconnect, reset, onRecoveryStart }: Props) {
  const hook = errorMessage ? hookDiagnostic(errorMessage, session.launcherId) : null
  const technical = !hook && errorMessage ? errorDiagnostic(errorMessage, session.launcherId) : null
  const hideRawDiagnostics = !!hook
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [reviewed, setReviewed] = useState<string>()
  const submitting = useRef(false)
  const retryAt = session.startRetryAt ?? session.revive?.due
  const retryIn = useCountdown(retryAt)
  const [log, setLog] = useState<string | null>(null)
  const [loadingLog, setLoadingLog] = useState(false)
  const url = `/sessions/${encodeURIComponent(session.id)}`
  const recovery = session.acpRecovery
  const transferred = session.continuedTo
  const interrupted = session.interrupted
  const unknown = interrupted?.reason === 'unknown_result'
  const reconciliation = session.startBlocked === 'reconciliation'
  const checking = session.status === 'running' || session.turnClosing || session.executionQueued
  const inspectionQueued = session.queue?.some(q => q.recoveryReadOnly)
  const working = recovery?.state === 'running'
  const exhausted = recovery?.state === 'exhausted'
  const queued = session.queued ?? 0
  const sandbox = session.sandboxBlocked && !recovery && !transferred
  const detail = recovery?.detail && !log?.includes(recovery.detail) ? recovery.detail : null

  const run = async (action: 'revive' | 'cancel-retry' | 'stop' | 'resume' | 'dismiss' | 'confirm') => {
    if (submitting.current) return
    submitting.current = true
    setBusy(true)
    setFeedback('')
    try {
      const expected = action === 'revive' && recovery?.attemptId ? { expectedAttemptId: recovery.attemptId } : undefined
      if (action === 'confirm') {
        if (!reviewed || reviewed !== session.reconciliationRevision) return
        const current = await api<Session>('POST', '/recovery/confirm', { sessionId: session.id, revision: reviewed, confirmed: true })
        setState(s => ({ sessions: upsertSession(s.sessions, current) }))
        setReviewed(undefined)
        toast(queued ? 'Сверка подтверждена. Очередь передана на запуск.' : 'Сверка подтверждена. Можно отправить новое сообщение.', 'ok')
      } else if (action === 'resume' || action === 'dismiss') {
        const response = await api<{ resumed?: string[]; dismissed?: string[] }>('POST', '/recovery/' + action, { sessionIds: [session.id] }, { timeoutMs: 12000 })
        const accepted = action === 'resume' ? response.resumed : response.dismissed
        if (!accepted?.length) throw new Error('Состояние изменилось или действие сейчас недоступно.')
        if (action === 'resume') toast(unknown ? 'Агент получил запрос на проверку' : 'Запрос продолжения принят', 'ok')
      } else if (action === 'revive') {
        const response = await api<{ queued?: boolean; attemptId?: string }>('POST', url + '/revive', expected, { timeoutMs: 12000 })
        if (response.queued === true) {
          if (recovery) onRecoveryStart()
          toast('Запуск поставлен в очередь', 'ok')
        } else {
          const state = await api<{ sessions: Session[] }>('GET', '/state', undefined, { timeoutMs: 5000 })
          const current = state.sessions.find((s) => s.id === session.id)
          if (current) setState((s) => ({ sessions: upsertSession(s.sessions, current) }))
          if (current?.acpRecovery?.state === 'running') onRecoveryStart()
          else if (current?.status !== 'running' && !current?.executionQueued && !response.attemptId) {
            throw new Error('Сервер не подтвердил запуск.')
          }
        }
      } else {
        const response = await api<Session>('POST', url + '/' + action, undefined, { timeoutMs: 12000 })
        if (!response?.id) throw new Error('Сервер не подтвердил изменение состояния.')
        setState((s) => ({ sessions: upsertSession(s.sessions, response) }))
        if (action === 'cancel-retry' && (response.startRetryAt || response.revive?.due)) throw new Error('Повтор ещё запланирован.')
      }
    } catch (e) {
      if (e instanceof ApiError && e.responseLost) {
        const state = await api<{ sessions: Session[] }>('GET', '/state', undefined, { timeoutMs: 5000 }).catch(() => undefined)
        const current = state?.sessions.find((s) => s.id === session.id)
        if (current) setState((s) => ({ sessions: upsertSession(s.sessions, current) }))
        setFeedback('Ответ сервера потерян. Проверьте текущее состояние перед повтором.')
      } else setFeedback(errorText(e))
    } finally { submitting.current = false; setBusy(false) }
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

  let title = retryAt ? session.startRetryReason === 'settings_busy' ? 'Временная блокировка настроек' : 'Ожидается повтор запуска' : session.revive?.gaveUp ? 'Попытки запуска исчерпаны' : 'Ход прервался'
  const attempt = session.startRetryCount !== undefined && session.startRetryLimit
    ? `${session.startRetryCount + 1}/${session.startRetryLimit}` : null
  let description = retryAt ? [retryIn ? `Повтор через ${retryIn} с` : 'Ожидает запуска', attempt].filter(Boolean).join(' · ')
    : technical?.summary ?? diagnosticText(summary)
  if (interrupted && !retryAt) {
    title = unknown ? 'Результат операции требует сверки' : 'Ход был прерван'
    description = unknown ? 'Агент проверит рабочую папку в режиме чтения. Сверьте результат внешних действий в сервисе, где они выполнялись.'
      : queued ? `Сохранено сообщений в очереди: ${queued}.` : 'История сохранена.'
  }
  if (reconciliation && !recovery) {
    if (checking) {
      title = 'Агент проверит результат без изменения файлов'
      description = 'Отчёт появится в этом чате. Новые сообщения останутся в очереди.'
    } else if (inspectionQueued) {
      title = 'Проверка осталась в очереди'
      description = 'Запустите сохранённую проверку. Остальные сообщения дождутся вашего подтверждения.'
    } else {
      title = session.status === 'error' ? 'Проверка агента не завершилась' : 'Подтвердите результат проверки'
      const next = queued ? `После подтверждения будут отправлены сообщения из очереди: ${queued}.` : 'После подтверждения можно отправить новое сообщение.'
      description = `Проверьте изменения файлов и результат операции во внешнем сервисе. ${next}`
    }
  }
  if (recovery) {
    title = working ? 'Сверяем состояние работы' : exhausted ? 'Сверка прервалась' : 'Работа прервалась'
    const history = queued > 0 ? `История сохранена. Сообщений в очереди: ${queued}.` : 'История чата сохранена.'
    description = working ? 'Агент проверяет рабочую папку в новой сессии.'
      : exhausted ? `${history} Проверьте файлы в Git и результат внешней операции. Затем повторите сверку.`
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
        {hook && !recovery && !transferred && !retryAt && !interrupted && !reconciliation ? <HookFailureHeading diagnostic={hook} /> : <>
          <strong>{title}</strong>
          <p>{description}</p>
          {hook && <HookFailureHeading diagnostic={hook} />}
        </>}
      </div>
      {sandbox ? <Button onClick={() => session.sandboxFailure === 'operation' ? showPanel('changes') : openScreen('settings')}>
        {session.sandboxFailure === 'operation' ? 'Проверить изменения' : 'Открыть настройки'}
      </Button> : transferred ? <Button variant="primary" onClick={() => openSession(transferred)}>Открыть продолжение</Button>
        : working ? <Button busy={busy} onClick={() => void run('stop')}>Остановить сверку</Button>
          : exhausted ? <Button variant="primary" busy={busy} onClick={() => void run('revive')}>Повторить сверку</Button>
            : recovery ? <Button variant="primary" busy={busy} onClick={() => void run('revive')}>Проверить и продолжить</Button>
              : retryAt ? <Button busy={busy} onClick={() => void run('cancel-retry')}>Отменить повтор</Button>
                : interrupted && (!reconciliation || unknown) ? <>
                  <Button variant="primary" busy={busy} disabled={!!session.waitingFor || !!session.openQuestionCount}
                    onClick={() => void run('resume')}>{unknown ? 'Проверить результат' : 'Продолжить работу'}</Button>
                  {!unknown && <Button disabled={busy} onClick={() => void run('dismiss')}>Скрыть уведомление</Button>}
                </> : reconciliation ? <>
                  <Button onClick={() => showPanel('changes')}>Открыть изменения Git</Button>
                  {checking ? session.status === 'running' && <Button busy={busy} onClick={() => void run('stop')}>Остановить сверку</Button>
                    : inspectionQueued ? <Button busy={busy} onClick={() => void run('resume')}>Запустить сохранённую проверку</Button> : <>
                      <label><input type="checkbox" checked={!!reviewed && reviewed === session.reconciliationRevision}
                        onChange={e => setReviewed(e.target.checked ? session.reconciliationRevision : undefined)} /> Я проверил результат операции</label>
                      <Button variant="primary" busy={busy} disabled={!reviewed || reviewed !== session.reconciliationRevision}
                        onClick={() => void run('confirm')}>{queued ? 'Продолжить с очередью' : 'Завершить сверку'}</Button>
                    </>}
                </>
                  : reviveOn ? <Button variant="primary" busy={busy} onClick={() => void run('revive')}>Повторить запуск</Button>
                    : <Button onClick={() => void continueInNewChat(session)}>Продолжить работу</Button>}
    </div>
    {feedback && <p className="field-error" role="status">{feedback}</p>}
    <ErrorDetails text={hook?.details ?? technical?.details ?? null} metadata={technical?.metadata} />
    <details className="chat-failure-details">
      <summary>{hideRawDiagnostics ? 'Действия' : 'Диагностика'}</summary>
      <div className="chat-failure-actions">
        {!hideRawDiagnostics && <Button size="sm" busy={loadingLog} onClick={() => void loadLog()}>{log === null ? 'Загрузить лог агента' : 'Обновить лог агента'}</Button>}
        {!transferred && !interrupted && !reconciliation && exhausted && <Button size="sm" onClick={() => void continueInNewChat(session, true)}>Создать отдельное ответвление</Button>}
        {!transferred && recovery?.state === 'required' && <Button size="sm" onClick={() => showPanel('changes')}>Открыть изменения Git</Button>}
        {!transferred && !interrupted && !reconciliation && !recovery && !!retryAt && reviveOn && <Button size="sm" busy={busy} onClick={() => void run('revive')}>Повторить сейчас</Button>}
        {!transferred && !interrupted && !reconciliation && !recovery && !retryAt && reconnect && <Button size="sm" onClick={reconnect}>Переподключить MCP</Button>}
        {!transferred && !interrupted && !reconciliation && !recovery && !retryAt && <Button size="sm" onClick={reset}>Новая сессия CLI</Button>}
      </div>
      {!hideRawDiagnostics && (detail || log !== null) && <pre tabIndex={0} aria-label="Диагностика агента">
        {diagnosticText([detail, log].filter(Boolean).join('\n\n'))}
      </pre>}
    </details>
  </section>
}
