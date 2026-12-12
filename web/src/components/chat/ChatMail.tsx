import { useId, useState } from 'react'
import { ArrowDownLeft, ArrowUpRight } from 'lucide-react'
import { openSession, useStore } from '../../store'
import { safeToolText } from '../../lib/toolRun'
import { Markdown } from '../Markdown'
import './ChatMail.css'

function Peer({ id, source }: { id: string; source?: string }) {
  const peer = useStore(s => id === 'parent' ? s.sessions.find(x => x.id === source)?.parentId : id)
  const title = useStore(s => s.sessions.find(x => x.id === peer)?.title)
  if (title) return <button type="button" className="link ellipsis" data-tip={'Открыть чат · ' + title} onClick={() => openSession(peer!)}>{title}</button>
  return <span className="ellipsis">{id === 'user' ? 'Пользователь' : id === 'parent' ? 'Координатор' : safeToolText(id)}</span>
}

export function ChatMail({ text, targets, label, incoming, source, receipt }: {
  text: string; targets: string[]; label: string; incoming?: boolean; source?: string; receipt?: string
}) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const body = safeToolText(text).trim()
  const long = body.length > 260 || body.split('\n').length > 4
  const Icon = incoming ? ArrowDownLeft : ArrowUpRight
  return <section className="chat-mail" aria-label={incoming ? 'Входящее сообщение' : 'Исходящее сообщение'}>
    <header>
      <Icon aria-hidden />
      <strong>{label}</strong>
      <span>{incoming ? 'от' : '· Кому'}</span>
      {targets.map(target => <Peer key={target} id={target} source={source} />)}
    </header>
    <div id={id} className="chat-mail-text">
      {long && !open ? <span>{body.split('\n').slice(0, 4).join('\n').slice(0, 260)}…</span> : <Markdown text={body} />}
    </div>
    {long && <button type="button" className="link" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>{open ? 'Свернуть' : 'Развернуть'}</button>}
    {receipt && <details><summary>Ответ инструмента</summary><pre>{safeToolText(receipt)}</pre></details>}
  </section>
}
