import { useMemo, useState } from 'react'
import { History, Link2 } from 'lucide-react'
import { openSession, openTab, useStore, wtKey } from '../store'
import { basename, fullTime } from '../lib/format'
import { useHistory } from '../lib/history'
import { cliLive } from '../lib/sessionState'
import { historyTitle } from '../lib/historyTitle'
import { Skeleton } from './bits'

/** «История GigaCode»: chats the CLI recorded for this folder, newest first; a click opens one read-only. */
export function HistoryList({ cwd }: { cwd: string }) {
  const projects = useStore((s) => s.workspaces)
  const inventories = useStore((s) => s.worktrees)
  const sessions = useStore((s) => s.sessions)
  const list = useHistory(cwd)

  const [q, setQ] = useState('')
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase()
    return (list ?? []).filter((h) => !t || `${h.title} ${basename(h.cwd)} ${h.id} ${h.model ?? ''}`.toLowerCase().includes(t))
  }, [list, q])
  if (list === undefined) return <Skeleton rows={3} label="Загрузка истории…" />
  if (!list.length) return <p className="muted history-empty"><History aria-hidden />В этой папке пока нет сессий CLI.</p>
  return (
    <div className="history-list">
      {list.length > 5 && <input className="input" type="search" aria-label="Фильтр истории" placeholder="Фильтр" value={q} onChange={(e) => setQ(e.target.value)} />}
      {shown.map((h) => {
        const title = historyTitle(h.title, h.id, h.file)
        const linked = sessions.find((s) => s.id === h.linkedSessionId)
        const project = projects.find((p) => wtKey(p.path) === wtKey(h.cwd) || inventories[p.id]?.some((w) => wtKey(w.path) === wtKey(h.cwd)))
        const date = h.updatedAt ?? h.startedAt
        return <div key={`${h.agent}:${h.id}`}>
        <button type="button" className="history-row"
          onClick={() => (h.linkedSessionId ? openSession(h.linkedSessionId) : openTab({ kind: 'history', cwd: h.cwd, agent: h.agent, id: h.id, title }))}>
          <History aria-hidden />
          <span className="history-main">
            <span className="history-title ellipsis">{title}</span>
            <span className="history-meta">
              <span data-tip={h.cwd}>{[...new Set([project?.name, basename(h.cwd)].filter(Boolean))].join(" / ")}</span>
              <span>{h.agent} CLI</span>
              {date != null && <time dateTime={new Date(date).toISOString()}>{fullTime(date)}</time>}
              {h.model && <span className="mono">{h.model}</span>}
              <span>{h.messages} сообщ.</span>
              {h.linkedSessionId && <span className="history-linked"><Link2 aria-hidden />{linked && cliLive(linked) ? "внешняя CLI-сессия" : "связано с Harness"}</span>}
            </span>
          </span>
        </button>
        <details className="history-details"><summary>Технические сведения</summary><code>{h.id}</code></details>
        </div>
      })}
      {!shown.length && <p className="muted history-empty">Ничего не найдено.</p>}
    </div>
  )
}
