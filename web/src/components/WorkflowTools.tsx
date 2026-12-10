import { useEffect, useState } from 'react'
import { RefreshCw, TriangleAlert } from 'lucide-react'
import { api, errorText } from '../api'
import type { Session } from '../types'
import { Disclosure, IconButton } from './ui'

type Stage = NonNullable<NonNullable<Session['nativeWorkflow']>['missingResource']>
const names: Record<Stage, string> = {
  explore: 'Исследование', propose: 'Новая спецификация', continue: 'Следующий артефакт', update: 'Обновление SDD',
  apply: 'Реализация', verify: 'Проверка реализации',
}
type Resource = { kind: 'skill' | 'command'; name: string; file: string }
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
  const catalog = results?.catalog ?? Object.values(results?.resources ?? {}).filter((r): r is Resource => !!r)
  const needed = missing && !results?.resources[missing] ? names[missing] : ''
  const facilities = results?.facilities
  return <section className="sb-workflow-tools" aria-label="Инструменты OpenSpec" aria-busy={loading}>
    <div className="sb-workflow-tools-head"><strong>OpenSpec</strong>
      <IconButton label="Проверить инструменты OpenSpec снова" icon={<RefreshCw />} disabled={loading} onClick={() => setRetry((n) => n + 1)} />
    </div>
    {results?.scopeLabel && <small className="muted">{results.scopeLabel}</small>}
    {error ? <p role="status">{error}</p> : loading ? <p role="status">Проверяем навыки и команды…</p>
      : !catalog.length ? <p className="muted">В этой области навыки и команды OpenSpec не найдены.</p>
      : <>
        <p className="muted">Доступно этапов работы с SDD: {found} из {Object.keys(names).length}</p>
        {(['command', 'skill'] as const).map((kind) => {
          const items = catalog.filter((r) => r.kind === kind).sort((a, b) => a.name.localeCompare(b.name))
          return items.length > 0 && <Disclosure key={kind} summary={`${kind === 'command' ? 'Команды' : 'Навыки'} · ${items.length}`}>
            <ul className="workflow-catalog">{items.map((r) => <li key={r.name} title={r.file}><code>{kind === 'command' && '/'}{r.name}</code></li>)}</ul>
          </Disclosure>
        })}
      </>}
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
