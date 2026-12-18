import { useId, useState } from 'react'
import { ArrowRight, Bot, ChevronRight, ClipboardList, MessageCircleQuestion, TriangleAlert } from 'lucide-react'
import { openSession, useStore } from '../../store'
import { safeToolText } from '../../lib/toolRun'
import { plainInline } from '../../lib/overview'
import { readDelivery } from '../../lib/outbox'
import { planRole, workerPlan } from '../../lib/workerName'
import { Markdown } from '../Markdown'
import './ChatMail.css'

function Peer({ id, source, link }: { id: string; source?: string; link?: boolean }) {
  const peer = useStore(st => {
    const key = id === 'parent' ? st.sessions.find(s => s.id === source)?.parentId : id
    return st.sessions.find(s => s.id === key)
  })
  const role = useStore(st => {
    const plan = workerPlan(peer, st.sessions)
    const node = plan?.nodes.find(n => n.id === peer?.plan?.nodeId && n.sessionId === peer?.id)
    return plan && node ? planRole(plan, node) : ''
  })
  const project = useStore(st => peer?.workspaceId ? st.workspaces.find(w => w.id === peer.workspaceId && !w.kind)?.name : '')
  const title = role || (id === 'user' ? 'Пользователь'
    : peer?.role === 'reviewer' || /^(?:Независимое ревью|Independent review)(?:\s|$)/i.test(peer?.title ?? '') ? 'Ревьюер'
    : peer?.role === 'coordinator' ? 'Координатор'
    : peer?.role === 'solo' ? 'Основной чат'
    : id === 'parent' ? 'Координатор'
    : peer?.role === 'worker' ? (peer.title && peer.title.length < 36 ? peer.title : 'Исполнитель')
    : peer?.title || safeToolText(id))
  if (link && peer && peer.id !== source) return <button type="button" className="link ellipsis chat-mail-peer" data-tip={'Открыть чат · ' + peer.title}
    aria-label={'Открыть чат · ' + title} onClick={() => openSession(peer.id)}>{title}</button>
  return <span className="ellipsis" data-tip={peer?.title || title}>{title}
    {!link && peer?.role === 'solo' && project && <span className="chat-mail-project"> · {project}</span>}
  </span>
}

function MailReceipt({ target, id }: { target: string; id: string }) {
  const [status, setStatus] = useState('')
  const [checking, setChecking] = useState(false)
  async function check() {
    setChecking(true)
    const result = await readDelivery(target, id).catch(() => null)
    const state = result?.receipt?.state
    setStatus(state ? ({
      queued: 'В очереди', dispatching: 'Доставка пока не подтверждена', cli_activity: 'Получатель начал отвечать',
      completed: 'Ход с сообщением завершён', cancelled: 'Отменено до передачи',
      not_received: 'Получатель не получил сообщение', unknown_delivery: 'Результат доставки неизвестен',
    })[state] : 'Квитанция недоступна')
    setChecking(false)
  }
  return <div className="chat-mail-peers">
    <button className="link" type="button" disabled={checking} onClick={() => void check()}>Проверить доставку</button>
    <span role="status">{checking ? 'Проверяем…' : status}</span>
  </div>
}

export function ChatMail({ text, targets, label, incoming, source, receipt, receiptId }: {
  text: string; targets: string[]; label: string; incoming?: boolean; source?: string; receipt?: string; receiptId?: string
}) {
  const [open, setOpen] = useState(targets.includes('user'))
  const [full, setFull] = useState(false)
  const id = useId()
  const body = safeToolText(text).trim()
  const long = body.length > 260 || body.split('\n', 5).length > 4
  const warning = /Блокер|Не отправлено|не подтверждена/.test(label)
  const question = label.endsWith('Вопрос')
  const Icon = warning ? TriangleAlert : question ? MessageCircleQuestion : label.endsWith('Отчёт') ? ClipboardList : Bot
  const excerpt = plainInline(body.slice(0, 360)).replace(/\n\s*\n/g, '\n')
  const other = targets[0] && <><Peer id={targets[0]} source={source} link />{targets.length > 1 && <span className="num">+{targets.length - 1}</span>}</>
  const here = source && <Peer id={source} />
  return <section className="chat-mail" data-kind={warning ? 'alert' : question ? 'question' : undefined}
    aria-label={incoming ? 'Входящее сообщение' : 'Исходящее сообщение'}>
    <div className="chat-mail-head">
      <span className="chat-mail-icon"><Icon aria-hidden /></span>
      <span className="chat-mail-meta">
        {incoming ? other : here}
        {other && here && <ArrowRight className="chat-mail-route" aria-label="кому" />}
        {incoming ? here : other}
        <span className="chat-mail-kind">{label}</span>
      </span>
      {!open && <span className="chat-mail-preview ellipsis">{excerpt}</span>}
      <button className="chat-mail-toggle" type="button" aria-expanded={open} aria-controls={id}
        aria-label={open ? 'Свернуть сообщение' : 'Развернуть сообщение'} onClick={() => setOpen(!open)}>
        <ChevronRight className="chev" aria-hidden />
      </button>
    </div>
    <div id={id} className="chat-mail-text" hidden={!open}>
      {open && <>
        {long && !full ? <span className="chat-mail-excerpt">{excerpt}</span> : <Markdown text={body} />}
        {long && <button type="button" className="link" aria-expanded={full} onClick={() => setFull(!full)}>{full ? 'Свернуть' : 'Развернуть'}</button>}
        {targets.length > 1 && <div className="chat-mail-peers">
          {targets.map(target => <Peer key={target} id={target} source={source} link />)}
        </div>}
        {!incoming && targets.length === 1 && receiptId &&
          <MailReceipt key={receiptId} target={targets[0]} id={receiptId} />}
        {receipt && <details><summary>Ответ инструмента</summary><pre>{safeToolText(receipt)}</pre></details>}
      </>}
    </div>
  </section>
}
