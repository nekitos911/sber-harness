import { useEffect, useRef, useState } from 'react'
import { Activity, ArrowDown, Bot, ChevronRight, RefreshCw, Settings2, SquareTerminal, X } from 'lucide-react'
import { api } from '../api'
import { getState, openScreen, openSession, setState, useStore } from '../store'
import { basename } from '../lib/format'
import type { RuntimeResources, ResourceUsage } from '../types'
import './resource-monitor.css'
import { Button, Popover } from './ui'

const fmt = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
const ram = (n: number | null) => n == null ? '—' : n >= 1024 ** 3 ? fmt.format(n / 1024 ** 3) + ' ГиБ' : fmt.format(n / 1024 ** 2) + ' МиБ'
const cpu = (n: number | null) => n == null ? '—' : fmt.format(n) + '%'

type Metric = keyof ResourceUsage
type Group = RuntimeResources['groups'][number]

function ProcessList({ groups, terminals, close }: { groups: Group[]; terminals: boolean; close: () => void }) {
  const sessions = useStore(st => st.sessions)
  const chats = new Map(sessions.map(s => [s.id, s]))
  const [sort, setSort] = useState<Metric>('bytes')
  const [query, setQuery] = useState('')
  const search = query.trim().toLowerCase()
  const compare = (a: ResourceUsage, b: ResourceUsage) => (b[sort] ?? -1) - (a[sort] ?? -1)
  const values = (row: ResourceUsage) => <><span>{cpu(row.cpu)}</span><span>{ram(row.bytes)}</span></>
  const visible = groups.flatMap(group => {
    const rows = (group.sessions ?? []).filter(row => !terminals || row.kind === 'terminal').sort(compare)
    if (!terminals) return [{ ...group, sessions: rows }]
    if (!rows.length) return []
    const sum = (field: Metric) => rows.some(row => row[field] == null) ? null : rows.reduce((v, row) => v + row[field]!, 0)
    return [{ ...group, sessions: rows, cpu: sum('cpu'), bytes: sum('bytes') }]
  }).sort(compare)
  const filtered = !search ? visible : visible.flatMap(group => {
    if ([group.project, group.worktree].some(value => value?.toLowerCase().includes(search))) return [group]
    const rows = group.sessions.filter(row => chats.get(row.id)?.title?.toLowerCase().includes(search))
    return rows.length ? [{ ...group, sessions: rows }] : []
  })
  if (!visible.length) return <p className="process-empty">{terminals ? 'Нет открытых терминалов' : 'Нет активных процессов в проектах'}</p>
  return <>
    {(query || visible.length > 4 || visible.some(g => g.sessions.length > 5)) && <input className="input" type="search"
      aria-label="Поиск по процессам" placeholder="Проект, папка или чат" value={query} onChange={e => setQuery(e.target.value)} />}
    <div className="process-row process-head"><span>Проект и рабочая копия</span>
      {(['cpu', 'bytes'] as const).map(field => <button key={field} type="button" aria-pressed={field === sort}
        onClick={() => setSort(field)}>{field === sort && <ArrowDown />}{field === 'cpu' ? 'ЦП' : 'Память'}</button>)}
    </div>
    <div className="process-list">
      {!filtered.length && <p className="process-empty">Совпадений нет</p>}
      {filtered.map(g => {
        const name = g.worktree && basename(g.worktree)
        const label = [g.project, name !== g.project && name].filter(Boolean).join(' / ') || 'Другая папка'
        return <details key={JSON.stringify([g.project, g.worktree])} open={!!search || visible.length <= 4}>
          <summary className="process-row" data-tip={g.worktree || label}>
            <span><ChevronRight /><b className="ellipsis">{label}</b></span>{values(g)}
          </summary>
          {g.sessions.map(row => {
            const chat = chats.get(row.id)
            const Icon = row.kind === 'terminal' ? SquareTerminal : Bot
            const title = chat?.title || (row.kind === 'terminal' ? 'Терминал' : 'Чат')
            return <button key={row.id} type="button" className="process-row process-child" disabled={!chat}
              data-tip={title} onClick={() => { close(); openSession(row.id) }}>
              <span><Icon /><span className="ellipsis">{title}</span></span>{values(row)}
            </button>
          })}
        </details>
      })}
    </div>
  </>
}

