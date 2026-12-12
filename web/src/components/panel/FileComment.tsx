import { useMemo, useState } from 'react'
import { Send } from 'lucide-react'
import { tryApi } from '../../api'
import { getState, toast, useStore } from '../../store'
import { newChat } from '../../lib/actions'
import { commentMessage, pathFor } from '../../lib/agentComment'
import { Button, Select } from '../ui'
import { fileRecipient, fileRecipients, NEW_CHAT } from './fileRecipient'

export function FileComment({ cwd, path, from, to, snippet, onDone }: {
  cwd: string; path: string; from: number; to: number; snippet: string; onDone: () => void
}) {
  const file = cwd.replace(/[\\/]+$/, '') + '/' + path
  const sessions = useStore(s => s.sessions)
  const chats = useMemo(() => fileRecipients(sessions, cwd, file), [sessions, cwd, file])
  const [target, setTarget] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const selected = fileRecipient(target, chats)

  async function send() {
    if (busy || !note.trim()) return
    // A closed or archived chat must never turn into a different destination.
    const chat = fileRecipient(target, fileRecipients(getState().sessions, cwd, file))
    if (!chat) return
    const text = commentMessage({ path: chat === NEW_CHAT ? path : pathFor(chat.cwd, file), from, to, snippet, note })
    setBusy(true)
    try {
      if (chat === NEW_CHAT) await newChat({ cwd }, text)
      else {
        const result = await tryApi<{ queued?: boolean }>('POST', '/sessions/' + chat.id + '/messages', { text })
        if (!result) return
        toast((result.queued ? 'В очереди чата «' : 'Отправлено в чат «') + chat.title + '»')
      }
      onDone()
    } finally { setBusy(false) }
  }

  return <form className="agent-comment" onSubmit={e => { e.preventDefault(); void send() }}>
    <textarea className="input" rows={2} autoFocus aria-label="Что поправить агенту" value={note} disabled={busy}
      placeholder={'Что поправить ' + (from === to ? 'в строке ' + from : 'в строках ' + from + '–' + to)}
      onChange={e => setNote(e.target.value)}
      onKeyDown={e => {
        if (e.key === 'Escape') onDone()
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void send() }
      }} />
    <div className="agent-comment-bar">
      <Select size="sm" label="Какому чату отправить" placeholder="Выберите чат" disabled={busy}
        value={selected ? target : ''} onChange={setTarget}
        options={[...chats.map(chat => ({ value: chat.id, label: chat.title || chat.id,
          hint: chat.cwd + (chat.status === 'running' ? ' · в очередь' : '') })), { value: NEW_CHAT, label: 'Новый чат' }]} />
      {target && !selected && <span role="status">Чат недоступен. Выберите другой.</span>}
      <span className="grow" />
      <Button size="sm" variant="ghost" onClick={onDone} disabled={busy}>Отмена</Button>
      <Button size="sm" variant="primary" type="submit" icon={<Send />} busy={busy} disabled={!note.trim() || !selected}>Отправить</Button>
    </div>
  </form>
}
