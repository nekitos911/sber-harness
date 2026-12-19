import { useRef, useState } from 'react'
import { Check, ChevronRight, CircleAlert, CirclePause, GitCompareArrows, GitPullRequest, LoaderCircle, RotateCcw } from 'lucide-react'
import { api, ApiError, errorText } from '../../api'
import { openScreen, openSession, setState, showPanel, toast, upsertSession, useStore } from '../../store'
import { useCountdown } from '../../lib/live'
import { needsPullReview, reconnectLabel } from '../../lib/sessionState'
import { continueInNewChat, NEW_CLI_SESSION_TIP } from '../../lib/sessionActions'
import type { Message, Session } from '../../types'
import { Button } from '../ui'
import { hookDiagnostic } from '../../lib/hookDiagnostic'
import { diagnosticText, errorDiagnostic } from '../../lib/errorDiagnostic'
import { HookFailureHeading } from './HookFailure'
import { ErrorDetails } from './ErrorDetails'
import { compressionDetail } from './contextCompaction'
import { TurnPulls } from './TurnPulls'

interface Props {
  session: Session
  active?: boolean
  summary: string
  errorMessage?: Message | null
  reviveOn: boolean
  reconnect?: () => void
  reset: () => void
  onRecoveryStart: () => void
}

export function recoveryInHistory(session: Session) {
  const recovery = session.acpRecovery
  return !!recovery && !session.continuedTo && session.startBlocked !== 'reconciliation' &&
    (recovery.contextTooLarge === true || recovery.reason === 'compression_failed' ||
      recovery.state === 'running' && (recovery.backgroundInspection ?? recovery.idleTimeout) === true)
}

export function RecoveryCompletion({ message }: { message: Message }) {
  const info = message.recoveryInfo
  if (info?.status !== 'completed') return null
  const cause = info.cause && {
    compression: 'Сжатие контекста прервалось.',
    connection: 'Связь с GigaCode прервалась.',
    idle: 'GigaCode перестал отвечать во время хода.',
  }[info.cause]
  return <div className="msg-wrap" data-mid={message.id}>
    <details className="chat-review-strip chat-recovery-completion">
      <summary className="chat-review-toggle"><Check aria-hidden />Контекст восстановлен<ChevronRight aria-hidden /></summary>
      <div className="chat-review-details">
        {cause && <p>{cause}</p>}
        <p>{info.confirmationRequired ? 'Проверьте результат действий перед продолжением.'
          : info.continued ? 'Агент продолжил с сохранённого состояния.' : 'Сессия восстановлена в этом чате.'}</p>
      </div>
    </details>
  </div>
}

