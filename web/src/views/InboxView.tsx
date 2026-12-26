import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { CheckCheck, ChevronDown, CircleAlert, CircleCheck, CircleHelp, GitCommitHorizontal, GitCompare, GitPullRequest, Inbox, Info, Megaphone, RotateCcw, ShieldAlert, TriangleAlert, Wrench } from 'lucide-react'
import { tryApi } from '../api'
import { getState, openAgentModels, openDialog, openSession, openTab, openTask, openWorktree, setState, showPanel, toast, useStore } from '../store'
import { doneForReview, inboxRequests, notificationQuestionKey, missingReport, openEscalations, questionIdentity, settledAsk, unreadCount, type InboxRequest } from '../lib/pending'
import { questionAddress } from '../lib/questionDraft'
import { ReworkPopover } from '../components/board/Rework'
import { TaskReport } from '../components/board/TaskReport'
import { reportGitRoot } from '../components/board/taskReportData'
import { fullTime, NOTIFY_KIND, relTime } from '../lib/format'
import { saveDraft } from '../lib/draft'
import { reviveSession, useReviving } from '../lib/revive'
import { useNow } from '../lib/useNow'
import { Button } from '../components/ui'
import type { Notification, NotificationKind } from '../types'
import { LinkButton } from '../components/chat/MessageItem'
import { PermissionCard, permissionSettled, QuestionDock, questionSettled } from '../components/chat/Attention'
import { ensureMessages } from '../ws'
import { Loading } from '../components/bits'
import { MoreRows } from '../components/ScrollList'
import { useHistoryCutoff, useSbPrefs } from '../components/WorkspaceParams'
import type { Message, Session, Task } from '../types'

/** Sessions a restart interrupted: reopens the recovery dialog. */
function Interrupted() {
  const n = useStore((s) => s.recovery?.sessions.length ?? 0)
  if (!n) return null
  return (
    <section className="inbox-waiting" aria-label="Прерванные сессии">
      <button type="button" className="inbox-recovery" onClick={() => openDialog({ kind: 'recovery' })}>
        <RotateCcw aria-hidden />
        Прерванные сессии ({n}):
        <span className="muted">продолжить или отпустить</span>
      </button>
    </section>
  )
}

/**
 * «Ждёт меня», one entry per chat: its open question / permission request, answerable right here, and tasks whose
 * agent reported done (look at the diff, commit, PR, or send back). Entries leave by themselves once handled.
 */
function WaitingForYou({ sessions, waiting, done, escalations, count }: {
  sessions: Session[]; waiting: InboxRequest[]; done: Task[]; escalations: Notification[]; count: number
}) {
  const n = count + escalations.length
  return <>
    {n > 0 && <section className="inbox-waiting" aria-label="Ждут вас">
      <h2>Требуют решения <span className="count">{n}</span></h2>
      {waiting.map(x => <WaitingItem key={x.session.id} s={x.session} showTask expanded={waiting.length === 1} request={x} />)}
      {escalations.map((e) => <EscalationItem key={e.id} n={e} />)}
    </section>}
    {done.length > 0 && <section className="inbox-waiting" aria-label="Результаты">
      <h2>Готовы к проверке</h2>
      {done.map((t) => <DoneItem key={t.id} t={t} s={sessions.find((x) => x.id === t.assigneeSessionId)} />)}
    </section>}
  </>
}

function InboxRow({ icon: Icon, title, expandedTitle, source, action, expanded = false, children }: {
  icon: typeof CircleHelp; title: string; expandedTitle?: string; source?: ReactNode; action: string; expanded?: boolean; children: ReactNode
}) {
  const [open, setOpen] = useState(expanded)
  const id = useId()
  return <article className="inbox-wait inbox-action-row">
    <button type="button" className="inbox-row-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      <Icon aria-hidden /><span className="inbox-row-title">{open && expandedTitle ? expandedTitle : title}</span>
      <span className="inbox-row-action">{open ? 'Свернуть' : action}<ChevronDown aria-hidden /></span>
    </button>
    {source && <div className="inbox-row-source">{source}</div>}
    <div id={id} hidden={!open} className="inbox-row-body">{open && children}</div>
  </article>
}

