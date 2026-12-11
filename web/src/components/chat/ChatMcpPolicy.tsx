import { useEffect, useState } from 'react'
import { api, errorText } from '../../api'
import type { Session } from '../../types'
import { mcpCatalogRows, type McpCatalogScope } from '../../lib/mcpPresentation'

type PolicyRow = { id: string; name: string; catalogScope?: McpCatalogScope; enabled?: boolean; available?: boolean; reason?: string | null }

/** Mount only inside the open session diagnostics. The catalogue endpoint performs passive discovery. */
export function ChatMcpPolicy({ session }: { session: Session }) {
  const [policy, setPolicy] = useState<PolicyRow[] | null>(null)
  const [error, setError] = useState('')
  const { agent, id } = session
  useEffect(() => {
    const request = new AbortController()
    api<{ extensions: { mcp: PolicyRow[] } }>('GET', '/agents/' + encodeURIComponent(agent) +
      '/workflow-tools?extensions=1&sessionId=' + encodeURIComponent(id), undefined, { signal: request.signal })
      .then(reply => { if (!request.signal.aborted) setPolicy(mcpCatalogRows(reply.extensions.mcp)) },
        cause => { if (!request.signal.aborted) setError(errorText(cause)) })
    return () => request.abort()
  }, [agent, id])
  return <section className="mcp-session-policy">
    <strong>Доступ в этом чате</strong>
    {error ? <p role="alert">{error}</p> : policy === null ? <p role="status">Читаем настройки…</p>
      : !policy.length ? <p>Прямые подключения для этого чата не обнаружены.</p>
      : policy.map(row => {
        const observed = session.mcpStatus?.find(m => m.name === row.name)
        const label = row.enabled === false ? 'Выключен' : row.available === true ? 'Разрешён' : row.reason || 'Доступ не подтверждён'
        return <details key={row.id}><summary><span className="mono">{row.name}</span> · {label}</summary>
          {row.reason && row.reason !== label && <p>{row.reason}</p>}
          {observed?.listed?.length ? <p>CLI объявил инструменты: {observed.listed.join(', ')}</p> : <p>CLI не сообщил список инструментов.</p>}
          {!!observed?.used?.length && <p>Успешные вызовы: {observed.used.join(', ')}</p>}
          {!!observed?.observedAt && <small>Последнее наблюдение · {new Date(observed.observedAt).toLocaleString('ru-RU')}</small>}
        </details>
      })}
  </section>
}
