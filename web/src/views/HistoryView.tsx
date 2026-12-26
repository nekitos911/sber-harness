import { useEffect, useMemo, useState } from 'react'
import { ChevronFirst, ChevronLast, ChevronLeft, ChevronRight, History } from 'lucide-react'
import { api, errorText, qs, tryApi } from '../api'
import { closeTab, tabKey, type Tab } from '../store'
import { adoptSession } from '../lib/actions'
import { loadHistory, useHistory } from '../lib/history'
import { basename, fullTime } from '../lib/format'
import { historyTitle } from '../lib/historyTitle'
import type { Message, Session } from '../types'
import { HistoryLoading } from '../components/HistoryList'
import { Button, IconButton } from '../components/ui'
import { MessageItem } from '../components/chat/MessageItem'
import { buildItems, ToolRun, TurnFiles } from '../components/chat/Turn'

type HistoryTab = Extract<Tab, { kind: 'history' }>
type HistoryPage = { items: Message[]; total: number }
const PAGE_SIZE = 80

/** A recording from the CLI that can be imported without taking ownership. */
export function HistoryView({ tab, owner }: { tab: HistoryTab; owner: string }) {
  return <HistoryRecord key={`${tab.cwd}:${tabKey(tab)}`} tab={tab} owner={owner} />
}

function HistoryRecord({ tab, owner }: { tab: HistoryTab; owner: string }) {
  const [page, setPage] = useState<(HistoryPage & { offset: number }) | null>(null)
  const [offset, setOffset] = useState(0)
  const [retry, setRetry] = useState(0)
  const messages = page?.items
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const loadPage = (next: number) => {
    if (next !== offset) setOffset(next)
    else if (error) setRetry(n => n + 1)
  }
  useEffect(() => {
    const request = new AbortController()
    setError(null)
    const query = qs({ cwd: tab.cwd, limit: PAGE_SIZE, offset })
    api<HistoryPage | Message[]>('GET', `/history/${encodeURIComponent(tab.agent)}/${encodeURIComponent(tab.id)}/messages${query}`, undefined, { signal: request.signal, timeoutMs: 30000 })
      .then((result) => {
        if (request.signal.aborted) return
        // A running older server returns an array. Keep only the displayed page in the view.
        const data = Array.isArray(result) ? { items: result.slice(offset, offset + PAGE_SIZE), total: result.length } : result
        if (!Array.isArray(data?.items) || !Number.isSafeInteger(data.total) || data.total < 0) throw new Error('Сервер вернул неполные данные.')
        if (offset > 0 && offset >= data.total) { setOffset(0); return }
        setPage({ ...data, offset })
      }).catch((e) => { if (!request.signal.aborted) setError(errorText(e)) })
    return () => request.abort()
  }, [tab.agent, tab.id, tab.cwd, offset, retry])
  const record = useHistory(tab.cwd)?.find(h => h.id === tab.id && h.agent === tab.agent)
  const date = record?.updatedAt ?? record?.startedAt
  const title = historyTitle(record?.title || tab.title, tab.id, record?.file)
  const items = useMemo(() => buildItems(messages ?? [], null, null), [messages])
  const last = page ? Math.floor((page.total - 1) / PAGE_SIZE) * PAGE_SIZE : 0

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
        {page && last > 0 && <nav className="row" aria-label="Страницы истории" aria-busy={offset !== page.offset && !error}>
          <IconButton size="sm" label="В начало истории" disabled={!page.offset} icon={<ChevronFirst />} onClick={() => loadPage(0)} />
          <IconButton size="sm" label="Предыдущие сообщения" disabled={!page.offset} icon={<ChevronLeft />} onClick={() => loadPage(page.offset - PAGE_SIZE)} />
          <span className="num" aria-live="polite">{page.offset + 1}–{page.offset + page.items.length} из {page.total}</span>
          <IconButton size="sm" label="Следующие сообщения" disabled={page.offset >= last} icon={<ChevronRight />} onClick={() => loadPage(page.offset + PAGE_SIZE)} />
          <IconButton size="sm" label="В конец истории" disabled={page.offset >= last} icon={<ChevronLast />} onClick={() => loadPage(last)} />
        </nav>}
        {!record?.raw &&
          <Button variant={error ? 'secondary' : 'primary'} size="sm" busy={busy} disabled={!record} onClick={() => void importRecord()}>Импортировать историю</Button>}
      </div>
      {error && <p className="field-error row" role="alert">
        <span>Не удалось загрузить сообщения. {error}</span>
        <Button size="sm" variant="primary" onClick={() => loadPage(offset)}>Повторить загрузку</Button>
      </p>}
      <div className="chat-scroll" key={page?.offset ?? 0}>
        <div className="chat-col">
          {!messages && !error && <HistoryLoading rows={6} label="Загрузка сессии…" />}
          {messages?.length === 0 && <p className="muted">В этой записи нет сообщений.</p>}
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
