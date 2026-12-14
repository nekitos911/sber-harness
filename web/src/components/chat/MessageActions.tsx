import type { ReactNode } from 'react'
import type { MessageReply } from '../../types'
import { CornerUpLeft, ArrowUpRight, Copy, X } from 'lucide-react'
import { copy } from '../WorktreeMenu'
import { IconButton } from '../ui'
import { safeToolText } from '../../lib/toolRun'

export function CopyTextButton({ text, what = 'текст', label = 'Скопировать текст' }: { text: string | (() => string); what?: string; label?: string }) {
  return <IconButton size="sm" label={label} icon={<Copy />} onClick={() => void copy(safeToolText(typeof text === 'function' ? text() : text), what)} />
}

const clockTime = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' })

export function MessageActions({ children, at, status }: { children?: ReactNode; at?: number; status?: string }) {
  const date = at && Number.isFinite(at) ? new Date(at) : null
  return <div className="msg-actions" role="group" aria-label="Действия с сообщением">
    {children}
    {date && <time dateTime={date.toISOString()} title={[date.toLocaleString('ru-RU'), status].filter(Boolean).join(' · ')}>{clockTime.format(date)}</time>}
  </div>
}

export function ReplyPreview({ sessionId, reply, remove }: { sessionId: string; reply: MessageReply; remove?: () => void }) {
  return <div className="reply-preview" data-excerpt={reply.excerpt || undefined}>
    <button type="button" className="reply-source" aria-label="Перейти к исходному сообщению" aria-description={reply.text} data-tip={reply.text} data-tip-trunc
      onClick={() => window.dispatchEvent(new CustomEvent('harness:goto', { detail: { sessionId, messageId: reply.id } }))}>
      {!reply.excerpt && <><CornerUpLeft aria-hidden /><strong>{reply.author === 'user' ? 'Ваше сообщение' : 'Ответ агенту'}</strong></>}
      <span className={reply.excerpt ? 'reply-excerpt' : 'ellipsis'}>{reply.text}</span>
      {!reply.excerpt && <ArrowUpRight aria-hidden />}
    </button>
    {remove && <IconButton size="sm" label="Отменить ответ" icon={<X />} onClick={remove} />}
  </div>
}
