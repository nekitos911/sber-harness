import { useMemo, useRef, useState } from 'react'
import { useEffect } from 'react'
import { CheckCheck, CircleAlert, CircleCheck, CircleHelp, GitCommitHorizontal, GitCompare, GitPullRequest, Inbox, Info, Megaphone, RotateCcw, ShieldAlert, TriangleAlert, Wrench } from 'lucide-react'
import { tryApi } from '../api'
import { openAgentModels, openDialog, openSession, openTab, openTask, openWorktree, setState, showPanel, useFeature, useStore } from '../store'
import { doneForReview, openEscalation, pendingCount, questionsForMe, settledAsk, waitsForMe } from '../lib/pending'
import { ReworkPopover } from '../components/board/Rework'
import { fullTime, NOTIFY_KIND, relTime } from '../lib/format'
import { useNow } from '../lib/useNow'
import type { Notification, NotificationKind } from '../types'
import { LinkButton } from '../components/chat/MessageItem'
import { PermissionCard, permissionSettled } from '../components/chat/Attention'
import { ensureMessages } from '../ws'
import { Loading } from '../components/bits'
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
function WaitingForYou() {
  const sessions = useStore((s) => s.sessions)
  const tasks = useStore((s) => s.tasks)
  const notifications = useStore((s) => s.notifications)
  const waiting = useMemo(() => sessions.filter((s) => waitsForMe(s) || questionsForMe(s)), [sessions])
  const done = useMemo(() => tasks.filter(doneForReview), [tasks])
  const escalations = useMemo(() => notifications.filter(openEscalation), [notifications])
  const n = waiting.length + done.length + escalations.length
  if (!n) return null
  return (
    <section className="inbox-waiting" aria-label="Ждут вас">
      <h2>Ждут вас <span className="count count-signal">{n}</span></h2>
      {waiting.map((x) => <WaitingItem key={x.id} s={x} />)}
      {escalations.map((e) => <EscalationItem key={e.id} n={e} />)}
      {done.map((t) => <DoneItem key={t.id} t={t} s={sessions.find((x) => x.id === t.assigneeSessionId)} />)}
    </section>
  )
}

/**
 * An agent stopped without a report (or with an error): open the chat, send the task back, or look at its changes
 * (its worktree with «Изменения» open, the commit prefilled: review → commit → PR; the card is moved by the person).
 * Any of them settles the entry (read).
 */
function EscalationItem({ n }: { n: Notification }) {
  const session = useStore((s) => (n.sessionId ? s.sessions.find((x) => x.id === n.sessionId) : undefined))
  const task = useStore((s) => (n.taskId ? s.tasks.find((t) => t.id === n.taskId) : undefined))
  const [reworking, setReworking] = useState(false)
  const reworkRef = useRef<HTMLButtonElement>(null)
  const settle = () => { markRead([n.id]); void tryApi('POST', `/notifications/${encodeURIComponent(n.id)}/read`) }
  // older escalations carry no actions: the same ones, from what they point at
  const actions = n.actions ?? (task ? ['open', 'rework', 'accept'] : ['open'])
  const cwd = session ? session.worktreePath ?? session.cwd : task?.worktrees?.[0]?.path
  const review = () => {
    if (!cwd) return
    settle()
    openWorktree(cwd)
    showPanel('changes')
  }
  return (
    <div className="inbox-wait">
      <span className="inbox-wait-head inbox-esc-head">
        <Megaphone aria-hidden className="inbox-esc-icon" />
        <span className="inbox-esc-text">{n.text}</span>
        {(n.count ?? 1) > 1 && <span className="count" data-tip="Сколько раз повторилось">×{n.count}</span>}
      </span>
      <span className="inbox-actions">
        {actions.includes('retry') && session && <button type="button" className="btn btn-sm btn-primary" onClick={() => { settle(); void tryApi('POST', `/sessions/${session.id}/revive`) }}><RotateCcw />Повторить</button>}
        {actions.includes('open') && session && <button type="button" className="btn btn-sm" onClick={() => { settle(); openSession(session.id) }}>Открыть чат</button>}
        {actions.includes('rework') && task && (
          <>
            <button ref={reworkRef} type="button" className="btn btn-sm" aria-expanded={reworking} onClick={() => setReworking(true)}><Wrench />Доработать</button>
            {reworking && <ReworkPopover task={task} anchor={reworkRef} open onClose={() => setReworking(false)} onSent={settle} />}
          </>
        )}
        {actions.includes('accept') && cwd && <button type="button" className="btn btn-sm" onClick={review} data-tip="Рабочее дерево задачи с изменениями и готовым коммитом"><GitCompare />Проверить изменения</button>}
        <button type="button" className="btn btn-sm btn-ghost" onClick={settle}>Прочитано</button>
      </span>
    </div>
  )
}