export function ChatFailure({ session, active, summary, errorMessage, reviveOn, reconnect, reset, onRecoveryStart }: Props) {
  const hook = errorMessage ? hookDiagnostic(errorMessage, session.launcherId) : null
  const technical = !hook && errorMessage ? errorDiagnostic(errorMessage, session.launcherId) : null
  const hideRawDiagnostics = !!hook
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [reviewed, setReviewed] = useState<string>()
  const submitting = useRef(false)
  const retryAt = session.startRetryAt ?? session.revive?.due
  const retryIn = useCountdown(retryAt)
  const reviveLimit = useStore(state => state.settings?.session?.revive?.attempts)
  const waitReason = useStore(state => state.executionBudget?.waitReasons?.[session.id])
  const providerDelay = useCountdown(session.startRetryNotBefore)
  const [log, setLog] = useState<string | null>(null)
  const [loadingLog, setLoadingLog] = useState(false)
  const [showReview, setShowReview] = useState(false)
  const url = `/sessions/${encodeURIComponent(session.id)}`
  const recovery = session.acpRecovery
  const transferred = session.continuedTo
  const interrupted = session.interrupted
  const unknown = interrupted?.reason === 'unknown_result'
  const unknownPr = needsPullReview(session)
  const reconciliation = session.startBlocked === 'reconciliation'
  const checking = session.status === 'running' || session.turnClosing || session.executionQueued
  const inspectionQueued = session.queue?.some(q => q.recoveryReadOnly)
  const stoppedRecovery = !!recovery?.cancelled && !session.stopping
  const working = recovery?.state === 'running' && !stoppedRecovery
  const exhausted = recovery?.state === 'exhausted'
  const compression = recovery && session.lastCompression?.turn === recovery.turn && session.lastCompression.state === 'failed'
    ? compressionDetail(session.lastCompression) : null
  const workingTitle = session.stopping ? 'Останавливаем сверку'
    : session.acpConnection?.reconnect ? reconnectLabel(session)
    : waitReason === 'memory_sample' ? 'Проверяем доступную память для сверки'
    : waitReason === 'memory' || session.acpConnection?.waitReason === 'memory' ? 'Сверка ждёт свободной памяти'
      : waitReason || session.executionQueued || session.startWait || session.acpConnection?.waiting ? 'Сверка в очереди'
        : session.waitingFor === 'auth' ? 'Для сверки нужен вход'
          : session.waitingFor === 'permission' ? 'Сверка ждёт разрешения'
            : session.waitingFor === 'answer' ? 'Сверка ждёт ответа'
              : session.status !== 'running' || session.phase === 'starting' || recovery?.stage === 'preparing'
                ? 'Подготовка сверки' : 'Идёт сверка хода'
  const queued = session.queued ?? 0
  const sandbox = session.sandboxBlocked && !recovery && !transferred
  const detail = recovery?.detail && !log?.includes(recovery.detail) ? recovery.detail : null

  const run = async (action: 'revive' | 'cancel-retry' | 'stop' | 'resume' | 'dismiss' | 'confirm' | 'confirm-push') => {
    if (submitting.current) return
    submitting.current = true
    setBusy(true)
    setFeedback('')
    try {
      const expected = action === 'revive' && recovery?.attemptId ? { expectedAttemptId: recovery.attemptId } : retryAt ? { expectedRetryAt: retryAt } : undefined
      if (action === 'confirm' || action === 'confirm-push') {
        const pushOnly = action === 'confirm-push'
        if (!reviewed || reviewed !== (pushOnly ? session.pushReviewRevision : session.reconciliationRevision)) return
        const current = await api<Session>('POST', '/recovery/confirm', { sessionId: session.id, revision: reviewed, confirmed: true,
          ...(pushOnly ? { pushOnly: true } : { continueWork: !queued && !session.plan && !session.parentId }) })
        setState(s => ({ sessions: upsertSession(s.sessions, current) }))
        setReviewed(undefined)
        toast(current.queued || current.status === 'running' ? 'Работа продолжается в этом чате.' : 'Результат подтверждён.', 'ok')
      } else if (action === 'resume' || action === 'dismiss') {
        const response = await api<{ resumed?: string[]; dismissed?: string[] }>('POST', '/recovery/' + action, { sessionIds: [session.id] }, { timeoutMs: 12000 })
        const accepted = action === 'resume' ? response.resumed : response.dismissed
        if (!accepted?.length) throw new Error('Состояние изменилось или действие сейчас недоступно.')
        if (action === 'resume') toast('Запрос продолжения принят', 'ok')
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

  if (retryAt && !recovery && !sandbox && !transferred && !interrupted && !reconciliation && !hook) {
    const count = session.startRetryAt ? session.startRetryCount : session.revive?.count
    const limit = session.startRetryAt ? (session.startRetryLimit ?? 1) - 1 : reviveLimit
    const status = providerDelay ? 'Сервер занят' : session.startRetryReason === 'settings_busy' ? 'Настройки заняты' : 'Повтор запуска'
    return <section className="chat-retry" aria-label="Автоматический повтор">
      <div className="row">
        <LoaderCircle className="spinner" aria-hidden />
        <span role="status">{status}{count ? ` · ${count}${limit && limit >= count ? '/' + limit : ''}` : ''}</span>
        <span className="num">{retryIn > 0 ? `через ${retryIn} с` : 'запускаем…'}</span>
        <Button size="sm" variant="ghost" busy={busy} onClick={() => void run('cancel-retry')}>Отменить повтор</Button>
      </div>
      {feedback && <span role="alert">{feedback}</span>}
      <details>
        <summary>Подробности</summary>
        <p>{technical?.summary ?? diagnosticText(summary)}</p>
        {reviveOn && !providerDelay && <Button size="sm" disabled={busy} onClick={() => void run('revive')}>Повторить сейчас</Button>}
        <Button size="sm" variant="ghost" busy={loadingLog} onClick={() => void loadLog()}>Загрузить лог агента</Button>
        {log && <pre tabIndex={0}>{diagnosticText(log)}</pre>}
      </details>
    </section>
  }
  if (recovery && recoveryInHistory(session)) {
    const needsRetry = exhausted || stoppedRecovery
    const detailsId = 'background-inspection-' + session.id
    const status = working ? workingTitle : stoppedRecovery ? 'Сверка остановлена'
      : exhausted ? 'Не удалось завершить сверку' : 'Сжатие контекста не завершилось'
    return <section className="chat-review-strip chat-background-inspection" aria-label="Состояние сверки">
      <div className="chat-review-row">
        <span className="chat-inspection-status" role="status"><RotateCcw aria-hidden />{status}</span>
        <div className="chat-inspection-actions">
          <Button size="sm" variant="ghost" busy={busy} disabled={session.stopping} data-recovery-action
            onClick={() => void run(working ? 'stop' : 'revive')}>
            {working ? 'Остановить сверку' : needsRetry ? 'Повторить сверку' : 'Восстановить сессию'}
          </Button>
          <button type="button" className="chat-review-toggle chat-recovery-disclosure" aria-expanded={showReview}
            aria-controls={detailsId} onClick={() => setShowReview(!showReview)}>Диагностика<ChevronRight aria-hidden /></button>
        </div>
      </div>
      <div className="chat-review-details" id={detailsId} hidden={!showReview}>
        <p>{needsRetry ? 'Результат не подтверждён. Сверьте изменения перед продолжением.'
          : recovery.contextTooLarge || recovery.reason === 'compression_failed' ? 'Сжатие контекста не завершилось.'
          : recovery.idleTimeout ? 'GigaCode перестал отвечать во время хода.' : 'Завершение хода не подтверждено.'}</p>
        {compression && <p>{compression}</p>}
        <p>Сверка проверяет выполненные действия без повторной отправки задания.</p>
        {queued > 0 && <p>Сообщений в очереди: {queued}.</p>}
        {!working && detail && <pre tabIndex={0}>{diagnosticText(detail)}</pre>}
        {!working && <div className="row">
          <Button size="sm" onClick={() => showPanel('changes')}>Открыть изменения Git</Button>
          {exhausted && <Button size="sm" onClick={() => void continueInNewChat(session, true)}>Создать отдельное ответвление</Button>}
        </div>}
      </div>
      {unknownPr && <TurnPulls session={session} active={active} />}
      {feedback && <span role="alert">{diagnosticText(feedback)}</span>}
    </section>
  }
  const checkTurn = (recovery?.state === 'required' && recovery.reason === 'unknown_delivery' || exhausted || stoppedRecovery) &&
    !recovery.contextTooLarge && !checking && !interrupted
  if ((checkTurn || unknownPr && !recovery) && !reconciliation && !retryAt && !sandbox && !transferred && !hook) {
    const detailsId = 'action-check-' + session.id
    const Icon = checkTurn ? RotateCcw : GitPullRequest
    return <section className="chat-review-strip" aria-label={checkTurn ? 'Сверка хода' : 'Сверка PR'}>
      <div className="chat-review-row">
        <button type="button" className="chat-review-toggle" aria-expanded={showReview}
          aria-controls={detailsId} onClick={() => setShowReview(!showReview)}>
          <Icon aria-hidden /><span>{stoppedRecovery ? 'Сверка остановлена' : exhausted ? 'Сверка прервалась' : checkTurn ? 'Ход прервался' : 'Нужно сверить PR'}
            {checkTurn && queued > 0 && ` · в очереди ${queued}`}</span><ChevronRight aria-hidden />
        </button>
        {checkTurn
          ? <Button size="sm" variant="ghost" busy={busy} onClick={() => void run('revive')}
            tip="Проверить выполненные действия без повторной отправки задания">{exhausted || stoppedRecovery ? 'Повторить сверку' : 'Сверить ход'}</Button>
          : null}
      </div>
      <div className="chat-review-details" id={detailsId} hidden={!showReview}>
        {checkTurn ? <>
          <p>{exhausted || stoppedRecovery ? 'Результат не подтверждён. Проверьте изменения в Git и результат внешней операции. Затем можно повторить сверку.'
            : 'GigaCode не подтвердил завершение хода. Агент сверит рабочую папку в новой сессии, не повторяя исходное задание.'}</p>
          {session.openQuestionCount ? <p>Ответить на вопрос можно после сверки.</p> : null}
          {queued > 0 && <p>Сохранено сообщений в очереди: {queued}.</p>}
        </> : <p>PR мог открыться. Обновите список открытых PR и сверьте обе ветки. Повторять запрос на создание не нужно.</p>}
        {interrupted?.lastActivity && <div className="recovery-last">{diagnosticText(interrupted.lastActivity)}</div>}
        {detail && <div className="recovery-last">{diagnosticText(detail)}</div>}
        <div className="row">
          {checkTurn
            ? <Button size="sm" onClick={() => showPanel('changes')}>Открыть изменения Git</Button>
            : <Button size="sm" busy={busy} disabled={!!session.waitingFor || !!session.openQuestionCount}
              onClick={() => void run('resume')}>Сверить через агента</Button>}
          {exhausted && <Button size="sm" onClick={() => void continueInNewChat(session, true)}>Создать отдельное ответвление</Button>}
          <Button size="sm" variant="ghost" busy={loadingLog} onClick={() => void loadLog()}>
            {log === null ? 'Загрузить лог агента' : 'Обновить лог агента'}
          </Button>
        </div>
        {log && <pre tabIndex={0}>{diagnosticText(log)}</pre>}
      </div>
      {unknownPr && <TurnPulls session={session} active={active} />}
      {feedback && <span role="status">{feedback}</span>}
    </section>
  }
  if (reconciliation && !checking && !inspectionQueued && !unknown && !recovery && !sandbox && !transferred && !retryAt) {
    const accepted = !!reviewed && reviewed === session.reconciliationRevision
    const action = queued ? 'Продолжить с очередью' : session.plan || session.parentId ? 'Подтвердить' : 'Продолжить'
    const title = session.status === 'error' ? 'Проверка не завершилась' : 'Проверьте результат'
    const next = queued ? 'После подтверждения агент получит сообщения из очереди (' + queued + ').'
      : session.plan || session.parentId ? 'Подтверждение относится к этому шагу.' : 'Агент продолжит с места остановки.'
    return <section className="chat-confirm-result" aria-label="Подтверждение результата проверки">
      <div className="confirm-result-head">
        <CirclePause aria-hidden />
        <strong role="status">{title}</strong>
        <Button size="sm" variant="ghost" onClick={() => showPanel('changes')}>
          <GitCompareArrows aria-hidden />Изменения Git
        </Button>
      </div>
      <p>Сверьте отчёт выше. Если агент отправлял изменения, проверьте их на сервере. {next}</p>
      {unknownPr && <TurnPulls session={session} active={active} />}
      {hook && <HookFailureHeading diagnostic={hook} />}
      <div className="confirm-result-actions">
        <label><input type="checkbox" checked={accepted} disabled={busy || !session.reconciliationRevision}
          onChange={event => setReviewed(event.target.checked ? session.reconciliationRevision : undefined)} />
          Я проверил результат
        </label>
        <Button size="sm" variant="primary" busy={busy} disabled={!accepted} onClick={() => void run('confirm')}>{action}</Button>
      </div>
      {feedback && <p className="field-error" role="status">{feedback}</p>}
      {!hideRawDiagnostics && <details>
        <summary><ChevronRight aria-hidden />Диагностика</summary>
        <div className="confirm-result-log">
          {(technical?.summary || interrupted?.lastActivity) && <p>{technical?.summary ?? diagnosticText(interrupted?.lastActivity ?? '')}</p>}
          <ErrorDetails text={technical?.details ?? null} metadata={technical?.metadata} source={technical?.source} />
          <Button size="sm" variant="ghost" busy={loadingLog} onClick={() => void loadLog()}>
            {log === null ? 'Загрузить лог агента' : 'Обновить лог агента'}
          </Button>
          {log !== null && <pre tabIndex={0} aria-label="Диагностика агента">{diagnosticText(log)}</pre>}
        </div>
      </details>}
    </section>
  }
  let title = retryAt ? session.startRetryReason === 'settings_busy' ? 'Временная блокировка настроек' : 'Ожидается повтор запуска' : session.revive?.gaveUp ? 'Попытки запуска исчерпаны' : 'Ход прервался'
  const attempt = session.startRetryCount !== undefined && session.startRetryLimit
    ? `${session.startRetryCount + 1}/${session.startRetryLimit}` : null
  let description = retryAt ? [retryIn ? `Повтор через ${retryIn} с` : 'Ожидает запуска', attempt].filter(Boolean).join(' · ')
    : technical?.summary ?? diagnosticText(summary)
  if (interrupted && !retryAt) {
    const operation = interrupted.lastActivity?.split(/\s/, 1)[0]
    const knownTool = operation && /^[A-Za-z0-9._-]{1,80}$/.test(operation) ? operation : null
    const question = knownTool === 'harness.ask' || knownTool === 'mcp__harness__ask'
    title = question ? 'Чат прервался на вопросе' : unknown ? 'Результат действия неизвестен' : 'Работа прервалась'
    description = unknown ? 'Агент восстановит контекст. Если результат операции неизвестен, он попросит подтверждение перед продолжением.'
      : queued ? `Сохранено сообщений в очереди: ${queued}.` : 'История сохранена.'
    if (unknown && session.pushReviewRevision) {
      title = 'Повторный push завершился с кодом 0'
      description = 'Сверьте коммит на сервере. Подтверждение закроет предупреждение без запуска агента и повторной отправки.'
    }
  }
  if (reconciliation && !recovery) {
    if (checking) {
      title = 'Восстанавливаем контекст'
      description = 'Отчёт появится в этом чате. Новые сообщения останутся в очереди.'
    } else if (inspectionQueued) {
      title = 'Проверка осталась в очереди'
      description = 'Запустите сохранённую проверку. Остальные сообщения сохранятся в очереди.'
    } else {
      title = session.status === 'error' ? 'Проверка агента не завершилась' : 'Подтвердите результат проверки'
      const next = queued ? `После подтверждения будут отправлены сообщения из очереди: ${queued}.` : session.plan || session.parentId ? 'После подтверждения можно продолжить работу.' : 'Агент продолжит с места остановки.'
      description = `Проверьте отчёт выше. Если агент отправлял изменения, убедитесь, что они дошли. ${next}`
    }
  }
  if (recovery) {
    const unconfirmed = recovery.reason === 'unknown_delivery'
    title = working ? workingTitle : stoppedRecovery ? 'Сверка остановлена' : exhausted ? 'Не удалось завершить сверку'
      : recovery.contextTooLarge ? 'GigaCode не смог сжать историю чата'
        : unconfirmed ? 'GigaCode не подтвердил завершение хода' : 'Сессия GigaCode прервалась'
    const history = queued > 0 ? `История сохранена. Сообщений в очереди: ${queued}.` : 'История чата сохранена.'
    description = working ? 'Исходное задание повторно не отправляется.'
      : exhausted || stoppedRecovery ? `${history} Результат не подтверждён. Проверьте изменения и при необходимости повторите сверку.`
        : recovery.contextTooLarge ? `${history} ${compression ? compression + '. ' : ''}Восстановите сессию в этом чате, чтобы сверить результат без повторной отправки задания.`
          : unconfirmed ? `${history} Часть действий могла выполниться. При восстановлении агент сначала сверит результаты в этом чате без повторного запуска задания.`
            : `${history} GigaCode откроет новую сессию в этом же чате и проверит, что уже сделано.`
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

  const launch = !recovery && !sandbox && !transferred && !interrupted && !reconciliation && !retryAt
  const denied = launch && (errorMessage?.errorCode === 'ACCESS_DENIED' || errorMessage?.errorCode === 'ELEVATION_REQUIRED')
  const missing = launch &&
    (errorMessage?.errorCode === 'AGENT_EXECUTABLE_NOT_FOUND' || technical?.summary === 'GigaCode не найден')
  if (denied) {
    const elevation = errorMessage?.errorCode === 'ELEVATION_REQUIRED'
    title = elevation ? 'Для запуска агента нужны права администратора' : 'Нет доступа к программе агента или рабочей папке'
    description = [queued ? 'Сообщение сохранено в очереди.' : '', elevation
      ? 'Автоматическое повышение прав отключено. Обратитесь к администратору.'
      : 'Проверьте доступ к папке и право запуска программы.'].filter(Boolean).join(' ')
  } else if (missing) {
    title = session.launcherId === 'gigacode' ? 'GigaCode не найден' : 'Не найдена программа агента'
    description = queued ? 'Сообщение в очереди. Укажите путь к программе и повторите запуск.' : 'Укажите путь к программе и повторите запуск.'
  }
  const stopped = session.status === 'stopped' && unknown && !recovery && !retryAt && !sandbox &&
    !transferred && !reconciliation && !unknownPr && !session.pushReviewRevision
  if (stopped) {
    title = 'Итог команды не подтверждён'
    description = 'Работу остановили во время вызова. Перед повтором сверьте результат.'
  }
  return <section className="chat-failure" data-stopped={stopped || undefined} aria-label="Состояние работы агента">
    <div className="chat-failure-main">
      <div className="chat-failure-status" role="status">
        {stopped ? <CirclePause aria-hidden /> : working || retryAt ? <RotateCcw aria-hidden /> : <CircleAlert aria-hidden />}
        <div>
        {hook && !recovery && !transferred && !retryAt && !interrupted && !reconciliation ? <HookFailureHeading diagnostic={hook} /> : <>
          <strong>{title}</strong>
          <p>{description}</p>
          {hook && <HookFailureHeading diagnostic={hook} />}
        </>}
        </div>
      </div>
      <div className="recovery-controls">
      {(missing || denied) && <Button onClick={() => {
        setState({ settingsCategory: session.launcherId === 'gigacode' ? 'Агенты' : 'Диагностика' })
        openScreen('settings')
      }}>{denied ? 'Проверить настройки' : session.launcherId === 'gigacode' ? 'Указать путь к GigaCode' : 'Настроить агента'}</Button>}
      {sandbox ? <Button onClick={() => session.sandboxFailure === 'operation' ? showPanel('changes') : openScreen('settings')}>
        {session.sandboxFailure === 'operation' ? 'Проверить изменения' : 'Открыть настройки'}
      </Button> : transferred ? <Button variant="primary" onClick={() => openSession(transferred)}>Открыть продолжение</Button>
        : working ? <Button busy={busy} disabled={session.stopping} onClick={() => void run('stop')}>Остановить проверку</Button>
          : exhausted || stoppedRecovery ? <Button variant="primary" busy={busy} onClick={() => void run('revive')}>Повторить сверку</Button>
            : recovery ? <Button variant="primary" busy={busy} onClick={() => void run('revive')}>Восстановить сессию</Button>
              : retryAt ? <>
                  {providerDelay <= 0 && <Button variant="primary" busy={busy} onClick={() => void run('revive')}>Повторить сейчас</Button>}
                  <Button busy={busy} onClick={() => void run('cancel-retry')}>Отменить повтор</Button>
                </>
                : interrupted && (!reconciliation || unknown) ? <>
                  {unknown && session.pushReviewRevision && <>
                    <label><input type="checkbox" checked={reviewed === session.pushReviewRevision}
                      onChange={e => setReviewed(e.target.checked ? session.pushReviewRevision : undefined)} /> Я сверил коммит на сервере</label>
                    <Button variant="primary" busy={busy} disabled={reviewed !== session.pushReviewRevision}
                      onClick={() => void run('confirm-push')}>Подтвердить без запуска</Button>
                  </>}
                  <Button variant={session.pushReviewRevision ? 'ghost' : 'primary'} busy={busy} disabled={!!session.waitingFor || !!session.openQuestionCount}
                    onClick={() => void run('resume')}>{session.pushReviewRevision ? 'Сверить через агента' : 'Продолжить работу'}</Button>
                  {!unknown && <Button disabled={busy} onClick={() => void run('dismiss')}>Скрыть уведомление</Button>}
                </> : reconciliation ? <>
                  <Button onClick={() => showPanel('changes')}>Открыть изменения Git</Button>
                  {checking ? session.status === 'running' && <Button busy={busy} onClick={() => void run('stop')}>Остановить проверку</Button>
                    : inspectionQueued && <Button busy={busy} onClick={() => void run('resume')}>Запустить сохранённую проверку</Button>}
                </>
                  : reviveOn ? <Button variant="primary" busy={busy} onClick={() => void run('revive')}>Повторить запуск</Button>
                    : <Button onClick={() => void continueInNewChat(session)}>Продолжить работу</Button>}
      </div>
    </div>
    {feedback && <p className="field-error" role="status">{feedback}</p>}
    {unknownPr && <TurnPulls session={session} active={active} />}
    <ErrorDetails text={hook?.details ?? technical?.details ?? null} metadata={technical?.metadata} source={technical?.source} />
    <details className="chat-failure-details">
      <summary>{hideRawDiagnostics ? 'Действия' : 'Диагностика'}</summary>
      {interrupted?.lastActivity && <div className="recovery-last">{diagnosticText(interrupted.lastActivity)}</div>}
      <div className="chat-failure-actions">
        {!hideRawDiagnostics && <Button size="sm" busy={loadingLog} onClick={() => void loadLog()}>{log === null ? 'Загрузить лог агента' : 'Обновить лог агента'}</Button>}
        {!transferred && !interrupted && !reconciliation && exhausted && <Button size="sm" onClick={() => void continueInNewChat(session, true)}>Создать отдельное ответвление</Button>}
        {!transferred && recovery && !working && <Button size="sm" onClick={() => showPanel('changes')}>Открыть изменения Git</Button>}
        {!transferred && !interrupted && !reconciliation && !recovery && !!retryAt && reviveOn && <Button size="sm" busy={busy} onClick={() => void run('revive')}>Повторить сейчас</Button>}
        {!transferred && !interrupted && !reconciliation && !recovery && !retryAt && reconnect && <Button size="sm" onClick={reconnect}>Переподключить MCP</Button>}
        {!transferred && !interrupted && !reconciliation && !recovery && !retryAt && <Button size="sm" tip={NEW_CLI_SESSION_TIP} onClick={reset}>Новая сессия CLI</Button>}
      </div>
      {compression && (exhausted || stoppedRecovery) && <p>{compression}</p>}
      {!hideRawDiagnostics && (detail || log !== null) && <pre tabIndex={0} aria-label="Диагностика агента">
        {diagnosticText([detail, log].filter(Boolean).join('\n\n'))}
      </pre>}
    </details>
  </section>
}