/**
 * An agent stopped without a report (or with an error): open the chat, send the task back, or look at its changes
 * (its worktree with «Изменения» open, the commit prefilled: review → commit → PR; the card is moved by the person).
 * Inspecting a missing report does not settle it.
 */
function EscalationItem({ n }: { n: Notification }) {
  const session = useStore((s) => (n.sessionId ? s.sessions.find((x) => x.id === n.sessionId) : undefined))
  const task = useStore((s) => (n.taskId ? s.tasks.find((t) => t.id === n.taskId) : undefined))
  const [reworking, setReworking] = useState(false)
  const reworkRef = useRef<HTMLButtonElement>(null)
  const retrying = useReviving(n.sessionId)
  const [error, setError] = useState('')
  const missing = missingReport(n)
  const read = () => {
    if (n.read) return
    markRead([n.id])
    void tryApi('POST', `/notifications/${encodeURIComponent(n.id)}/read`)
  }
  const settle = () => {
    read()
    if (missing) setState(s => {
      const closedEscalations = { ...s.closedEscalations, [n.id]: n.at }
      saveDraft('closed-escalations', closedEscalations)
      return { closedEscalations }
    })
  }
  const retry = async () => {
    if (!session) return
    setError('')
    const result = await reviveSession(session, setError)
    if (result === 'unknown') {
      openSession(session.id)
      toast('Не удалось подтвердить запуск. Проверьте состояние чата перед повтором.', 'error')
    } else if (result && getState().notifications.some(item => item.id === n.id && item.at === n.at)) settle()
  }
  // older escalations carry no actions: the same ones, from what they point at
  const actions = n.actions ?? (task ? ['open', 'rework', 'accept'] : ['open'])
  const cwd = useStore(s => task ? reportGitRoot(task, session, s.workspaces) : session?.worktreePath)
  const review = () => {
    if (!cwd) return
    read()
    openWorktree(cwd)
    showPanel('changes')
  }
  return (
    <InboxRow icon={Megaphone} title={n.text} source={<>{session?.title ?? task?.title}
      {(n.count ?? 1) > 1 && <span>Повторений: {n.count}</span>}</>} action="Разобрать">
      <span className="inbox-actions">
        {actions.includes('retry') && session && <Button size="sm" variant="primary" icon={<RotateCcw />} busy={retrying} onClick={() => void retry()}>Повторить</Button>}
        {actions.includes('open') && session && <button type="button" className="btn btn-sm" onClick={() => { read(); openSession(session.id) }}>Открыть чат</button>}
        {actions.includes('rework') && task && (
          <>
            <button ref={reworkRef} type="button" className="btn btn-sm" aria-expanded={reworking} onClick={() => setReworking(true)}><Wrench />Доработать</button>
            {reworking && <ReworkPopover task={task} anchor={reworkRef} open onClose={() => setReworking(false)} onSent={settle} />}
          </>
        )}
        {actions.includes('accept') && cwd && <button type="button" className="btn btn-sm" onClick={review} data-tip="Рабочее дерево задачи с изменениями и готовым коммитом"><GitCompare />Проверить изменения</button>}
        <button type="button" className="btn btn-sm btn-ghost" onClick={settle}>{missing ? 'Закрыть решение' : 'Отметить прочитанным'}</button>
      </span>
      {error && <span className="field-error" role="alert">{error}</span>}
    </InboxRow>
  )
}

/** A task its agent finished: what to do with the result, inline. */
function DoneItem({ t, s }: { t: Task; s?: Session }) {
  const cwd = useStore(st => reportGitRoot(t, s, st.workspaces))
  const pr = useStore(st => st.integrations.pr)
  return (
    <InboxRow icon={CircleCheck} title={t.title} action="Проверить" source={
      <button type="button" onClick={() => openTask(t.id)}>{t.externalId ?? t.id} · Открыть задачу</button>
    }>
      <TaskReport task={t} session={s} />
      <span className="inbox-actions">
        {cwd && <button type="button" className="btn btn-sm" onClick={() => openTab({ kind: 'diff', cwd, path: null })}><GitCompare />Дифф</button>}
        {cwd && <button type="button" className="btn btn-sm" onClick={() => { openWorktree(cwd); showPanel('changes') }}><GitCommitHorizontal />Коммит</button>}
        {cwd && pr && <button type="button" className="btn btn-sm" onClick={() => openDialog({ kind: 'pr', cwd })}><GitPullRequest />PR</button>}
      </span>
    </InboxRow>
  )
}