/** A task its agent finished: what to do with the result, inline. */
function DoneItem({ t, s }: { t: Task; s?: Session }) {
  const cwd = s ? s.worktreePath ?? s.cwd : t.worktrees?.[0]?.path
  const reworkOn = useFeature('rework')
  const [reworking, setReworking] = useState(false)
  const reworkRef = useRef<HTMLButtonElement>(null)
  return (
    <div className="inbox-wait">
      <span className="inbox-wait-head">
        <button type="button" className="chip" onClick={() => (s ? openSession(s.id) : openTask(t.id))}>{t.externalId ?? t.id}: {t.title}</button>
        <span className="muted">агент закончил, проверьте результат</span>
      </span>
      <span className="inbox-actions">
        {cwd && <button type="button" className="btn btn-sm" onClick={() => openTab({ kind: 'diff', cwd, path: null })}><GitCompare />Дифф</button>}
        {cwd && <button type="button" className="btn btn-sm" onClick={() => { openWorktree(cwd); showPanel('changes') }}><GitCommitHorizontal />Коммит</button>}
        {cwd && <button type="button" className="btn btn-sm" onClick={() => openDialog({ kind: 'pr', cwd })}><GitPullRequest />PR</button>}
        {reworkOn && <button ref={reworkRef} type="button" className="btn btn-sm" aria-expanded={reworking} onClick={() => setReworking(true)}><Wrench />Доработать</button>}
        {reworking && <ReworkPopover task={t} anchor={reworkRef} open onClose={() => setReworking(false)} />}
      </span>
    </div>
  )
}

/** A waiting chat's open question / permission, answerable in place (also under a row of «Агенты»). */
export function WaitingItem({ s }: { s: Session }) {
  useEffect(() => { ensureMessages(s.id) }, [s.id])
  const open = useStore((st) => {
    const list: Message[] = [...(st.transcripts[s.id]?.refs ?? []), ...(st.messages[s.id] ?? [])]
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i]
      if (m.kind === 'permission' && m.permission && !permissionSettled(m.permission)) return m
    }
    return null
  })
  return (
    <div className="inbox-wait">
      <button type="button" className="chip" onClick={() => openSession(s.id)}>{s.title}</button>
      {open ? <PermissionCard m={open} />
        : <span className="muted">{s.waitingFor === 'permission' ? 'ждёт разрешения' : s.waitingFor === 'auth' ? 'нужен вход в CLI' : 'ждёт ответа'}: откройте чат</span>}
    </div>
  )
}

const ICON: Record<NotificationKind, typeof Info> = {
  question: CircleHelp, permission: ShieldAlert, recovery: RotateCcw, done: CircleCheck, failed: TriangleAlert, escalation: Megaphone, info: Info, error: CircleAlert,
}

function markRead(ids: string[]) {
  setState((s) => ({ notifications: s.notifications.map((n) => (ids.includes(n.id) ? { ...n, read: true } : n)) }))
}

