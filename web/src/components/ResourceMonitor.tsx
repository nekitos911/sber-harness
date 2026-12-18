import { memorySignalMaxAge, readMemorySignal, resourceHealth, type MemorySignal } from '../lib/statusHealth'
import { readResourceSample } from '../lib/resourceRequest'
import { groupLocation, processGroups, terminalTargets } from '../lib/resourceProcesses'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Activity, ArrowDown, ArrowUpRight, Bot, BrushCleaning, ChevronRight, FolderTree, RefreshCw, Settings2, Square, SquareTerminal, TriangleAlert, X } from 'lucide-react'
import { api, errorText } from '../api'
import { getState, openDialog, openScreen, openSession, openWorktreeOverview, setState, useFeature, useStore, wtKey } from '../store'
import { basename, plural } from '../lib/format'
import { acpWaitDetails } from '../lib/admission'
import type { ResourceTerminal, RuntimeResources as ResourceSnapshot, ResourceUsage } from '../types'
import './resource-monitor.css'
import { SessionTabIcon, TerminalIcon } from './ToolIcons'
import { Button, Dialog, Popover } from './ui'

const fmt = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
const ram = (n: number | null) => n == null ? '—' : n >= 1024 ** 3 ? fmt.format(n / 1024 ** 3) + ' ГиБ' : fmt.format(n / 1024 ** 2) + ' МиБ'
const cpu = (n: number | null) => n == null ? '—' : fmt.format(n) + '%'

type Metric = keyof ResourceUsage
type RuntimeResources = ResourceSnapshot & { accessError?: { code: 'ACCESS_DENIED' | 'ELEVATION_REQUIRED'; message: string } }
type Group = RuntimeResources['groups'][number]
const retainedNotice = 'Нет подключений для безопасной выгрузки. Очередь сохранена.'

type StopRequest = { terminals: ResourceTerminal[]; location: string; lost?: true }
type ConfirmStop = (request: StopRequest) => void

function ProcessList({ groups, terminals, close, confirm }: {
  groups: Group[]; terminals: boolean; close: () => void; confirm?: ConfirmStop
}) {
  const sessions = useStore(st => st.sessions)
  const trees = useStore(st => st.worktrees)
  const projects = useStore(st => st.workspaces)
  const chats = new Map(sessions.map(s => [s.id, s]))
  const [sort, setSort] = useState<Metric>('bytes')
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const visible = processGroups(groups, chats, terminals, query, sort)
  const values = (row: ResourceUsage) => <><span>{cpu(row.cpu)}</span><span>{ram(row.bytes)}</span></>
  const copies = Object.values(trees).flat()
  const roots = [...copies.map(w => w.path), ...projects.map(w => w.path)]
  const unavailable = new Set(copies.filter(w => w.orphan || w.available === false).map(w => wtKey(w.path)))
  const hasRows = groups.some(g => !terminals || g.sessions?.some(row => row.kind === 'terminal' && chats.get(row.id)?.status !== 'exited'))
  if (!hasRows) return <p className="process-empty">{terminals ? 'Нет открытых терминалов' : 'В проектах нет запущенных процессов'}</p>
  return <section className="process-tree" data-terminals={terminals || undefined} aria-label="Процессы по проектам">
    <input className="input" type="search" aria-label="Поиск по процессам" placeholder={terminals ? 'Проект, папка или терминал' : 'Проект, папка или чат'}
      value={query} onChange={e => { setQuery(e.target.value); setExpanded({}) }} />
    <div className="process-row process-head"><span>Проект и процесс</span>
      {(['cpu', 'bytes'] as const).map(field => <button key={field} type="button" aria-pressed={field === sort}
        onClick={() => setSort(field)}>{field === sort && <ArrowDown />}{field === 'cpu' ? 'ЦП' : 'Память'}</button>)}
    </div>
    <div className="process-list">
      {!visible.length && <p className="process-empty">Совпадений нет</p>}
      {visible.map(g => {
        const path = groupLocation(g, chats, roots)
        const name = path && basename(path)
        const label = [g.project, name !== g.project && name].filter(Boolean).join(' / ') || 'Другая папка'
        const key = JSON.stringify([g.project, g.worktree])
        const open = expanded[key] ?? (!!query.trim() || visible.length <= 4)
        const toggle = () => setExpanded(prev => ({ ...prev, [key]: !open }))
        const location = path || label
        const destination = path && !unavailable.has(wtKey(path)) ? path : null
        const stop = (rows: Group['sessions'], title?: string) => {
          if (!terminals) return null
          const targets = terminalTargets(rows, chats)
          const caption = title ? 'Завершить' : 'Завершить все'
          return <button type="button" className="process-stop" aria-label={caption + ' · ' + (title || label)}
            disabled={!confirm || !targets.length || (!title && !path)}
            data-tip={!targets.length ? 'Нет подтверждения активного терминала' : !title && !path
              ? 'У терминалов разные рабочие папки' : caption + ' · ' + (title || label)}
            onClick={() => confirm?.({ terminals: targets, location })}><Square aria-hidden /><span>{caption}</span></button>
        }
        return <div key={key} className="process-group">
          <div className="process-line">
            <button type="button" className="process-toggle" aria-expanded={open} aria-label={(open ? 'Свернуть ' : 'Раскрыть ') + label}
              onClick={toggle}><ChevronRight aria-hidden /></button>
            <button type="button" className="process-row" data-tip={location} aria-label={destination ? 'Открыть рабочую копию ' + location : undefined}
              onClick={() => { if (!destination) return toggle(); close(); openWorktreeOverview(destination) }}>
              <span><b className="ellipsis">{label}</b>{destination && <ArrowUpRight className="process-go" aria-hidden />}</span>{values(g)}
            </button>
            {stop(g.sessions)}
          </div>
          {open && g.sessions.map(row => {
            const chat = chats.get(row.id)
            const icon = chat?.kind === row.kind
              ? chat.kind === 'terminal' ? <TerminalIcon session={chat} /> : <SessionTabIcon session={chat} />
              : row.kind === 'terminal' ? <SquareTerminal aria-hidden /> : <Bot aria-hidden />
            const title = chat?.title || (row.kind === 'terminal' ? 'Терминал' : 'Чат')
            return <div key={row.id} className="process-line">
              <button type="button" className="process-row process-child" disabled={!chat || chat.archived || chat.kind !== row.kind}
                data-tip={title} data-tip-trunc onClick={() => {
                  close()
                  openSession(row.id)
                  if (row.kind === 'terminal') requestAnimationFrame(() =>
                    window.dispatchEvent(new CustomEvent('harness:focus-terminal', { detail: row.id })))
                }}>
                <span>{icon}<span className="ellipsis">{title}</span><ArrowUpRight className="process-go" aria-hidden /></span>{values(row)}
              </button>
              {stop([row], title)}
            </div>
          })}
        </div>
      })}
    </div>
  </section>
}

