import { memorySignalMaxAge, readMemorySignal, resourceHealth, type MemorySignal } from '../lib/statusHealth'
import { useEffect, useRef, useState } from 'react'
import { Activity, ArrowDown, Bot, ChevronRight, RefreshCw, Settings2, SquareTerminal, TriangleAlert, X } from 'lucide-react'
import { api, errorText } from '../api'
import { getState, openScreen, openSession, setState, useFeature, useStore } from '../store'
import { basename } from '../lib/format'
import { acpWaitDetails } from '../lib/admission'
import type { RuntimeResources as ResourceSnapshot, ResourceUsage } from '../types'
import './resource-monitor.css'
import { Button, Popover } from './ui'

const fmt = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
const ram = (n: number | null) => n == null ? '—' : n >= 1024 ** 3 ? fmt.format(n / 1024 ** 3) + ' ГиБ' : fmt.format(n / 1024 ** 2) + ' МиБ'
const cpu = (n: number | null) => n == null ? '—' : fmt.format(n) + '%'

type Metric = keyof ResourceUsage
type RuntimeResources = ResourceSnapshot & { accessError?: { code: 'ACCESS_DENIED' | 'ELEVATION_REQUIRED'; message: string } }
type Group = RuntimeResources['groups'][number]
const retainedNotice = 'Нет подключений для безопасной выгрузки. Очередь сохранена.'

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
  if (!visible.length) return <p className="process-empty">{terminals ? 'Нет открытых терминалов' : 'В проектах нет запущенных процессов'}</p>
  return <section className="process-tree" aria-label="Процессы по проектам">
    {(query || visible.length > 4 || visible.some(g => g.sessions.length > 5)) && <input className="input" type="search"
      aria-label="Поиск по процессам" placeholder="Проект, папка или чат" value={query} onChange={e => setQuery(e.target.value)} />}
    <div className="process-row process-head"><span>Проект и процесс</span>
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
            <span><ChevronRight aria-hidden /><b className="ellipsis">{label}</b></span>{values(g)}
          </summary>
          {g.sessions.map(row => {
            const chat = chats.get(row.id)
            const Icon = row.kind === 'terminal' ? SquareTerminal : Bot
            const title = chat?.title || (row.kind === 'terminal' ? 'Терминал' : 'Чат')
            return <button key={row.id} type="button" className="process-row process-child" disabled={!chat}
              data-tip={title} data-tip-trunc onClick={() => { close(); openSession(row.id) }}>
              <span><Icon /><span className="ellipsis">{title}</span></span>{values(row)}
            </button>
          })}
        </details>
      })}
    </div>
  </section>
}

function memoryBudgetExceeded(r: RuntimeResources, used = r.memoryUsedBytes) {
  const limit = r.memoryBudgetBytes
  return !!r.memoryBudgetExceeded || (limit != null && limit > 0 && used != null && used >= limit)
}

