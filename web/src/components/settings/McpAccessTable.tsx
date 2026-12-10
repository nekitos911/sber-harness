import { Fragment, useId, useState, type ReactNode } from 'react'
import { Check, MoreHorizontal, Plus, RefreshCw, Server } from 'lucide-react'

export type McpEntry = {
  id: string; name: string; source?: string; scope?: string | null; connectionRef?: string
  enabled?: boolean; available?: boolean; workerAvailable?: boolean
  chatConfigurable?: boolean; teamConfigurable?: boolean; reason?: string | null; transport?: string | null
  roles?: ('tasks' | 'pr')[]; reported?: string | null
}
const sources: Record<string, string> = {
  user: 'GigaCode', project: 'Проект', agent: 'Профиль', provider: 'Сессия CLI',
  'managed-agent': 'Профиль', 'harness-config': 'Harness', 'harness-imported': 'Импорт из GigaCode',
}
type Access = { checked: boolean; disabled: boolean; change: (on: boolean) => void }
function AccessCell({ label, access }: { label: string; access: Access }) {
  return <td className="mcp-table-permission"><label className="mcp-cell-check">
    <input type="checkbox" aria-label={label} checked={access.checked} disabled={access.disabled} onChange={e => access.change(e.currentTarget.checked)} />
    <span aria-hidden>{access.checked && <Check />}</span>
  </label></td>
}

export function McpAccessTable({ entries, access, details, refresh, refreshing, add }: {
  entries: McpEntry[]; access: (entry: McpEntry, team: boolean) => Access; details: (entry: McpEntry) => ReactNode
  refresh: () => void; refreshing: boolean; add?: () => void
}) {
  const [detailId, setDetailId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const id = useId()
  const filtered = entries.filter(m => !query.trim() || [m.name, sources[m.source ?? ''], m.scope].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  const n = entries.filter(m => access(m, false).checked).length
  return <div className="mcp-access-table">
    <div className="mcp-table-tools">
      <span>Серверов: {entries.length} · Для чатов: {n}</span>
      <button type="button" className="btn btn-ghost btn-sm" onClick={refresh} disabled={refreshing}>
        <RefreshCw aria-hidden />{refreshing ? 'Обновляем…' : 'Обновить'}
      </button>
    </div>
    {entries.length > 10 && <input className="input mcp-table-search" type="search" aria-label="Найти MCP-сервер" placeholder="Найти сервер" value={query} onChange={e => setQuery(e.target.value)} />}
    <table aria-label="Доступ к MCP-серверам"><thead><tr>
      <th scope="col">Сервер / источник</th><th scope="col">Чаты</th><th scope="col">Команда</th><th scope="col"><span className="sr-only">Параметры</span></th>
    </tr></thead><tbody>
      {filtered.map((m, i) => <Fragment key={m.id}><tr>
        <td><div className="mcp-table-server"><Server aria-hidden /><span>{m.name}<small>{sources[m.source ?? ''] || m.source || 'Источник не указан'}</small></span></div></td>
        <AccessCell label={m.name + ': для чатов'} access={access(m, false)} />
        <AccessCell label={m.name + ': для команды'} access={access(m, true)} />
        <td className="mcp-table-more"><button type="button" className="icon-btn icon-btn-sm" aria-label={'Параметры: ' + m.name}
          aria-expanded={detailId === m.id} aria-controls={detailId === m.id ? id + i : undefined}
          onClick={() => setDetailId(detailId === m.id ? null : m.id)}><MoreHorizontal aria-hidden /></button></td>
      </tr>{detailId === m.id && <tr><td colSpan={4} id={id + i} className="mcp-table-detail">{details(m)}</td></tr>}</Fragment>)}
    </tbody></table>
    {!filtered.length && <p className="muted">{query.trim() ? 'Совпадений нет.' : 'Серверы в этой области не найдены.'}</p>}
    {add && <button type="button" className="btn btn-ghost mcp-table-add" onClick={add}><Plus aria-hidden />Добавить сервер</button>}
  </div>
}