/** A waiting chat's open question / permission, answerable in place (also under a row of «Агенты»). */
export function WaitingItem({ s, showTask, expanded = !showTask, request, compact }: { s: Session; showTask?: boolean; expanded?: boolean; request?: InboxRequest; compact?: boolean }) {
  useEffect(() => { ensureMessages(s.id) }, [s.id])
  const refs = useStore((st) => st.transcripts[s.id]?.refs)
  const messages = useStore((st) => st.messages[s.id])
  const task = useStore((st) => showTask && s.taskId ? st.tasks.find(t => t.id === s.taskId) : undefined)
  const items = useMemo(() => [...new Map<string, Message>([...(refs ?? []), ...(messages ?? [])].map(m => [m.id, m])).values()], [refs, messages])
  const open = (!request || request.other) && items.findLast(m => m.kind === 'permission' && m.permission && !permissionSettled(m.permission))
  const questions = [...new Map(items.filter(m => m.question?.text && !questionSettled(m.question) &&
    (!request?.questionKeys || request.questionKeys.has(questionIdentity(questionAddress(m)))))
    .map(m => [questionIdentity(questionAddress(m)), m])).values()]
  if (compact) return <>
    {open && <PermissionCard m={open} />}
    {questions.length > 0 && <QuestionDock sessionId={s.id} questions={questions} compact />}
    {!open && !questions.length && <button type="button" className="link" onClick={() => openSession(s.id)}>Открыть запрос в чате</button>}
  </>
  return (
    <InboxRow icon={open ? ShieldAlert : CircleHelp} expanded={expanded} action={open ? 'Рассмотреть' : s.waitingFor === 'auth' ? 'Войти' : 'Ответить'}
      expandedTitle={!open && questions.length ? 'Вопросы агента' : undefined}
      title={open ? `Разрешить ${open.permission!.tool}?` : questions[0]?.question?.parts?.[0]?.text || questions[0]?.question?.text ||
        (s.waitingFor === 'auth' ? 'Требуется вход в CLI' : s.waitingFor === 'permission' ? 'Запрос разрешения' : 'Агент ждёт ответа')}
      source={<><button type="button" data-tip="Открыть чат" onClick={() => openSession(s.id)}>{s.title}</button>
        {task && <button type="button" data-tip="Открыть задачу" onClick={() => openTask(task.id)}>{task.externalId ?? task.title}</button>}
        {questions.length > 1 && <span>Вопросов: {questions.length}</span>}</>}>
      {open && <PermissionCard m={open} />}
      {questions.length > 0 && <QuestionDock sessionId={s.id} questions={questions} compact />}
      {s.waitingFor === 'auth'
        ? <button type="button" className="btn btn-sm" onClick={() => openSession(s.id)}>Открыть вход в CLI</button>
        : !open && !questions.length && (showTask
          ? <button type="button" className="btn btn-sm" onClick={() => openSession(s.id)}>Открыть запрос в чате</button>
          : <span className="muted">{s.waitingFor === 'permission' ? 'Ждёт разрешения' : 'Ждёт ответа'} · откройте чат</span>)}
    </InboxRow>
  )
}

const ICON: Record<NotificationKind, typeof Info> = {
  question: CircleHelp, permission: ShieldAlert, recovery: RotateCcw, done: CircleCheck, failed: TriangleAlert, escalation: Megaphone, info: Info, error: CircleAlert,
}

function markRead(ids: string[]) {
  const read = new Set(ids)
  setState((s) => ({ notifications: s.notifications.map((n) => (read.has(n.id) && !n.read ? { ...n, read: true } : n)) }))
}