export function InboxView() {
  const loaded = useStore((s) => s.loaded) // before the first state, «nothing new» would be a false claim
  const notifications = useStore((s) => s.notifications)
  const sessions = useStore((s) => s.sessions)
  const tasks = useStore((s) => s.tasks)
  // What «Ждёт меня» shows is not repeated in the feed: open escalations, requests of chats still waiting, finished tasks.
  const shownAbove = useMemo(() => {
    const waiting = new Set(sessions.filter((s) => waitsForMe(s) || questionsForMe(s)).map((s) => s.id))
    const done = new Set(tasks.filter(doneForReview).map((t) => t.id))
    return (n: Notification) => openEscalation(n)
      || ((n.kind === 'question' || n.kind === 'permission') && !!n.sessionId && waiting.has(n.sessionId))
      || (n.kind === 'done' && !n.read && !!n.taskId && done.has(n.taskId))
  }, [sessions, tasks])
  // Unread questions and permission requests first: someone is waiting.
  const urgent = (n: Notification) => !n.read && (n.kind === 'question' || n.kind === 'permission')
  const list = useMemo(() => notifications.filter((n) => !shownAbove(n)).sort((a, b) => Number(urgent(b)) - Number(urgent(a)) || b.at - a.at), [notifications, shownAbove])
  const unread = notifications.filter((n) => !n.read).length
  const pending = pendingCount(sessions, tasks, notifications) // the same number as the sidebar badge and the tab title

  const readAll = async () => {
    if ((await tryApi<unknown>('POST', '/notifications/read-all')) !== undefined) markRead(list.map((n) => n.id))
  }

  return (
    <div className="inbox-view">
      <header className="view-head">
        <h1>Входящие</h1>
        {pending > 0 ? <span className="count count-signal" data-tip="Ждёт меня">{pending}</span> : unread > 0 && <span className="count">{unread}</span>}
        <span className="grow" />
        {unread > 0 && <button type="button" className="btn" onClick={() => void readAll()}>
          <CheckCheck />
          Прочитать все
        </button>}
      </header>
      <Interrupted />
      <WaitingForYou />
      {!loaded ? <Loading label="Загружаем уведомления…" /> : list.length === 0 && pending > 0 ? null : list.length === 0 ? ( // the cards above are the content: no «Пусто» under them
        <div className="empty">
          <Inbox className="empty-icon" aria-hidden />
          <h2>Новых уведомлений нет</h2>
          <p>Сюда приходят вопросы агентов, отчёты исполнителей и ошибки.</p>
        </div>
      ) : (
        <ul className="inbox-list">
          {list.map((n) => <Item key={n.id} n={n} />)}
        </ul>
      )}
    </div>
  )
}

function Item({ n }: { n: Notification }) {
  const session = useStore((s) => (n.sessionId ? s.sessions.find((x) => x.id === n.sessionId) : undefined))
  const task = useStore((s) => (n.taskId ? s.tasks.find((t) => t.id === n.taskId) : undefined))
  const modelAgent = useStore((s) => n.modelCatalog ? s.agents.find((a) => a.id === n.modelCatalog?.agent) : undefined)
  const now = useNow()
  const Icon = ICON[n.kind]
  const live = n.kind === 'question' && !n.answered && !!session && !session.archived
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
          {session && <button type="button" className="chip" onClick={open}>{session.title}</button>}
          {task && <button type="button" className="chip chip-mono" onClick={() => { void read(); openTask(task.id) }}>{task.externalId ?? task.id}</button>}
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
        </div> : <button type="button" className="inbox-text" onClick={open} disabled={!session && !task}>{n.text}</button>}
        {n.link && <LinkButton href={n.link} />}
        <div className="inbox-actions">
          {change && modelAgent && affectedModels &&
            <button type="button" className="btn btn-sm" onClick={setupModels}>Настроить модели</button>}
          {live && <button type="button" className="btn btn-sm" onClick={open}>К вопросу в чате</button>}
          {!n.read && <button type="button" className="btn btn-ghost btn-sm" onClick={() => void read()}>Прочитано</button>}
        </div>
      </div>
    </li>
  )
}
