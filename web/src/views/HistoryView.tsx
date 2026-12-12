import { useEffect, useMemo, useState } from 'react'
import { History } from 'lucide-react'
import { api, errorText, qs, tryApi } from '../api'
import { closeTab, tabKey, type Tab } from '../store'
import { adoptSession } from '../lib/actions'
import { loadHistory, useHistory } from '../lib/history'
import { basename, fullTime } from '../lib/format'
import { historyTitle } from '../lib/historyTitle'
import type { Message, Session } from '../types'
import { HistoryLoading } from '../components/HistoryList'
import { Button } from '../components/ui'
import { MessageItem } from '../components/chat/MessageItem'
import { buildItems, ToolRun, TurnFiles } from '../components/chat/Turn'

type HistoryTab = Extract<Tab, { kind: 'history' }>

/** A recording from the CLI that can be imported without taking ownership. */
export function HistoryView({ tab, owner }: { tab: HistoryTab; owner: string }) {
  return <HistoryRecord key={`${tab.cwd}:${tabKey(tab)}`} tab={tab} owner={owner} />
}

function HistoryRecord({ tab, owner }: { tab: HistoryTab; owner: string }) {
  const [messages, setMessages] = useState<Message[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let live = true
    api<Message[]>('GET', `/history/${encodeURIComponent(tab.agent)}/${encodeURIComponent(tab.id)}/messages${qs({ cwd: tab.cwd })}`)
      .then((m) => { if (live) setMessages(Array.isArray(m) ? m : []) }, (e) => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [tab.agent, tab.id, tab.cwd])
  const record = useHistory(tab.cwd)?.find(h => h.id === tab.id && h.agent === tab.agent)
  const date = record?.updatedAt ?? record?.startedAt
  const title = historyTitle(record?.title || tab.title, tab.id, record?.file)
  const items = useMemo(() => buildItems(messages ?? [], null, null), [messages])

  const importRecord = async () => {
    setBusy(true)
    const s = await tryApi<Session>('POST', `/history/${encodeURIComponent(tab.agent)}/${encodeURIComponent(tab.id)}/continue`, { cwd: tab.cwd })
    setBusy(false)
    if (!s) return
    loadHistory(tab.cwd, true)
    adoptSession(s)
    closeTab(owner, tabKey(tab))
  }

  return (
    <div className="chat history-view">
      <header className="chat-head">
        <History aria-hidden className="st" />
        <span className="chat-title ellipsis" data-tip={title} data-tip-trunc>{title}</span>
      </header>
      <div className="history-banner" role="note">
        <div className="history-context">
          <strong data-tip={tab.cwd}>{basename(tab.cwd)}</strong>
          {date != null && <time dateTime={new Date(date).toISOString()}>{fullTime(date)}</time>}
          <span>Только чтение</span>
          <details className="history-details"><summary>Сведения</summary>
            <code>{tab.id}</code>{record?.model && <span>{record.model}</span>}
          </details>
        </div>
        {!record?.raw &&
          <Button variant="primary" size="sm" busy={busy} disabled={!record} onClick={() => void importRecord()}>Импортировать историю</Button>}
      </div>
      <div className="chat-scroll">
        <div className="chat-col">
          {!messages && !error && <HistoryLoading rows={6} label="Загрузка сессии…" />}
          {messages?.length === 0 && <p className="muted">В этой записи нет сообщений.</p>}
          {error && <p className="field-error">Не удалось прочитать сессию: {error}</p>}
          {items.map((it) => {
            switch (it.kind) {
              case 'msg': return <MessageItem key={it.key} m={it.m} until={it.until} />
              case 'tools': return <ToolRun key={it.key} msgs={it.msgs} cwd={tab.cwd} live={false} />
              case 'files': return <TurnFiles key={it.key} msgs={it.msgs} cwd={tab.cwd} />
              default: return null
            }
          })}
        </div>
      </div>
    </div>
  )
}