const FILTERS = [
  { id: 'all', label: 'Все' },
  { id: 'decision', label: 'Требуют решения' },
  { id: 'error', label: 'Ошибки' },
  { id: 'result', label: 'Результаты' },
] as const
const errorKinds = new Set<NotificationKind>(['error', 'failed', 'escalation', 'recovery'])

function needsAction(n: Notification, session?: Session, task?: Task) {
  if (n.kind === 'done') return task?.status === 'review'
  if (n.kind === 'question' || n.kind === 'permission') return !settledAsk(n, session ? [session] : [])
  if (!errorKinds.has(n.kind)) return false
  if (session && !session.archived && (session.interrupted || session.stalled || session.status === 'error' || session.status === 'failed')) return true
  if (task && task.status !== 'done' && (task.agentState === 'failed' || task.agentState === 'changes_requested' ||
      task.agentState === 'review_stopped' || task.checks?.state === 'interrupted' || task.checks?.state === 'failed')) return true
  return !!n.actions?.includes('retry')
}

export function InboxView() {
  const loaded = useStore((s) => s.loaded) // before the first state, «nothing new» would be a false claim
  const notifications = useStore((s) => s.notifications)
  const sessions = useStore((s) => s.sessions)
  const tasks = useStore((s) => s.tasks)
  const recovery = useStore((s) => s.recovery?.sessions.length ?? 0)
  const [filter, setFilter] = useState<(typeof FILTERS)[number]['id']>('all')
  const [reading, setReading] = useState(false)
  const cutoff = useHistoryCutoff()
  const { chatsMaxAgeDays } = useSbPrefs()
  const [showEarlier, setShowEarlier] = useState(false)
  useEffect(() => setShowEarlier(false), [chatsMaxAgeDays])
  const requests = useMemo(() => inboxRequests(sessions), [sessions])
  const done = useMemo(() => tasks.filter(doneForReview), [tasks])
  const closed = useStore(s => s.closedEscalations)
  const escalations = useMemo(() => openEscalations(notifications, sessions, tasks, closed), [notifications, sessions, tasks, closed])
  // What «Ждёт меня» shows is not repeated in the feed: open escalations, requests of chats still waiting, finished tasks.
  const shownAbove = useMemo(() => {
    const waiting = new Map(requests.waiting.map(row => [row.session.id, row]))
    const open = new Set(escalations)
    const doneIds = new Set(done.map(t => t.id))
    return (n: Notification) => {
      const key = notificationQuestionKey(n)
      const row = n.sessionId ? waiting.get(n.sessionId) : undefined
      return open.has(n)
        || !!key && requests.questionKeys.has(key)
        || n.kind === 'question' && !!row && (!key || !row.questionKeys) && !settledAsk(n, sessions)
        || n.kind === 'permission' && !!row?.other && !settledAsk(n, sessions)
        || n.kind === 'done' && !!n.taskId && doneIds.has(n.taskId)
    }
  }, [sessions, requests, done, escalations])
  // Unread questions and permission requests first: someone is waiting.
  const urgent = (n: Notification) => !n.read && (n.kind === 'question' || n.kind === 'permission')
  const { list, earlier } = useMemo(() => {
    const fold = !!cutoff && !showEarlier
    const bySession = fold ? new Map(sessions.map(s => [s.id, s])) : null
    const byTask = fold ? new Map(tasks.map(t => [t.id, t])) : null
    let earlier = 0
    const list = notifications.filter(n => {
      const matches = filter === 'all' || filter === 'error' && errorKinds.has(n.kind) || filter === 'result' && n.kind === 'done'
      if (!matches || shownAbove(n)) return false
      if (fold && n.read && n.at < cutoff && !needsAction(n, bySession?.get(n.sessionId ?? ''), byTask?.get(n.taskId ?? ''))) {
        earlier++
        return false
      }
      return true
    }).sort((a, b) => Number(urgent(b)) - Number(urgent(a)) || b.at - a.at)
    return { list, earlier }
  }, [notifications, shownAbove, filter, cutoff, showEarlier, sessions, tasks])
  const feedGroups = [
    { title: 'Ошибки и предупреждения', items: list.filter(n => errorKinds.has(n.kind)) },
    { title: 'Результаты', items: list.filter(n => n.kind === 'done') },
    { title: 'Уведомления', items: list.filter(n => !errorKinds.has(n.kind) && n.kind !== 'done') },
  ]
  const unread = unreadCount(notifications, sessions)
  const pending = requests.count + done.length + escalations.length
  const showWaiting = filter === 'all' || filter === 'decision'
  const visibleWaiting = showWaiting ? requests.waiting : []
  const visibleDone = filter !== 'error' ? done : []
  const visibleEscalations = filter !== 'result' ? escalations : []
  const showRecovery = filter !== 'result' && recovery > 0
  const hasContent = showRecovery || visibleWaiting.length || visibleDone.length || visibleEscalations.length || list.length

  const readAll = async () => {
    setReading(true)
    const ids = notifications.filter(n => !n.read).map(n => n.id)
    try {
      if ((await tryApi<unknown>('POST', '/notifications/read-all')) !== undefined) markRead(ids)
    } finally { setReading(false) }
  }

  return (
    <div className="inbox-view">
      <header className="view-head">
        <h1>Входящие</h1>
        {pending > 0 ? <span className="count count-signal" data-tip="Ждёт меня">{pending}</span> : unread > 0 && <span className="count">{unread}</span>}
        <span className="grow" />
        {unread > 0 && <button type="button" className="btn" disabled={reading} onClick={() => void readAll()}
          data-tip="Отметить все уведомления прочитанными. Вопросы и запросы разрешений останутся открытыми.">
          <CheckCheck />
          Отметить все прочитанными
        </button>}
      </header>
      <div className="inbox-scroll"><div className="inbox-column">
      <div className="inbox-filters" role="group" aria-label="Фильтр входящих">
        {FILTERS.map(f => <button type="button" key={f.id} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>{f.label}</button>)}
        {earlier > 0 && <button type="button" onClick={() => setShowEarlier(true)}>Показать более ранние · {earlier}</button>}
      </div>
      {showRecovery && <Interrupted />}
      <WaitingForYou sessions={sessions} waiting={visibleWaiting} done={visibleDone} escalations={visibleEscalations} count={showWaiting ? requests.count : 0} />
      {!loaded ? <Loading label="Загружаем уведомления…" /> : !hasContent ? (
        <div className="empty">
          <Inbox className="empty-icon" aria-hidden />
          <h2>{earlier ? 'За выбранный период уведомлений нет' : { all: 'Новых уведомлений нет', decision: 'Решений не требуется', result: 'Пока нет результатов', error: 'Ошибок нет' }[filter]}</h2>
          {earlier ? null : filter === 'all' ? <p>Здесь появятся вопросы агентов и результаты работы.</p> :
            <button type="button" className="btn btn-sm" onClick={() => setFilter('all')}>Все уведомления</button>}
        </div>
      ) : feedGroups.map(group => group.items.length > 0 && <Feed key={group.title} {...group} />)}
      </div></div>
    </div>
  )
}

