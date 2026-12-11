import { useEffect, useState } from 'react'
import { api, errorText } from '../../api'
import { useStore } from '../../store'
import { Select } from '../ui'
import type { Session } from '../../types'

type Operation = { id: string; mode: string; connectionRef: string }
type Policy = {
  preview: boolean; role: string; readOnly: boolean; profile: string | null
  mcp: { name: string; source: string; direct: boolean; deferred: boolean; mediated: { id: string; mode: string }[]
    reported: string | null; reason: string | null; connectionState: string; connectionSource: string }[]
  scopedOperations: Operation[]
}

function observed(row: Policy['mcp'][number]) {
  if (row.connectionSource === 'backend_probe') return row.connectionState === 'connected' ? 'Проверен приложением' : 'Проверка приложения не прошла'
  if (row.connectionState === 'connected') return 'CLI подтвердил подключение'
  if (row.connectionState === 'configured') return 'Настроен в CLI'
  if (row.connectionState === 'disconnected' || row.connectionState === 'failed') return 'CLI сообщил о сбое подключения'
  return 'Подключение не подтверждено'
}

const roles: Record<string, string> = { worker: 'исполнитель', reviewer: 'ревьюер', researcher: 'исследователь', coordinator: 'координатор', solo: 'самостоятельный чат' }

/** The same passive, scope-checked projection powers the chat and the agent's discovery tool. */
export function ChatMcpPolicy({ session }: { session: Session }) {
  const [selected, setSelected] = useState('')
  const node = session.orchestrationPlan?.nodes.find(n => n.id === selected)
  const assigned = useStore(st => node?.sessionId ? st.sessions.find(s => s.id === node.sessionId) : undefined)
  const subject = node ? assigned : session
  const [result, setResult] = useState<{ key: string; policy?: Policy; error?: string }>()
  const key = JSON.stringify([session.id, node?.id, node?.sessionId, session.orchestrationPlan?.revision, node?.state, subject?.mcpStatus, subject?.readOnly, subject?.approvalMode])
  const url = '/sessions/' + encodeURIComponent(session.id) + '/mcp-discovery' + (node ? '?nodeId=' + encodeURIComponent(node.id) : '')
  useEffect(() => {
    const controller = new AbortController()
    api<Policy>('GET', url, undefined, { signal: controller.signal }).then(
      policy => { if (!controller.signal.aborted) setResult({ key, policy }) },
      cause => { if (!controller.signal.aborted) setResult({ key, error: errorText(cause) }) },
    )
    return () => controller.abort()
  }, [url, key])
  const current = result?.key === key ? result : undefined
  const p = current?.policy
  return <section className="mcp-session-policy">
    <strong>Доступ MCP</strong>
    {!!session.orchestrationPlan?.nodes.length && <Select size="sm" label="Участник команды" value={node?.id ?? ''} onChange={setSelected}
      options={[{ value: '', label: 'Этот чат' }, ...session.orchestrationPlan.nodes.map(n => ({
        value: n.id, label: [n.workspace, n.goal.split('\n')[0]].filter(Boolean).join(' · '),
      }))]} />}
    {current?.error ? <p role="alert">{current.error}</p> : !p ? <p role="status">Загружаем права…</p> : <>
      <p>{p.preview ? 'Предпросмотр' : 'Текущий доступ'} · {roles[p.role] || p.role}{p.profile && ' · ' + p.profile}{p.readOnly && ' · только чтение'}</p>
      {!p.mcp.length && !p.scopedOperations.length && <p>Доступные подключения не обнаружены.</p>}
      {p.mcp.map((row, i) => {
        const usage = !p.preview && row.direct ? subject?.mcpStatus?.find(m => m.name === row.name) : undefined
        return <details key={row.source + ':' + row.name + ':' + i}>
        <summary><span className="mono">{row.name}</span> · {row.direct ? 'Разрешён напрямую' : row.deferred ? 'Отложен до запроса' : row.mediated.length ? 'Только через Harness' : 'Прямой доступ закрыт'}</summary>
        {row.reason && <p>{row.reason}</p>}
        {!!row.mediated.length && <p>Разрешённые операции: {row.mediated.map(op => op.id).join(', ')}</p>}
        <p>{p.preview ? 'Наблюдений будущего процесса пока нет.' : observed(row)}</p>
        {!!usage?.listed?.length && <p>CLI объявил инструментов: {usage.listed.length}</p>}
        {!!usage?.used?.length && <p>Наблюдались успешные вызовы · {usage.used.length}</p>}
      </details>})}
      {!!p.scopedOperations.length && <details><summary>Операции через Harness · {p.scopedOperations.length}</summary>
        {p.scopedOperations.map(op => <p key={op.id}><span className="mono">{op.id}</span> · {op.connectionRef}</p>)}
      </details>}
    </>}
  </section>
}
