import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Bot, ChevronRight, CircleHelp, ClipboardList, Clock3, MessageCircleQuestion, MessagesSquare, TriangleAlert } from 'lucide-react'
import { openSession, useStore } from '../../store'
import type { Message, SessionRole } from '../../types'
import { fullTime } from '../../lib/format'
import { useCountdown } from '../../lib/live'
import { readDelivery } from '../../lib/outbox'
import { planRole, workerPlan } from '../../lib/workerName'
import { Markdown } from '../Markdown'
import { deliveryStatus, hasReply, mailBody, mailPreview, safeMailDetails, sentMail, waitDeadline, type MailStatus } from './mailView'
import { obj } from '../../lib/toolRun'
import './ChatMail.css'

const clock = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' })
const roles = { coordinator: 'Координатор', worker: 'Исполнитель', reviewer: 'Ревьюер', subagent: 'Субагент', solo: 'Агент' }

function Peer({ id, source, senderRole }: { id: string; source: string; senderRole?: SessionRole }) {
  const peer = useStore(st => {
    const key = id === 'parent' ? st.sessions.find(s => s.id === source)?.parentId : id
    return st.sessions.find(s => s.id === key)
  })
  const step = useStore(st => {
    const plan = workerPlan(peer, st.sessions)
    const node = plan?.nodes.find(n => n.id === peer?.plan?.nodeId && n.sessionId === peer?.id)
    return plan && node ? node.goal.trim() || planRole(plan, node) : ''
  })
  const project = useStore(st => peer?.role === 'solo' && peer.workspaceId ? st.workspaces.find(w => w.id === peer.workspaceId && !w.kind)?.name : '')
  const role = senderRole ?? peer?.role
  const name = !id ? 'Сообщение' : id === 'user' ? 'Пользователь' : id === 'parent' || role === 'coordinator' ? 'Координатор'
    : id.startsWith('@') || id === 'affected' ? 'Команда'
    : mailPreview(step || peer?.title || '') || (role ? roles[role] : 'Агент')
  const title = project ? name + ' · ' + mailPreview(project) : name
  if (peer && peer.id !== source) return <button type="button" className="link ellipsis chat-mail-peer" data-tip={'Открыть чат · ' + title}
    aria-label={'Открыть чат · ' + title} onClick={() => openSession(peer.id)}>{title}</button>
  return <span className="ellipsis">{title}</span>
}

export function MailRun({ target, msgs, reveal, children }: {
  target: string; msgs: Message[]; reveal?: string; children: ReactNode
}) {
  const [open, setOpen] = useState(!!reveal)
  const id = useId()
  useLayoutEffect(() => { if (reveal) setOpen(true) }, [reveal])
  const preview = mailPreview(String(obj(msgs.at(-1)?.tool?.input).body ?? ''))
  const queued = msgs.filter(m => m.tool && sentMail(m.tool, target, false, m.deliveryState).status.priority === 'pending').length
  const count = 'Сообщений · ' + msgs.length + (queued ? ' · В очереди ' + queued : '')
  return <section className="chat-mail" aria-label="Переписка">
    <div className="chat-mail-head">
      <MessagesSquare aria-hidden className="chat-mail-icon" />
      <span className="chat-mail-name" id={id + '-peer'}><Peer id={target} source={msgs[0].sessionId} /></span>
      {!open && <span className="chat-mail-preview ellipsis">{preview}</span>}
      {!open && <span className="chat-mail-status num">{count}</span>}
      <button className="chat-mail-toggle" type="button" aria-expanded={open} aria-controls={id}
        aria-label={(open ? 'Свернуть' : 'Развернуть') + ' · ' + count} aria-describedby={id + '-peer'} onClick={() => setOpen(!open)}>
        <ChevronRight className="chev" aria-hidden />
      </button>
    </div>
    <div className="chat-mail-series" id={id} hidden={!open}>{open && children}</div>
  </section>
}

function MailReceipt({ target, id }: { target: string; id: string }) {
  const [checking, setChecking] = useState(false)
  const [resultLabel, setResultLabel] = useState('')
  async function check() {
    setChecking(true)
    const result = await readDelivery(target, id).catch(() => null)
    const state = result?.receipt?.planDelivery === 'not_received' ? 'not_received' : result?.receipt?.state
    setResultLabel(state ? deliveryStatus(state).label : 'Квитанция недоступна')
    setChecking(false)
  }
  return <div className="chat-mail-peers">
    <button className="link" type="button" disabled={checking} onClick={() => void check()}>Проверить доставку</button>
    <span role="status">{checking ? 'Проверяем…' : resultLabel && 'Сейчас · ' + resultLabel}</span>
  </div>
}

function MailDetails({ value, title = 'Технические подробности' }: { value: unknown; title?: string }) {
  const [open, setOpen] = useState(false)
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{title}</summary>
    {open && <pre tabIndex={0}>{safeMailDetails(value)}</pre>}
  </details>
}

