import { useMemo } from 'react'
import { History, Link2 } from 'lucide-react'
import { openSession, openTab, useStore, wtKey } from '../store'
import { basename, fullTime } from '../lib/format'
import { loadHistory, useHistory } from '../lib/history'
import { cliLive } from '../lib/sessionState'
import { historyTitle } from '../lib/historyTitle'
import { Skeleton } from './bits'
import { ScrollList } from './ScrollList'
import { useHistoryCutoff } from './WorkspaceParams'
import '../styles/worktree-home.css'

export const HistoryLoading = Skeleton

export function HistoryList({ cwd, excludeSessions }: { cwd: string; excludeSessions?: ReadonlySet<string> }) {
  const sessions = useStore(s => s.sessions)
  const list = useHistory(cwd)
  const cutoff = useHistoryCutoff()
  const error = useStore(s => s.historyErrors[wtKey(cwd)])
  const warning = error && <div className="wpanel-empty" role="alert">
    <strong>История не обновилась</strong><p>{error}</p>
    <button className="btn btn-sm" type="button" onClick={() => void loadHistory(cwd, true)}>Повторить</button>
  </div>
  const linked = useMemo(() => new Map(sessions.map(s => [s.id, s])), [sessions])
  const items = useMemo(() => list?.filter(h => !h.linkedSessionId || !excludeSessions?.has(h.linkedSessionId)), [list, excludeSessions])
  if (!items?.length && warning) return warning
  if (!items) return <HistoryLoading key={cwd} rows={3} label="Загрузка истории…" />
  if (!items.length) return <p className="muted history-empty">
    {list?.length ? 'Все записи уже есть в списке чатов.' : 'В этой папке пока нет записей GigaCode.'}
  </p>

  return (
    <div className="history-list" key={cwd}>
      {warning}
      <ScrollList items={items} older={h => {
        const chat = h.linkedSessionId && linked.get(h.linkedSessionId)
        const date = h.updatedAt ?? h.startedAt
        return !!date && date < cutoff && !(chat && (chat.status === 'running' || chat.waitingFor || chat.queued || chat.pinnedAt || cliLive(chat)))
      }} search={items.length > 5 ? {
        label: 'Поиск по истории',
        text: h => `${historyTitle(h.title, h.id, h.file)} ${h.cwd} ${h.id} ${h.model ?? ''}`,
      } : undefined} render={h => {
        const title = historyTitle(h.title, h.id, h.file)
        const session = h.linkedSessionId ? linked.get(h.linkedSessionId) : undefined
        const date = h.updatedAt ?? h.startedAt
        const Icon = h.linkedSessionId ? Link2 : History
        return (
          <div className="history-entry" key={`${h.agent}:${h.id}`}>
            <button type="button" className="history-row" data-tip={title} data-tip-trunc
              onClick={() => h.linkedSessionId ? openSession(h.linkedSessionId)
                : openTab({ kind: 'history', cwd: h.cwd, agent: h.agent, id: h.id, title })}>
              <Icon aria-hidden />
              <span className="history-main">
                <span className="history-title ellipsis">{title}</span>
                <span className="history-meta">
                  {wtKey(cwd) !== wtKey(h.cwd) && <span data-tip={h.cwd}>{basename(h.cwd)}</span>}
                  {date != null && <time dateTime={new Date(date).toISOString()}>{fullTime(date)}</time>}
                  <span>{h.messages} сообщ.</span>
                  {h.linkedSessionId && <span>{session && cliLive(session) ? 'Внешняя сессия' : 'Связанный чат'}</span>}
                </span>
              </span>
            </button>
            <details className="history-details">
              <summary aria-label={`Сведения о записи «${title}»`} data-tip="Сведения о записи">ID</summary>
              <code>{h.id}</code>
              {h.model && <span>{h.model}</span>}
            </details>
          </div>
        )
      }} />
    </div>
  )
}