function Memory({ r, desktop }: { r: RuntimeResources; desktop?: ResourceUsage | null }) {
  const auto = useStore(s => s.settings?.orchestration?.memoryBudgetMiB === 0)
  const waiting = useStore(s => s.executionBudget?.waitingForMemory ?? 0)
  const parts = [['Harness', r.harness], ['Агенты', r.agents], ['Терминалы', r.terminals]] as const
  const sum = parts.some(([, item]) => item.bytes == null) ? null : parts.reduce((total, [, item]) => total + item.bytes!, 0)
  // У старого сервера нет поля, а явный null означает, что замер недоступен.
  const used = r.memoryUsedBytes === undefined ? sum : r.memoryUsedBytes
  const limit = r.memoryBudgetBytes
  const exceeded = memoryBudgetExceeded(r, used)
  const scale = limit || r.totalBytes
  const ratio = scale > 0 && used != null ? Math.min(1, used / scale) : 0
  return <section className="resource-budget" aria-label="Память Harness">
    <div className="resource-memory">
      <strong>{limit ? 'Бюджет памяти' : 'Доля ОЗУ компьютера'}</strong>
      <span>{used == null || !scale ? 'нет данных' : <>
        <strong>{ram(used)}</strong> из {ram(scale)}{!!limit && auto && <small> · авто</small>}
      </>}</span>
    </div>
    <div className="process-totals">{parts.map(([label, row]) => <span key={label} data-tip={'ЦП · ' + cpu(row.cpu)}>
      <span>{label}</span><b>{ram(row.bytes)}</b>
    </span>)}</div>
    <div className="process-track" aria-hidden="true">
      {sum ? parts.map(([label, row]) => <i key={label} style={{ width: (100 * ratio * (row.bytes ?? 0) / sum) + '%' }} />)
        : <i style={{ width: (100 * ratio) + '%' }} />}
    </div>
    {!!limit && used != null && <span className="resource-remainder">
      {used > limit ? `Сверх бюджета · ${ram(used - limit)}` : `Остаток бюджета · ${ram(limit - used)}`}
    </span>}
    {(exceeded || waiting > 0) && <div className="resource-pressure" role="status">
      <TriangleAlert aria-hidden /><span>{exceeded ? 'Бюджет памяти исчерпан.' : 'Проверяем доступную память.'}
        {' '}Новые запуски будут ждать. Активные процессы продолжают работу.</span>
    </div>}
    {used == null && !r.accessError && <small className="muted">Полный замер памяти пока недоступен.</small>}
    <div className="resource-system">
      <span>{r.totalBytes > 0 && r.freeBytes != null
        ? <>На компьютере свободно {ram(r.freeBytes)}{!!limit && <> из {ram(r.totalBytes)}</>}</>
        : 'Свободная память компьютера · нет данных'}</span>
      {desktop !== undefined && <span>Окно приложения · {ram(desktop?.bytes ?? null)} вне бюджета</span>}
    </div>
  </section>
}

function Readings({ r, desktop, terminals, providerWait, close }: {
  r: RuntimeResources; desktop?: ResourceUsage | null; terminals: boolean; providerWait: boolean; close: () => void
}) {
  const budget = useStore(s => s.executionBudget)
  const settings = useStore(s => s.settings?.orchestration)
  const used = budget?.usedSlots ?? r.workers.used
  const limit = r.workers.limit ?? settings?.maxActiveWorkers
  const queued = budget?.executionQueued ?? r.executionQueued
  return <>
    {r.accessError && <p className="resource-pressure" role="status">
      <TriangleAlert aria-hidden /><span>{r.accessError.code === 'ELEVATION_REQUIRED'
        ? 'Нужны права администратора для чтения данных о процессах.'
        : 'Нет доступа к части данных о ресурсах.'} Работа чатов продолжается.</span>
    </p>}
    {!terminals && <Memory r={r} desktop={desktop} />}
    {!terminals && providerWait && r.acp.map(pool => {
      const info = acpWaitDetails(pool)
      return info && <div className="resource-wait" role="status" key={pool.provider}>
        <strong>{info.title}</strong>
        {info.detail && <span>{info.detail}</span>}
        <span>{info.action}</span>
      </div>
    })}
    <ProcessList key={String(terminals)} groups={r.groups} terminals={terminals} close={close} />
    {!terminals && <details className="process-limits">
      <summary><ChevronRight aria-hidden />Активные задачи {used ?? '—'}{limit != null && ' из ' + limit} · в очереди {queued ?? '—'}</summary>
      {!!r.memoryBudgetBytes && <p>Бюджет ограничивает новые запуски. Уже запущенные процессы могут превысить его.</p>}
      <dl>
        <dt>Сборки и тесты</dt><dd>{budget?.activeBuilds ?? r.checks.used} из {r.checks.limit ?? settings?.maxConcurrentChecks ?? '—'}</dd>
        {!!r.waiting && <><dt>В плане</dt><dd>{r.waiting}</dd></>}
        {r.acp.map(a => <div key={a.provider} className="resource-acp"><dt>ACP · {a.provider}</dt><dd>{a.occupied ?? a.loaded} из {a.limit} · простаивают {a.warm}</dd></div>)}
      </dl>
    </details>}
  </>
}