function Readings({ r, terminals, close }: { r: RuntimeResources | null; terminals: boolean; close: () => void }) {
  const budget = useStore(s => s.executionBudget)
  const settings = useStore(s => s.settings?.orchestration)
  const used = budget?.usedSlots ?? r?.workers.used
  const limit = r?.workers.limit ?? settings?.maxActiveWorkers
  const queued = budget?.executionQueued ?? r?.executionQueued
  const parts = [['Harness', r?.harness], ['Агенты', r?.agents], ['Терминалы', r?.terminals]] as const
  const accounted = parts.reduce((total, [, value]) => total + (value?.bytes ?? 0), 0)
  return <>
    {!terminals && <>
      <div className="resource-memory"><strong>Память</strong>
        <span data-tip="Память процессов Harness и агентов, всего на компьютере">
          <strong>{accounted ? ram(accounted) : '—'}</strong> / {ram(r?.totalBytes ?? null)}
        </span>
      </div>
      <div className="process-totals">{parts.map(([label, row]) => <span key={label} data-tip={'ЦП · ' + cpu(row?.cpu ?? null)}>
        <span>{label}</span><b>{ram(row?.bytes ?? null)}</b>
      </span>)}</div>
      <div className="process-track" aria-hidden>{parts.map(([label, row]) => <i key={label}
        style={{ width: (r?.totalBytes ? Math.min(100, 100 * (row?.bytes ?? 0) / r.totalBytes) : 0) + '%' }} />)}</div>
      <small className="muted">{r ? 'Свободно на компьютере ' + ram(r.freeBytes) : 'Получаем данные системы…'}</small>
    </>}
    {r && <ProcessList key={String(terminals)} groups={r.groups} terminals={terminals} close={close} />}
    {!terminals && <details className="process-limits">
      <summary><ChevronRight />Занято мест {used ?? '—'}{limit != null && ' из ' + limit} · ждут запуска {queued ?? '—'}</summary>
      <dl>
        <dt>Сборки и тесты</dt><dd>{budget?.activeBuilds ?? r?.checks.used ?? '—'} из {r?.checks.limit ?? settings?.maxConcurrentChecks ?? '—'}</dd>
        {!!r?.waiting && <><dt>В плане</dt><dd>{r.waiting}</dd></>}
        {r?.acp.map(a => <div key={a.provider} className="resource-acp"><dt>ACP · {a.provider}</dt><dd>{a.loaded} из {a.limit} · в резерве {a.warm}</dd></div>)}
      </dl>
    </details>}
  </>
}

export function ResourceMonitor() {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [terminals, setTerminals] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [data, setData] = useState<RuntimeResources | null>(null)
  const [measured, setMeasured] = useState('')
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!open) return
    const request = new AbortController()
    let timer: number
    async function read() {
      try {
        const next = await api<RuntimeResources>('GET', '/runtime/resources', undefined, { signal: request.signal })
        const desktop = getState().desktop
        if (desktop && !request.signal.aborted) {
          const own = await desktop.resourceMetrics?.(next.accounted).catch(() => null)
          next.harness = {
            bytes: own?.bytes != null && next.harness.bytes != null ? next.harness.bytes + own.bytes : null,
            cpu: own?.cpu != null && next.harness.cpu != null ? next.harness.cpu + own.cpu : null,
          }
        }
        if (!request.signal.aborted) { setData(next); setMeasured(new Date().toLocaleTimeString('ru-RU')); setFailed(false) }
      } catch {
        if (!request.signal.aborted) { setFailed(true) }
      } finally {
        if (!request.signal.aborted) timer = window.setTimeout(read, 4000)
      }
    }
    void read()
    return () => { request.abort(); clearTimeout(timer) }
  }, [open, refresh])
  const close = () => setOpen(false)
  return <>
    <button ref={anchor} type="button" className="sb-mcp end resource-trigger" aria-label="Ресурсы" data-tip={open ? undefined : 'Ресурсы компьютера и Harness'}
      aria-expanded={open} aria-haspopup="dialog" onClick={() => open ? close() : setOpen(true)}><Activity aria-hidden /><span>Ресурсы</span></button>
    <Popover anchor={anchor} open={open} onClose={close} placement="top-end" label="Ресурсы" className="sb-mcp-pop resource-pop">
      <div className="process-nav">
        <button type="button" aria-pressed={!terminals} onClick={() => setTerminals(false)}><Activity />Ресурсы</button>
        <button type="button" aria-pressed={terminals} onClick={() => setTerminals(true)}><SquareTerminal />Терминалы
          {data && ' ' + data.groups.reduce((n, group) => n + (group.sessions ?? []).filter(s => s.kind === 'terminal').length, 0)}</button>
        <span className="grow" />
        <button type="button" className="icon-btn" aria-label="Обновить" data-tip={measured ? 'Обновлено в ' + measured : 'Обновить'} onClick={() => setRefresh(n => n + 1)}><RefreshCw /></button>
        <button type="button" className="icon-btn" aria-label="Закрыть" onClick={() => { close(); anchor.current?.focus() }}><X /></button>
      </div>
      {open && <Readings r={data} terminals={terminals} close={close} />}
      {failed && <small role="status">Данные не обновились. Следующая попытка через 4 с.</small>}
      <div className="sb-status-actions"><Button size="sm" variant="ghost" icon={<Settings2 />} onClick={() => {
        close(); setState({ settingsCategory: 'Субагенты', settingsModelAgent: null }); openScreen('settings')
      }}>Настроить нагрузку</Button></div>
    </Popover>
  </>
}