function MailText({ text }: { text: string }) {
  const id = useId()
  const ref = useRef<HTMLDivElement>(null)
  const [full, setFull] = useState(false)
  const [clipped, setClipped] = useState(false)
  useLayoutEffect(() => {
    const node = ref.current
    if (!node || full) return
    const measure = () => setClipped(node.scrollHeight > node.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [text, full])
  return <>
    <div id={id} ref={ref} className={full ? undefined : 'chat-mail-excerpt'} inert={clipped && !full}>
      <Markdown text={text} />
    </div>
    {(clipped || full) && <button type="button" className="link" aria-controls={id} aria-expanded={full}
      onClick={() => setFull(!full)}>{full ? 'Свернуть' : 'Развернуть'}</button>}
  </>
}

export function ChatMail({ text, targets, label, incoming, source, at, senderRole, receipt, receiptId, subtype, state, status, children }: {
  text: string; targets: string[]; label?: string; incoming?: boolean; source: string; at: number; senderRole?: SessionRole
  receipt?: unknown; receiptId?: string; subtype?: string; state?: Message['deliveryState']; status?: MailStatus; children?: ReactNode
}) {
  const [open, setOpen] = useState(targets.includes('user'))
  const id = useId()
  const { body, details } = mailBody(text)
  const requestId = status?.questionId ?? (!status && !incoming && !state ? receiptId : undefined)
  const answered = useStore(st => !!requestId && hasReply(st.messages[source], source, targets[0], requestId), !!requestId)
  const deadline = useStore(st => requestId && !answered
    ? waitDeadline(st.sessions.find(s => s.id === source), targets[0], requestId) : undefined, !!requestId)
  const waiting = useCountdown(deadline) > 0
  const delivery: MailStatus | undefined = answered ? { ...status, label: 'Ответ получен' }
    : waiting ? { ...status, label: 'Ждёт ответа', priority: 'pending' }
    : status ?? (state ? deliveryStatus(state) : undefined)
  const kind = label || (answered || waiting || status?.questionId ? 'Вопрос' : subtype === 'requirements_clarification' ? 'Уточнение'
    : subtype === 'critical_error' ? 'Критическая ошибка' : subtype === 'blocking_finding' ? 'Блокер' : 'Сообщение')
  const important = /Важно|Блокер|Отчёт об ошибке/.test(kind) || subtype === 'critical_error' || subtype === 'blocking_finding'
  const priority = delivery?.priority ?? (important ? 'important' : undefined)
  const Icon = priority === 'error' || important ? TriangleAlert : priority === 'unknown' ? CircleHelp
    : priority ? Clock3 : kind.endsWith('Вопрос') ? MessageCircleQuestion : kind.endsWith('Отчёт') ? ClipboardList : Bot
  const preview = mailPreview(body) || (details ? 'Технические подробности' : delivery?.detail || (targets[0] ? kind : ''))
  const direction = incoming ? 'От' : 'Кому'
  return <section className="chat-mail" data-kind={priority} aria-label={incoming ? 'Входящее сообщение' : 'Исходящее сообщение'}>
    <div className="chat-mail-head">
      <Icon aria-hidden className="chat-mail-icon" />
      {Number.isFinite(at) && <time className="chat-mail-at num" title={fullTime(at)}>{clock.format(at)}</time>}
      <span className="chat-mail-name" id={id + '-peer'}>
        <Peer id={targets[0]} source={source} senderRole={senderRole} />
        {targets.length > 1 && <span className="num">+{targets.length - 1}</span>}
      </span>
      {!open && <span className="chat-mail-preview ellipsis">{preview}</span>}
      {!open && (priority || answered || status?.questionId) && <span className="chat-mail-status">{important && !delivery?.priority ? kind : delivery?.label}</span>}
      <button className="chat-mail-toggle" type="button" aria-expanded={open} aria-controls={id}
        aria-label={[open ? 'Свернуть' : 'Развернуть', kind, preview, delivery?.label, direction].filter(Boolean).join(' · ')}
        aria-describedby={id + '-peer'} onClick={() => setOpen(!open)}>
        <ChevronRight className="chev" aria-hidden />
      </button>
    </div>
    <div id={id} className="chat-mail-text" hidden={!open}>
      {open && <>
        <div className="chat-mail-meta">
          {Number.isFinite(at) && <time title={fullTime(at)}>{clock.format(at)}</time>}
          <span>{incoming ? 'Входящее' : 'Исходящее'}{kind !== 'Сообщение' && ' · ' + kind}</span>
          <span role="status">{delivery?.label ?? (incoming ? '' : targets.includes('user') ? 'Опубликовано' : 'Принято сервером')}</span>
        </div>
        {delivery?.detail && <p className="chat-mail-detail">{delivery.detail}</p>}
        {body && <MailText text={body} />}
        {details && <MailDetails value={details} />}
        {children}
        {targets.length > 1 && <div className="chat-mail-peers">
          {targets.map(target => <Peer key={target} id={target} source={source} />)}
        </div>}
        {!incoming && targets.length === 1 && receiptId &&
          <MailReceipt key={receiptId} target={targets[0]} id={receiptId} />}
        {!!receipt && <MailDetails title={details ? 'Ответ инструмента' : undefined} value={receipt} />}
      </>}
    </div>
  </section>
}