function Feed({ title, items }: { title: string; items: Notification[] }) {
  const [limit, setLimit] = useState(24)
  return <section className="inbox-feed">
    <h2>{title} <span className="count">{items.length}</span></h2>
    <ul className="inbox-list">
      {items.slice(0, limit).map(n => <Item key={n.id} n={n} />)}
    </ul>
    {limit < items.length && <MoreRows onMore={() => setLimit(n => n + 32)} />}
  </section>
}

function Item({ n }: { n: Notification }) {
  const session = useStore((s) => (n.sessionId ? s.sessions.find((x) => x.id === n.sessionId) : undefined))
  const task = useStore((s) => (n.taskId ? s.tasks.find((t) => t.id === n.taskId) : undefined))
  const modelAgent = useStore((s) => n.modelCatalog ? s.agents.find((a) => a.id === n.modelCatalog?.agent) : undefined)
  const now = useNow()
  const Icon = ICON[n.kind]
  const live = n.kind === 'question' && !settledAsk(n, session ? [session] : [])
  const moot = settledAsk(n, session ? [session] : [])

  const read = async () => {
    if (n.read) return
    markRead([n.id])
    await tryApi('POST', `/notifications/${encodeURIComponent(n.id)}/read`)
  }
  const open = () => {
    void read()
    if (session) openSession(session.id)
    else if (task) openTask(task.id)
  }
  const change = n.modelCatalog
  const added = change?.added ?? []
  const removed = change?.removed ?? []
  const affected = change?.affectedGrades ?? []
  const missing = change?.missing ?? []
  const currentChange = !!change && modelAgent?.catalog?.change?.id === change.id
  const affectedModels = removed.length > 0 || affected.length > 0 || missing.length > 0
  const label = modelAgent?.label ?? change?.agent
  const [summary, ...details] = errorKinds.has(n.kind) ? n.text.trim().split(/\r?\n/) : [n.text]
  const setupModels = () => {
    if (!change) return
    void read()
    openAgentModels(change.agent)
  }
  return (
    <li className="inbox-item" data-unread={!n.read && !moot} data-kind={n.kind}>
      <Icon className="inbox-icon" aria-hidden />
      <div className="inbox-main">
        <div className="inbox-head">
          <span className="inbox-kind">{change ? 'Каталог моделей' : NOTIFY_KIND[n.kind]}</span>
          {session && <button type="button" className="inbox-source-link" onClick={open}>{session.title}</button>}
          {task && <button type="button" className="inbox-source-link" onClick={() => { void read(); openTask(task.id) }}>{task.externalId ?? task.id}</button>}
          {(n.count ?? 1) > 1 && <span className="count" data-tip="Сколько раз повторилось">×{n.count}</span>}
          <span className="grow" />
          <time className="muted num" data-tip={fullTime(n.at)}>{relTime(n.at, now)}</time>
        </div>
        {change ? <div className="inbox-models">
          <p className="inbox-text"><strong>{label}</strong> · {[
            added.length ? `добавлено ${added.length}` : '',
            removed.length ? `недоступно ${removed.length}` : '',
            !removed.length && missing.length ? `недоступных назначений: ${missing.length}` : '',
          ].filter(Boolean).join(', ') || 'каталог обновлён'}</p>
          {currentChange && affectedModels && (modelAgent?.defaultModel === null
            ? <p>Ожидается выбор модели.</p>
            : modelAgent?.defaultModel ? <p>Для новых чатов сейчас: {modelAgent.defaultModel}.</p> : null)}
          {!!(added.length || affectedModels || change.fallback) && <details>
            <summary>Подробности</summary>
            {added.length > 0 && <p>Добавлены: {added.join(', ')}</p>}
            {removed.length > 0 && <p>Недоступны: {removed.join(', ')}</p>}
            {missing.length > 0
              ? <p>Недоступные назначения: {missing.map(({ grade, id }) => `${grade} · ${id}`).join(', ')}</p>
              : affected.length > 0 && <p>Затронутые уровни: {affected.join(', ')}</p>}
            {change.fallback && <p>Резервная модель на момент обновления: {change.fallback}</p>}
          </details>}
        </div> : <>
          {session || task ? <button type="button" className="inbox-text" data-tip={session ? 'Открыть чат' : 'Открыть задачу'} onClick={open}>{summary}</button>
            : <p className="inbox-text">{summary}</p>}
          {details.some(Boolean) && <details className="inbox-error-detail">
            <summary>Технические подробности</summary>
            <pre>{details.join('\n').trim()}</pre>
          </details>}
        </>}
        {n.link && <LinkButton href={n.link} />}
        <div className="inbox-actions">
          {change && modelAgent && affectedModels &&
            <button type="button" className="btn btn-sm" onClick={setupModels}>Настроить модели</button>}
          {live && <button type="button" className="btn btn-sm" onClick={open}>К вопросу в чате</button>}
          {!n.read && <button type="button" className="btn btn-ghost btn-sm" onClick={() => void read()}>Отметить прочитанным</button>}
        </div>
      </div>
    </li>
  )
}
