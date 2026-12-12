import { Fragment, useId, useState, type ReactNode } from 'react'
import { Check, MoreHorizontal, Plus, RefreshCw, Server } from 'lucide-react'
import { MoreRows } from '../ScrollList'
import { mcpObservation } from '../../lib/mcpPresentation'

export type McpEntry = {
  id: string; name: string; source?: string; scope?: string | null; connectionRef?: string
  enabled?: boolean; available?: boolean; workerAvailable?: boolean
  shadowed?: string[]
  chatConfigurable?: boolean; teamConfigurable?: boolean; reason?: string | null; transport?: string | null
  roles?: ('tasks' | 'pr')[]; reported?: string | null
  verified?: { state: string; checkedAt: number | null } | null
}
const sources: Record<string, string> = {
  user: 'GigaCode · глобально', project: 'Проект', agent: 'Профиль CLI', provider: 'Сессия CLI',
  'managed-agent': 'Инструменты агентов', 'harness-config': 'Harness', 'harness-imported': 'Импорт из GigaCode',
}
const integrations = { tasks: 'Трекер задач', pr: 'Пулл-реквесты' }
const sourceLabel = (entry: McpEntry) => sources[entry.source ?? ''] || entry.source || 'Источник не указан'
const applicationLabel = (entry: McpEntry) => (entry.roles ?? []).map(role => integrations[role]).join(' · ')
type Access = { checked: boolean; disabled: boolean; state: string; reason: string; change: (on: boolean) => void }
function AccessCell({ label, access, title }: { label: string; access: Access; title: string }) {
  return <td className="mcp-table-permission"><small className="mcp-compact-label" aria-hidden>{title}</small>
    <label className="mcp-cell-check" data-tip={access.reason}>
    <input type="checkbox" aria-label={label} aria-description={access.reason} checked={access.checked} disabled={access.disabled} onChange={e => access.change(e.currentTarget.checked)} />
    <span aria-hidden>{access.checked && <Check />}</span>
  </label>{access.state !== 'Наследуется' && <small className="mcp-access-state">{access.state}</small>}</td>
}

export function McpAccessTable({ help, entries, access, details, refresh, refreshing, add }: {
  help?: ReactNode; entries: McpEntry[]; access: (entry: McpEntry, team: boolean) => Access; details: (entry: McpEntry) => ReactNode
  refresh: () => void; refreshing: boolean; add?: () => void
}) {
  const [detailId, setDetailId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(32)
  const id = useId()
  const search = query.trim().toLowerCase()
  const filtered = entries.filter(m => !search || [
    m.name, m.transport, sourceLabel(m), applicationLabel(m), m.scope, m.reason, m.shadowed, mcpObservation(m), access(m, false).state, access(m, true).state,
  ].join(' ').toLowerCase().includes(search))
  return <div className="mcp-access-table">
    <div className="mcp-table-tools">
      <strong><Server size={15} aria-hidden />Серверы MCP{help}</strong>
      {search && <span role="status">Найдено {filtered.length}</span>}
      {add && entries.length > 0 && <button type="button" className="btn btn-sm" onClick={add}><Plus aria-hidden />Добавить сервер</button>}
      <button type="button" className="btn btn-sm" onClick={refreshing ? undefined : refresh} aria-disabled={refreshing} aria-busy={refreshing}>
        <RefreshCw aria-hidden />Обновить
      </button>
    </div>
    {entries.length > 0 && <>
    <input className="input mcp-table-search" type="search" aria-label="Найти MCP-сервер" placeholder="Имя, источник или состояние" value={query} onChange={e => { setQuery(e.target.value); setLimit(32) }} />
    <div className="mcp-table-scroll" tabIndex={filtered.length > 6 ? 0 : undefined} role="region" aria-label="Список серверов">
    <table aria-label="Доступ к MCP-серверам"><thead><tr>
      <th scope="col">Сервер</th><th scope="col">Чаты</th><th scope="col">Исполнители</th><th scope="col"><span className="sr-only">Параметры</span></th>
    </tr></thead><tbody>
      {filtered.slice(0, limit).map((m, i) => <Fragment key={m.id}><tr>
        <td><div className="mcp-table-server"><Server aria-hidden /><span>{m.name}<small>
          {[sourceLabel(m), m.scope?.split(/[\\/]/).at(-1), applicationLabel(m), m.reason, (m.reported || m.verified?.checkedAt || m.enabled === false) && mcpObservation(m)].filter(Boolean).join(' · ')}
        </small>{!!m.shadowed?.length && <small>Другие источники · {m.shadowed.length}</small>}</span></div></td>
        <AccessCell title="Чаты" label={m.name + ': для чатов'} access={access(m, false)} />
        <AccessCell title="Исполнители" label={m.name + ': доступ исполнителей'} access={access(m, true)} />
        <td className="mcp-table-more"><button type="button" className="icon-btn icon-btn-sm" aria-label={'Параметры: ' + m.name}
          aria-expanded={detailId === m.id} aria-controls={detailId === m.id ? id + i : undefined}
          onClick={() => setDetailId(detailId === m.id ? null : m.id)}><MoreHorizontal aria-hidden /></button></td>
      </tr>{detailId === m.id && <tr><td colSpan={4} id={id + i} className="mcp-table-detail">
        <p className="mcp-connection-status">{mcpObservation(m)}
          {!!m.verified?.checkedAt && <> · Проверка приложения {new Date(m.verified.checkedAt).toLocaleString('ru-RU')}</>}
        </p>
        {m.shadowed?.map((source, index) => <p className="extension-selected-path" key={index}>Ниже по приоритету · {source}</p>)}
        {details(m)}</td></tr>}</Fragment>)}
    </tbody></table>{filtered.length > limit && <MoreRows onMore={() => setLimit(n => n + 32)} />}</div></>}
    {!filtered.length && <div className="extension-empty" role="status">
      <Server aria-hidden />
      <strong>{entries.length ? 'Совпадений нет' : 'Нет MCP-серверов для агентов'}</strong>
      {entries.length ? <button type="button" className="btn btn-ghost btn-sm" onClick={() => setQuery('')}>Сбросить поиск</button>
        : <p>{add ? 'Добавьте сервер, чтобы открыть его инструменты чатам и исполнителям.' : 'Проверьте подключения в глобальных настройках выбранного профиля.'}</p>}
      {add && !entries.length && <button type="button" className="btn btn-sm mcp-table-add" onClick={add}><Plus aria-hidden />Добавить сервер</button>}
    </div>}
  </div>
}
