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
type Availability = { scopeLabel: string; resources: Record<Stage, Resource | null> }

export function WorkflowTools({ agent, query, missing }: { agent: string; query: string; missing?: Stage }) {
  const [results, setResults] = useState<Availability | null>(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    let active = true
    setLoading(true)
    setError('')
    api<Availability>('GET', `/agents/${encodeURIComponent(agent)}/workflow-tools${query}`)
      .then((value) => { if (active) setResults(value) })
      .catch((e) => { if (active) setError(errorText(e)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [agent, query, retry])
  const found = Object.values(results?.resources ?? {}).filter(Boolean).length
  const needed = missing && !results?.resources[missing] ? names[missing] : ''
  return <section className="sb-workflow-tools" aria-label="Инструменты OpenSpec" aria-busy={loading}>
    <div className="sb-workflow-tools-head"><strong>OpenSpec</strong>
      <IconButton label="Проверить инструменты OpenSpec снова" icon={<RefreshCw />} disabled={loading} onClick={() => setRetry((n) => n + 1)} />
    </div>
    {results?.scopeLabel && <small className="muted">{results.scopeLabel}</small>}
    {error ? <p role="status">{error}</p> : loading ? <p role="status">Проверяем навыки и команды…</p>
      : !found ? <p className={needed ? 'field-warn' : 'muted'}>{needed && <TriangleAlert aria-hidden />}
        {needed ? `Для этой задачи отсутствует инструмент «${needed}».` : 'Навыки и команды OpenSpec не найдены. Обычные задачи доступны.'}</p>
      : <Disclosure summary={`Доступно операций: ${found} из ${Object.keys(names).length}`}>
          {Object.entries(names).map(([stage, label]) => {
            const resource = results?.resources[stage as Stage]
            return <div key={stage} className="sb-workflow-tool"><span>{label}</span>
              <span className={stage === missing && !resource ? 'field-warn' : 'muted'} title={resource?.file}>
                {resource ? (resource.kind === 'command' ? '/' : '') + resource.name : 'Не найдено'}
              </span></div>
          })}
        </Disclosure>}
    {found > 0 && !!needed && !loading && !error && <p className="field-warn"><TriangleAlert aria-hidden />Для задачи нужен инструмент «{needed}».</p>}
    {results && !loading && !error && found < Object.keys(names).length && <Disclosure summary="Как подключить OpenSpec">
      <p>Если OpenSpec уже установлен, откройте терминал нужного проекта и выполните <code>openspec init</code> для подключения инструментов агента.
        Для расширенного набора, включая проверку, выберите профиль через <code>openspec config profile</code> и примените его командой <code>openspec update</code>.</p>
      <a href="https://github.com/Fission-AI/OpenSpec#quick-start" target="_blank" rel="noreferrer noopener">Инструкция по установке OpenSpec</a>
    </Disclosure>}
  </section>
}
