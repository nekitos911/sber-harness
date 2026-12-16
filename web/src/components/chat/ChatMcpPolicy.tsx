import { TabVisible } from '../../lib/live'
import { useContext, useEffect, useState, useRef } from 'react'
import { api, errorText } from '../../api'
import { useStore, useFeature } from '../../store'
import { ConnectionState } from '../ConnectionState'
import { Bot, Network, ServerCog, Check, Circle, X, PlugZap, ChevronRight } from 'lucide-react'
import { isMcpStatus, mcpServers } from '../../lib/toolRun'
import { Popover, Select, Button } from '../ui'
import type { Session } from '../../types'

type Operation = { id: string; mode: string; connectionRef: string }
type Policy = {
  preview: boolean; role: string; readOnly: boolean; profile: string | null
  mcp: { name: string; catalogScope?: string; permissionReason?: string | null; source: string; direct: boolean; deferred: boolean; mediated: { id: string; mode: string }[]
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
function ChatMcpPolicy({ session, servers }: { session: Session; servers: Server[] }) {
  const [selected, setSelected] = useState('')
  const node = session.orchestrationPlan?.nodes.find(n => n.id === selected)
  const assigned = useStore(st => node?.sessionId ? st.sessions.find(s => s.id === node.sessionId) : undefined)
  const subject = node ? assigned : session
  const fullLead = subject?.canSelectOutput && subject.role === 'coordinator' &&
    ['auto', 'auto-full'].includes(subject.approvalPolicy?.requested ?? '') && !subject.acpRecovery
  const [result, setResult] = useState<{ key: string; policy?: Policy; error?: string }>()
  const key = JSON.stringify([session.id, node?.id, node?.sessionId, session.orchestrationPlan?.revision, node?.state, subject?.mcpStatus, subject?.readOnly, subject?.approvalMode, subject?.approvalPolicy?.requested])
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
  const application = p?.mcp.filter(row => row.catalogScope === 'application' || row.permissionReason === 'not_agent_connection' || (!row.catalogScope && row.reason === 'Отдельное подключение приложения')) ?? []
  const agent = p?.mcp.filter(row => !application.includes(row)) ?? []
  const extra = node ? [] : servers.filter(x => !agent.some(row => row.name === x.name))
  const rowView = (row: Policy['mcp'][number], i: number) => {
    const usage = !p?.preview && row.direct ? subject?.mcpStatus?.find(m => m.name === row.name) : undefined
    const live = node ? undefined : servers.find(x => x.name === row.name)
    const connected = live?.ok || (node && row.direct && row.connectionSource !== 'backend_probe' && row.connectionState === 'connected' && (subject?.warm || subject?.status === 'running'))
    const failed = live?.bad || ['failed', 'disconnected'].includes(row.connectionState)
    const state = row.deferred ? 'По запросу' : row.direct
      ? connected ? 'Подключён' : failed ? 'Нет связи' : 'Настроен'
      : row.mediated.length ? 'Через Harness' : application.includes(row) ? row.connectionState === 'connected' ? 'Проверен' : failed ? 'Нет связи' : 'Не проверен' : 'Отключён'
    return <details key={row.source + ':' + row.name + ':' + i}>
      <summary><ChevronRight aria-hidden /><span className="mono">{row.name}</span>
        <ConnectionState label={state} state={failed ? 'error' : connected || state === 'Проверен' ? 'ready' : row.deferred ? 'pending' : state === 'Отключён' ? 'off' : 'unknown'} /></summary>
      {row.reason && !application.includes(row) && <p>{row.reason}</p>}
      {!!row.mediated.length && <p>Операции · {row.mediated.map(op => op.id).join(', ')}</p>}
      {(row.direct || row.connectionSource === 'backend_probe') && <p>{p?.preview ? 'Статус появится после запуска.' : live?.reason || observed(row)}</p>}
      {application.includes(row) && !row.mediated.length && <p>Для функций приложения. Агенту напрямую не передаётся.</p>}
      {!!usage?.listed?.length && <p>Инструментов · {usage.listed.length}</p>}
      {!!usage?.used?.length && <p>Успешных вызовов · {usage.used.length}</p>}
    </details>
  }
  return <section className="mcp-session-policy">
    {!!session.orchestrationPlan?.nodes.length && <Select size="sm" label="Участник команды" value={node?.id ?? ''} onChange={setSelected}
      options={[{ value: '', label: 'Этот чат' }, ...session.orchestrationPlan.nodes.map(n => ({
        value: n.id, label: [n.workspace, n.goal.split('\n')[0]].filter(Boolean).join(' · '),
      }))]} />}
    {current?.error ? <><ServerList servers={node ? [] : servers} /><p role="alert">{current.error}</p></> : !p ? <p role="status">Загружаем подключения…</p> : <>
      <div className="mcp-kind"><Bot aria-hidden /><strong>Агент</strong><span className="muted">{p.preview ? 'До запуска' : roles[p.role] || p.role}{p.profile && ' · ' + p.profile}{fullLead ? ' · полный доступ' : p.readOnly && ' · чтение проекта'}</span></div>
      {!agent.length && !extra.length && <p className="mcp-none">Прямых подключений нет</p>}
      {agent.map(rowView)}
      <ServerList servers={extra} />
      {!!application.length && <details className="mcp-app"><summary className="mcp-kind"><ServerCog aria-hidden /><strong>Серверы приложения</strong><span className="muted">{application.length}</span><ChevronRight className="mcp-arrow" aria-hidden /></summary>
        {application.map(rowView)}
      </details>}
      {!!p.scopedOperations.length && <details><summary><ChevronRight aria-hidden />Операции через Harness · {p.scopedOperations.length}</summary>
        {p.scopedOperations.map(op => <p key={op.id}><span className="mono">{op.id}</span> · {op.connectionRef}</p>)}
      </details>}
    </>}
  </section>
}

type Server = { name: string; ok?: boolean; bad?: boolean; reason: string }

function ServerList({ servers }: { servers: Server[] }) {
  if (!servers.length) return null
  return <ul className="mcp-pop-list">{servers.map(x => <li key={x.name} data-bad={x.bad || undefined} data-unknown={!x.ok && !x.bad || undefined}>
    {x.ok ? <Check aria-hidden /> : x.bad ? <X aria-hidden /> : <Circle aria-hidden />}
    <span className="mono">{x.name}</span><span className="muted">{x.reason}</span>
  </li>)}</ul>
}

export function McpChip({ sessionId, reconnect }: { sessionId: string; reconnect?: () => void }) {
  const visible = useContext(TabVisible)
  const parentId = useStore((s) => { const x = s.sessions.find((y) => y.id === sessionId); return x?.virtual ? x.parentId ?? null : null })
  const ownId = parentId ?? sessionId
  const session = useStore((s) => s.sessions.find((x) => x.id === ownId), visible)
  const line = useStore((s) => {
    const list = s.messages[ownId] ?? []
    const turn = list.at(-1)?.turn
    for (let i = list.length - 1; i >= 0 && list[i].turn === turn; i--) {
      if (list[i].kind === 'system' && isMcpStatus(list[i].text)) return list[i]
    }
    return null
  }, visible)
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const latestLine = line && (session?.turnCount === undefined || line.turn === session.turnCount) ? line : null
  const current = session?.phase !== 'starting' && (session?.transport === 'acp'
    ? session?.warm || session?.status === 'running' : session?.status === 'running' && !!latestLine)
  const status = session?.mcpStatus
  const link = session?.harnessLink
  const servers = status?.filter(({ name }) => name !== 'harness').map(({ name, status }) => {
    const excluded = /^(disabled|excluded|denied|restricted)$/i.test(status)
    const reason = excluded ? 'Ограничен политикой'
      : /^(failed|error|disconnected|unavailable)$/i.test(status) ? 'Недоступен'
        : /^connected$/i.test(status) ? current ? 'Подключение подтверждено' : 'Подключался ранее'
          : 'Подключение не подтверждено'
    return { name, ok: current && /^connected$/i.test(status), bad: current && reason === 'Недоступен', reason, excluded }
  }) ?? (latestLine ? mcpServers(latestLine.text).filter(({ name }) => name !== 'harness').map(({ name, ok, reason }) =>
    ({ name, ok: current && ok === true, bad: current && ok === false, excluded: false, reason: reason ?? (ok ? 'Последнее сообщение CLI' : 'Подключение не подтверждено') })) : [])
  const enabled = servers.filter(x => !x.excluded)
  const ok = enabled.filter((x) => x.ok).length
  const bad = servers.some((x) => x.bad)
  const configuredOnly = !ok && !bad && enabled.length > 0
  const summary = session?.phase === 'starting' ? 'Подключение…'
    : configuredOnly ? 'Настроено ' + enabled.length
    : enabled.length ? 'Подключено ' + ok + ' из ' + enabled.length : ''
  const canInspect = useFeature('workflow-tools')
  if (!servers.length && !link && !status?.some(({ name }) => name === 'harness') && !canInspect) return null
  const bridge = current && link?.state === 'connected' ? 'Подключена'
    : current && link?.state === 'unavailable' ? 'Нет связи' : 'Нет данных'
  return <>
    <button ref={anchor} type="button" className="btn btn-sm btn-ghost mcp-chip" data-bad={bad || undefined} aria-expanded={open} aria-haspopup="dialog"
      aria-label={summary ? 'MCP · ' + summary : 'MCP'} onClick={() => setOpen(!open)}
      data-tip={configuredOnly ? 'Серверы настроены. Агент пока не подтвердил подключения.' : 'Прямые MCP и связь через Harness'}>
      MCP{configuredOnly ? ' · ' + summary : enabled.length ? ` ${ok}/${enabled.length}` : ''}</button>
    <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} placement="bottom-end" role="dialog" label="MCP-серверы чата" className="mcp-pop">
      <header className="mcp-header"><strong>{parentId ? 'MCP родительского чата' : 'MCP чата'}</strong>
        <span className="muted">{summary}</span>
        <button type="button" className="icon-btn icon-btn-sm" aria-label="Закрыть" onClick={() => { setOpen(false); anchor.current?.focus() }}><X /></button>
      </header>
      {open && session && canInspect ? <ChatMcpPolicy key={session.id} session={session} servers={servers} />
        : <ServerList servers={servers} />}
      <div className="mcp-kind mcp-bridge"><Network aria-hidden /><strong>Оркестрация</strong>
        <ConnectionState label={bridge} state={current && link?.state === 'connected' ? 'ready' : current && link?.state === 'unavailable' ? 'error' : 'unknown'} />
      </div>
      {reconnect && session && !session.archived && <Button size="sm" icon={<PlugZap />}
        disabled={session.status === 'running' || !!session.waitingFor || !!session.acpRecovery || !!session.interrupted}
        tip={session.status === 'running' ? 'Дождитесь окончания хода или остановите его' : 'Перезапустить процесс агента с сохранением контекста'}
        onClick={() => { setOpen(false); reconnect() }}>Переподключить MCP</Button>}
      {reconnect && session?.status === 'running' && <p className="field-hint">Переподключение доступно после ответа агента.</p>}
    </Popover>
  </>
}
