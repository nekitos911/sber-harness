import { Fragment, useId, useState, type ReactNode } from 'react'
import { Check, MoreHorizontal, Plus, RefreshCw, Server } from 'lucide-react'
import { mcpObservation } from '../../lib/mcpPresentation'

export type McpEntry = {
  id: string; name: string; source?: string; scope?: string | null; connectionRef?: string
  enabled?: boolean; available?: boolean; workerAvailable?: boolean
  chatConfigurable?: boolean; teamConfigurable?: boolean; reason?: string | null; transport?: string | null
  roles?: ('tasks' | 'pr')[]; reported?: string | null
  verified?: { state: string; checkedAt: number | null } | null
}
const sources: Record<string, string> = {
  user: 'GigaCode', project: 'Проект', agent: 'Профиль', provider: 'Сессия CLI',
  'managed-agent': 'Профиль', 'harness-config': 'Harness', 'harness-imported': 'Импорт из GigaCode',
}
const integrations = { tasks: 'OneWork', pr: 'SourceControl' }
const sourceLabel = (entry: McpEntry) => sources[entry.source ?? ''] || entry.source || 'Источник не указан'
const applicationLabel = (entry: McpEntry) => (entry.roles ?? []).map(role => integrations[role]).join(' · ')
type Access = { checked: boolean; disabled: boolean; state: string; reason: string; change: (on: boolean) => void }
function AccessCell({ label, access }: { label: string; access: Access }) {
  return <td className="mcp-table-permission"><label className="mcp-cell-check" data-tip={access.reason}>
    <input type="checkbox" aria-label={label} aria-description={access.reason} checked={access.checked} disabled={access.disabled} onChange={e => access.change(e.currentTarget.checked)} />
    <span aria-hidden>{access.checked && <Check />}</span>
  </label>{access.state !== 'Наследуется' && <small className="mcp-access-state">{access.state}</small>}</td>
}

export function McpAccessTable({ entries, access, details, refresh, refreshing, add }: {
  entries: McpEntry[]; access: (entry: McpEntry, team: boolean) => Access; details: (entry: McpEntry) => ReactNode
  refresh: () => void; refreshing: boolean; add?: () => void
}) {
  const [detailId, setDetailId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const id = useId()
  const filtered = entries.filter(m => !query.trim() || [
    m.name, sourceLabel(m), applicationLabel(m), m.scope, mcpObservation(m), access(m, false).state, access(m, true).state,
  ].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  const n = entries.filter(m => access(m, false).checked).length
  return <div className="mcp-access-table">
    <div className="mcp-table-tools">
      <span>Серверов: {entries.length} · Для чатов: {n}</span>
      <button type="button" className="btn btn-ghost btn-sm" onClick={refresh} disabled={refreshing}>
        <RefreshCw aria-hidden />{refreshing ? 'Обновляем…' : 'Обновить'}
      </button>
    </div>
    <input className="input mcp-table-search" type="search" aria-label="Найти MCP-сервер" placeholder="Имя, источник или состояние" value={query} onChange={e => setQuery(e.target.value)} />
    <table aria-label="Доступ к MCP-серверам"><thead><tr>
      <th scope="col">Сервер / источник</th><th scope="col">Чаты</th><th scope="col">Команда</th><th scope="col"><span className="sr-only">Параметры</span></th>
    </tr></thead><tbody>
      {filtered.map((m, i) => <Fragment key={m.id}><tr>
        <td><div className="mcp-table-server"><Server aria-hidden /><span>{m.name}<small>
          {[sourceLabel(m), applicationLabel(m), mcpObservation(m)].filter(Boolean).join(' · ')}
        </small></span></div></td>
        <AccessCell label={m.name + ': для чатов'} access={access(m, false)} />
        <AccessCell label={m.name + ': для команды'} access={access(m, true)} />
        <td className="mcp-table-more"><button type="button" className="icon-btn icon-btn-sm" aria-label={'Параметры: ' + m.name}
          aria-expanded={detailId === m.id} aria-controls={detailId === m.id ? id + i : undefined}
          onClick={() => setDetailId(detailId === m.id ? null : m.id)}><MoreHorizontal aria-hidden /></button></td>
      </tr>{detailId === m.id && <tr><td colSpan={4} id={id + i} className="mcp-table-detail">{details(m)}</td></tr>}</Fragment>)}
    </tbody></table>
    {!filtered.length && <p className="muted" role="status">{query.trim() ? 'Совпадений нет.' : 'У профиля нет агентских MCP в этой области.'}</p>}
    {add && <button type="button" className="btn btn-ghost mcp-table-add" onClick={add}><Plus aria-hidden />Добавить сервер</button>}
  </div>
}