export function ResourceMonitor() {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [terminals, setTerminals] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [sample, setSample] = useState<{ data: RuntimeResources; desktop?: ResourceUsage | null } | null>(null)
  const [memory, setMemory] = useState<MemorySignal | null>(null)
  const data = sample?.data
  const canReclaim = useFeature('memory-reclaim')
  const paused = useStore(s => Object.values(s.executionBudget?.waitReasons ?? {}).includes('paused'))
  const providerWait = useStore(s => !s.executionBudget?.waitReasons || Object.values(s.executionBudget.waitReasons).includes('provider'))
  const connected = useStore(s => s.conn === 'open')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [failure, setFailure] = useState('')
  async function resumeQueues() {
    if (busy || !connected) return
    setBusy(true)
    setNotice('')
    setFailure('')
    try {
      const { mode, instanceId } = await api<{ mode: string; instanceId: string }>('GET', '/runtime/status')
      if (mode === 'paused') await api('POST', '/runtime/resume', { instanceId })
      setRefresh(n => n + 1)
    } catch (e) {
      setFailure(errorText(e))
    } finally { setBusy(false) }
  }
  async function reclaim() {
    if (busy || !connected || !canReclaim) return
    setBusy(true)
    setNotice('')
    setFailure('')
    try {
      const { releasedConnections, releasedTranscripts } = await api<{ releasedConnections: number; releasedTranscripts: number }>(
        'POST', '/runtime/reclaim-memory', {})
      const empty = providerWait && data?.acp.some(a => a.waiting) ? retainedNotice : 'Сейчас нечего выгружать'
      setNotice(!releasedConnections && !releasedTranscripts ? empty
        : `Подключений на закрытие: ${releasedConnections}. Историй выгружено: ${releasedTranscripts}. Замер может обновиться с задержкой.`)
      setRefresh(n => n + 1)
    } catch (e) {
      setFailure(errorText(e))
    } finally { setBusy(false) }
  }
  const [measured, setMeasured] = useState('')
  const [failed, setFailed] = useState(false)
  const measuringWindow = useRef(false)
  useEffect(() => {
    if (connected) return
    setMemory(null)
    setSample(null)
    setMeasured('')
  }, [connected])
  useEffect(() => {
    if (!memory) return
    const timeout = window.setTimeout(() => setMemory(current => current === memory ? null : current),
      Math.max(0, memory.at + memorySignalMaxAge - Date.now()))
    return () => window.clearTimeout(timeout)
  }, [memory])
  useEffect(() => {
    if (!open || !connected) return
    let closed = false
    let request: AbortController
    let timer: number
    async function read() {
      request = new AbortController()
      const deadline = window.setTimeout(() => request.abort(), 6000)
      try {
        const next = await api<RuntimeResources>('GET', '/runtime/resources', undefined, { signal: request.signal })
        if (closed || getState().conn !== 'open') return
        if (request.signal.aborted) { setFailed(true); return }
        const desktop = getState().desktop
        setSample({ data: next, desktop: desktop?.resourceMetrics ? null : undefined })
        const at = Date.now()
        const signal = readMemorySignal(next, at)
        if (signal) setMemory(signal)
        setMeasured(new Date(at).toLocaleTimeString('ru-RU'))
        setFailed(false)
        // The window's memory is outside the budget. A stalled IPC must neither
        // block server samples nor attach an old reading to a new snapshot.
        if (desktop?.resourceMetrics && !measuringWindow.current) {
          measuringWindow.current = true
          void Promise.resolve().then(() => desktop.resourceMetrics?.(next.accounted)).then(own => {
            if (!closed) setSample(current => current?.data === next ? { data: next, desktop: own } : current)
          }).catch(() => {}).finally(() => { measuringWindow.current = false })
        }
      } catch {
        if (!closed) setFailed(true)
      } finally {
        window.clearTimeout(deadline)
        if (!closed) timer = window.setTimeout(read, 4000)
      }
    }
    void read()
    return () => { closed = true; request.abort(); clearTimeout(timer) }
  }, [open, connected, refresh])
  const close = () => { setOpen(false); setSample(null); setMeasured(''); setFailed(false); setNotice(''); setFailure('') }
  const budget = useStore(s => s.executionBudget)
  const limits = useStore(s => s.settings?.orchestration)
  const now = Date.now()
  const health = resourceHealth(connected, budget, limits, data, memory, now)
  const panelHealth = data && memoryBudgetExceeded(data)
    ? resourceHealth(connected, budget, limits, data, memory, now, true) : health
  return <>
    <button ref={anchor} type="button" className="sb-mcp end resource-trigger" aria-label="Ресурсы" aria-description={health.text} data-tip={health.text} data-health={health.tone}
      aria-expanded={open} aria-haspopup="dialog" onClick={() => open ? close() : setOpen(true)}><Activity aria-hidden /><span>Ресурсы</span></button>
    <Popover anchor={anchor} open={open} onClose={close} placement="top-end" label="Ресурсы" className="sb-mcp-pop resource-pop">
      <div className="process-nav">
        <button type="button" aria-pressed={!terminals} onClick={() => setTerminals(false)}><Activity />Ресурсы</button>
        <button type="button" aria-pressed={terminals} onClick={() => setTerminals(true)}><SquareTerminal />Терминалы
          {data && ' ' + data.groups.reduce((n, group) => n + (group.sessions ?? []).filter(s => s.kind === 'terminal').length, 0)}</button>
        <span className="grow" />
        <button type="button" className="icon-btn" aria-label="Обновить" data-tip={measured ? 'Обновлено в ' + measured : 'Обновить'} onClick={() => { setNotice(''); setRefresh(n => n + 1) }}><RefreshCw /></button>
        <button type="button" className="icon-btn" aria-label="Закрыть" onClick={() => { close(); anchor.current?.focus() }}><X /></button>
      </div>
      <div className="resource-body">
        {!terminals && (panelHealth.tone === 'error' || panelHealth.tone === 'warning') &&
          <p className="resource-health-summary" data-tone={panelHealth.tone} role="status">{panelHealth.text}</p>}
        {!terminals && paused && <div className="resource-pressure">
          <span>Фоновые запуски на паузе</span>
          <Button size="sm" disabled={!connected || busy} onClick={() => void resumeQueues()}
            tip="Продолжить очереди сообщений и проверки во всех чатах">Возобновить все очереди</Button>
        </div>}
        {failed && <p className="resource-pressure" role="status">Данные не обновились. {data && measured && `Последний замер в ${measured}. `}Следующая попытка через 4 с.</p>}
        {!data && !failed && <p className="process-empty" role="status">Получаем данные системы…</p>}
        {open && data && <Readings r={data} desktop={sample.desktop} terminals={terminals} providerWait={providerWait} close={close} />}
      </div>
      <footer className="resource-actions">
        {notice && (notice !== retainedNotice || providerWait) && <p role="status">{notice}</p>}
        {failure && <p role="alert">{failure}</p>}
        <div>
          <Button size="sm" variant="ghost" icon={<Settings2 />} onClick={() => {
            close()
            setState({ settingsCategory: 'Ресурсы', settingsModelAgent: null, settingsProject: undefined })
            openScreen('settings')
          }}>Настройки ресурсов</Button>
          {canReclaim && <Button size="sm" disabled={!connected} busy={busy} onClick={() => void reclaim()}
            tip="Выгрузить неактивные истории и закрыть простаивающие подключения. Активные процессы продолжат работу.">
            Освободить память
          </Button>}
        </div>
      </footer>
    </Popover>
  </>
}
