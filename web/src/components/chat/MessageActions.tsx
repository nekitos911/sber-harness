import type { ReactNode } from 'react'
import { Copy } from 'lucide-react'
import { copy } from '../WorktreeMenu'
import { IconButton } from '../ui'
import { safeToolText } from '../../lib/toolRun'

export function CopyTextButton({ text, what = 'текст', label = 'Скопировать текст' }: { text: string; what?: string; label?: string }) {
  return <IconButton size="sm" label={label} icon={<Copy />} onClick={() => void copy(safeToolText(text), what)} />
}

const clockTime = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' })

export function MessageActions({ children, at, status }: { children?: ReactNode; at?: number; status?: string }) {
  const date = at && Number.isFinite(at) ? new Date(at) : null
  return <div className="msg-actions" role="group" aria-label="Действия с сообщением">
    {children}
    {date && <time dateTime={date.toISOString()} title={[date.toLocaleString('ru-RU'), status].filter(Boolean).join(' · ')}>{clockTime.format(date)}</time>}
  </div>
}