function Cleanup({ lost, close, confirm }: {
  lost?: ResourceTerminal[]; close: () => void; confirm?: ConfirmStop
}) {
  return <section className="resource-cleanup" aria-label="Очистка">
    <div>
      <FolderTree aria-hidden />
      <div>
        <strong>Рабочие копии</strong>
        <p>Проверьте изменения и выберите рабочие деревья для удаления.</p>
        <Button size="sm" onClick={() => { close(); openDialog({ kind: 'wt-cleanup' }) }}>Просмотреть рабочие копии…</Button>
      </div>
    </div>
    <div>
      <SquareTerminal aria-hidden />
      <div>
        <strong>Потерянные терминалы{lost && <span className="num"> · {lost.length}</span>}</strong>
        <p>{!lost ? 'Нет данных о потерянных терминалах.' : lost.length
          ? 'У этих терминалов нет связанной сессии Harness.' : 'Терминалов без связанной сессии нет.'}</p>
        {!!lost?.length && <Button size="sm" disabled={!confirm} onClick={() =>
          confirm?.({ terminals: lost, location: 'Потерянные терминалы', lost: true })}>Завершить все…</Button>}
      </div>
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

function Readings({ r, desktop, terminals, providerWait, close, confirm }: {
  r: RuntimeResources; desktop?: ResourceUsage | null; terminals: boolean; providerWait: boolean; close: () => void; confirm?: ConfirmStop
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
    <ProcessList key={String(terminals)} groups={r.groups} terminals={terminals} close={close} confirm={confirm} />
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
  const [tab, setTab] = useState<'resources' | 'terminals' | 'cleanup'>('resources')
  const [stop, setStop] = useState<(StopRequest & { titles: Map<string, string> }) | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [sample, setSample] = useState<{ data: RuntimeResources; desktop?: ResourceUsage | null } | null>(null)
  const [memory, setMemory] = useState<MemorySignal | null>(null)
  const data = sample?.data
  const terminalIds = useMemo(() => new Set(data?.groups.flatMap(g =>
    (g.sessions ?? []).filter(row => row.kind === 'terminal').map(row => row.id))), [data])
  const terminalCount = useStore(st => !terminalIds.size ? 0 : terminalIds.size -
    st.sessions.filter(s => s.status === 'exited' && terminalIds.has(s.id)).length, open)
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
  const confirm: ConfirmStop | undefined = connected && !failed && !busy ? request => {
    const titles = new Map(getState().sessions.map(s => [s.id, s.title]))
    setStop({ ...request, titles })
  } : undefined
  async function stopTerminals() {
    if (!stop || !confirm) return
    setBusy(true)
    setNotice('')
    setFailure('')
    try {
      const { requested } = await api<{ requested: number }>('POST', '/runtime/terminals/stop',
        { terminals: stop.terminals, ...(stop.lost && { lost: true }) })
      setNotice(`Завершение запрошено для ${requested} ${plural(requested, 'терминала', 'терминалов', 'терминалов')}.`)
    } catch (e) {
      setFailure(errorText(e))
    } finally {
      setStop(null)
      setBusy(false)
      setRefresh(n => n + 1)
    }
  }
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
      try {
        const next = await readResourceSample(request, signal => api<RuntimeResources>('GET', '/runtime/resources', undefined, { signal }))
        if (closed || getState().conn !== 'open') return
        const desktop = getState().desktop
        setSample({ data: next, desktop: desktop?.resourceMetrics ? null : undefined })
        const at = Date.now()
        setMemory(readMemorySignal(next, at))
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
        if (!closed) timer = window.setTimeout(read, 4000)
      }
    }
    void read()
    return () => { closed = true; request.abort(); clearTimeout(timer) }
  }, [open, connected, refresh])
  const close = () => { setOpen(false); setStop(null); setSample(null); setMeasured(''); setFailed(false); setNotice(''); setFailure('') }
  const selectTab = (next: typeof tab) => { setTab(next); setNotice('') }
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
        <button type="button" aria-pressed={tab === 'resources'} onClick={() => selectTab('resources')}><Activity aria-hidden />Ресурсы</button>
        <button type="button" aria-pressed={tab === 'terminals'} onClick={() => selectTab('terminals')}><SquareTerminal aria-hidden />Терминалы
          {data && <span className="num">{terminalCount}</span>}</button>
        <button type="button" aria-pressed={tab === 'cleanup'} onClick={() => selectTab('cleanup')}><BrushCleaning aria-hidden />Очистка</button>
        <span className="grow" />
        <button type="button" className="icon-btn" aria-label="Обновить" data-tip={measured ? 'Обновлено в ' + measured : 'Обновить'} onClick={() => { setNotice(''); setRefresh(n => n + 1) }}><RefreshCw /></button>
        <button type="button" className="icon-btn" aria-label="Закрыть" onClick={() => { close(); anchor.current?.focus() }}><X /></button>
      </div>
      <div className="resource-body">
        {tab === 'resources' && (panelHealth.tone === 'error' || panelHealth.tone === 'warning') &&
          <p className="resource-health-summary" data-tone={panelHealth.tone} role="status">{panelHealth.text}</p>}
        {tab === 'resources' && paused && <div className="resource-pressure">
          <span>Фоновые запуски на паузе</span>
          <Button size="sm" disabled={!connected || busy} onClick={() => void resumeQueues()}
            tip="Продолжить очереди сообщений и проверки во всех чатах">Возобновить все очереди</Button>
        </div>}
        {failed && <p className="resource-pressure" role="status">Данные не обновились. {data && measured && `Последний замер в ${measured}. `}Следующая попытка через 4 с.</p>}
        {tab === 'cleanup' ? <Cleanup lost={failed ? undefined : data?.lostTerminals} close={close} confirm={confirm} />
          : data ? <Readings r={data} desktop={sample.desktop} terminals={tab === 'terminals'} providerWait={providerWait} close={close} confirm={confirm} />
            : !failed && <p className="process-empty" role="status">Получаем данные системы…</p>}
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
      {stop && <Dialog title={`Завершить ${stop.terminals.length} ${plural(stop.terminals.length, 'терминал', 'терминала', 'терминалов')}?`}
        submitLabel="Завершить" danger busy={busy} lockWhileBusy disabled={!connected || failed || !data}
        onSubmit={() => void stopTerminals()} onClose={() => setStop(null)}>
        <p>{stop.location}</p>
        <ul className="resource-stop-list">
          {stop.terminals.map(({ id }) => <li key={id}>
            {!stop.lost && <strong>{stop.titles.get(id) || 'Терминал'}</strong>}
            <code>{id}</code>
          </li>)}
        </ul>
        <p>Команды в этих терминалах прервутся. Несохранённые данные могут быть потеряны.{!stop.lost && ' История сохранится.'}</p>
      </Dialog>}
    </Popover>
  </>
}
