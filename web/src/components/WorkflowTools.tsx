import { useEffect, useId, useState } from 'react'
import { ChevronDown, RefreshCw, Search, TriangleAlert } from 'lucide-react'
import { api, errorText } from '../api'
import type { Session } from '../types'
import { Disclosure, IconButton } from './ui'

type Stage = NonNullable<NonNullable<Session['nativeWorkflow']>['missingResource']>
const names: Record<Stage, string> = {
  explore: 'Исследование', propose: 'Новая спецификация', continue: 'Следующий артефакт', update: 'Обновление SDD',
  apply: 'Реализация', verify: 'Проверка реализации',
}
type Resource = { kind: 'skill' | 'command'; name: string; file: string; stage?: string }
const operations: Record<string, string> = {
  explore: 'Исследование', propose: 'Предложение', new: 'Новое изменение', continue: 'Следующий артефакт',
  ff: 'Подготовка комплекта', update: 'Обновление', apply: 'Реализация', verify: 'Проверка', sync: 'Синхронизация',
  archive: 'Архивация', 'bulk-archive': 'Групповая архивация', onboard: 'Знакомство с OpenSpec',
}
const order = Object.keys(operations)

function Catalog({ catalog }: { catalog: Resource[] }) {
  const [kind, setKind] = useState<Resource['kind'] | null>(null)
  const [search, setSearch] = useState('')
  const listId = useId()
  const group = catalog.filter(r => r.kind === kind)
  const label = (r: Resource) => operations[r.stage ?? ''] || r.name
  const matches = group.filter(r => (r.name + ' ' + label(r)).toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => (order.indexOf(a.stage ?? '') + 1 || 99) - (order.indexOf(b.stage ?? '') + 1 || 99) || a.name.localeCompare(b.name))
  return <div className="spec-catalog">
    <div className="spec-catalog-switches" role="group" aria-label="Каталог OpenSpec">
      {(['command', 'skill'] as const).map(type => {
        const n = catalog.filter(r => r.kind === type).length
        return <button type="button" key={type} disabled={!n} aria-expanded={kind === type} aria-controls={listId}
          onClick={() => { setKind(kind === type ? null : type); setSearch('') }}>
          {type === 'command' ? 'Команды' : 'Навыки'} <span className="num">{n}</span><ChevronDown aria-hidden />
        </button>
      })}
    </div>
    <div id={listId} hidden={!kind} className="spec-catalog-body">
      {group.length > 8 && <label className="spec-catalog-filter">
        <Search aria-hidden /><input type="search" value={search} aria-label="Поиск по названию или назначению"
          placeholder={kind === 'command' ? 'Найти команду' : 'Найти навык'} onChange={event => setSearch(event.currentTarget.value)} />
      </label>}
      {kind && (matches.length ? <ul className="spec-catalog-list" aria-label={kind === 'command' ? 'Команды OpenSpec' : 'Навыки OpenSpec'}>
        {matches.map(r => <li key={r.name}><details>
          <summary><span>{label(r)}</span><code>{kind === 'command' && '/'}{r.name}</code></summary>
          <div className="spec-catalog-source">Файл <code>{r.file}</code></div>
        </details></li>)}
      </ul> : <p className="muted" role="status">Совпадений нет.</p>)}
    </div>
  </div>
}
type Facilities = {
  commands: { turn: number; names: string[] } | null
  hooks: { source: string; event: string; state: 'configured' | 'disabled' }[]
  mcp: { name: string; status: string }[]
}
type Availability = { scopeLabel: string; resources: Record<Stage, Resource | null>; catalog?: Resource[]; facilities?: Facilities }
const scopeNames: Record<string, string> = { user: 'пользователь', project: 'проект', agent: 'агент' }
const mcpStates: Record<string, string> = { connected: 'подключён', configured: 'настроен', disconnected: 'отключён', failed: 'ошибка' }

export function WorkflowTools({ agent, query, missing }: { agent: string; query: string; missing?: Stage }) {
  const [results, setResults] = useState<Availability | null>(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    let active = true
    setLoading(true)
    setResults(null)
    setError('')
    api<Availability>('GET', `/agents/${encodeURIComponent(agent)}/workflow-tools${query}${query ? '&' : '?'}catalog=1`)
      .then((value) => { if (active) setResults(value) })
      .catch((e) => { if (active) setError(errorText(e)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [agent, query, retry])
  const found = Object.values(results?.resources ?? {}).filter(Boolean).length
  const catalog = results?.catalog ?? Object.entries(results?.resources ?? {}).flatMap(([stage, r]) => r ? [{ ...r, stage }] : [])
  const needed = missing && !results?.resources[missing] ? names[missing] : ''
  const facilities = results?.facilities
  return <section className="sb-workflow-tools" aria-label="Инструменты OpenSpec" aria-busy={loading}>
    <div className="sb-workflow-tools-head"><span className="spec-catalog-title">OpenSpec</span>
      {!!catalog.length && <span className="spec-stage-count num" aria-label={`Доступно этапов: ${found} из ${Object.keys(names).length}`}>{found}/{Object.keys(names).length} этапов</span>}
      <IconButton label="Проверить инструменты OpenSpec снова" icon={<RefreshCw />} disabled={loading} onClick={() => setRetry((n) => n + 1)} />
    </div>
    {results?.scopeLabel && <span className="spec-catalog-scope">{results.scopeLabel === 'Настройки агента и пользователя' ? 'Общие настройки' : results.scopeLabel}</span>}
    {error ? <p role="status">{error}</p> : loading ? <p role="status">Проверяем навыки и команды…</p>
      : !catalog.length ? <p className="muted">В этой области навыки и команды OpenSpec не найдены.</p>
      : <Catalog key={agent + query} catalog={catalog} />}
    {needed && !loading && !error && <p className="field-warn"><TriangleAlert aria-hidden />Для задачи нужен инструмент «{needed}».</p>}
    {facilities && (facilities.commands?.names.length || facilities.hooks.length || facilities.mcp.length) ? (
      <Disclosure summary="Возможности текущего чата">
        <ul className="workflow-catalog">
          {facilities.commands?.names.map(name => <li key={'cmd-' + name}>/{name}</li>)}
          {facilities.hooks.map(h => <li key={h.source + h.event}>{h.event} · {scopeNames[h.source]} · {h.state === 'disabled' ? 'отключён' : 'настроен'}</li>)}
          {facilities.mcp.map(m => <li key={'mcp-' + m.name}>{m.name} · {mcpStates[m.status] ?? m.status}</li>)}
        </ul>
      </Disclosure>
    ) : null}
  </section>
}
