import { useEffect, useMemo, useRef, useState } from 'react'
import { Bell, ChartNoAxesColumn, ChevronDown, X } from 'lucide-react'
import { activeTabOfView, useActiveCwd, useStore, useThrottledStore } from '../store'
import { readTokenPeriod, readTokenScope, saveTokenPeriod, saveTokenScope, tokenBreakdown, tokenRange, tokenThreshold, tokenTotals, tokenWarningKey, type TokenPeriod, type TokenScope, type TokenTotals } from '../lib/tokenUsage'
import { Popover, Segmented, Select } from './ui'
import './token-usage.css'

const labels = { day: 'День', week: 'Неделя', all: 'Всего' }
const periods = { day: 'за день', week: 'за неделю', all: 'за всё время' }
const starts = { day: 'с 00:00', week: 'с понедельника', all: 'вся история' }
const number = new Intl.NumberFormat('ru-RU')
const dates = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' })
const compact = new Intl.NumberFormat('ru-RU', { notation: 'compact', maximumFractionDigits: 1, roundingMode: 'floor' })
function display({ value, partial, live }: TokenTotals['total'], format = number) {
  return value == null ? '—' : (live ? '≈' : partial ? '≥' : '') + format.format(value)
}

function UsageRow({ label, usage }: { label: string; usage: TokenTotals }) {
  const value = usage.total.value
  return <div className="token-row">
    <span className="ellipsis" title={label}>{label}</span>
    <span className="num" data-tip={value != null ? 'Вход ' + display(usage.input) + ' · Выход ' + display(usage.output) : undefined}>
      {value != null ? display(usage.total) : usage.waiting ? 'Ждём статистику' : 'Нет данных'}
    </span>
  </div>
}

function Breakdown({ usage, data, period, scope, range }: {
  usage: TokenTotals; data: ReturnType<typeof tokenBreakdown>; period: TokenPeriod; scope: TokenScope; range: ReturnType<typeof tokenRange>
}) {
  const { active, team, projects } = data
  const measured = projects.filter(p => p.usage.total.value != null || p.usage.waiting)
  const total = usage.total.value
  const chat = active && !active.virtual ? tokenTotals([active], range) : null
  const pct = total && usage.input.value && usage.output.value ? 100 * usage.input.value / total : null
  return <>
    <small>{range ? <>{dates.formatRange(range.start, range.now)} · {starts[period]} · местное время</> : 'За всё время'}
      {scope !== 'chat' && ' · включая архив'}</small>
    <div className="token-total" aria-live="polite">
      {total != null ? <>
        <div className="token-number"><span>{usage.total.live ? 'Предварительно' : usage.total.partial ? 'Учтено' : 'Итого'}</span><strong className="num">{display(usage.total)}</strong></div>
        {pct != null && <span className="token-track token-split" aria-hidden><i style={{ width: pct + '%' }} /></span>}
        <div className="token-legend">
          <span>Вход <b className="num">{usage.input.value == null ? 'Нет данных' : display(usage.input)}</b></span>
          <span>Выход <b className="num">{usage.output.value == null ? 'Нет данных' : display(usage.output)}</b></span>
        </div>
        <div className="token-accounting">
          {!!usage.deleted && <div>В том числе в удалённых чатах <span className="num">{number.format(usage.deleted)}</span></div>}
          {usage.cache ? <>
            <div>Вход из кэша <span className="num">{number.format(usage.cache.read)}</span></div>
            <div>Вход без кэша <span className="num">{number.format(usage.cache.uncached)}</span></div>
            {usage.cache.unknown > 0 && <div>Вход без сведений о кэше <span className="num">{number.format(usage.cache.unknown)}</span></div>}
          </> : usage.input.value != null && <small>Доля кэша во входе неизвестна.</small>}
          {!!usage.total.live && <div>В незавершённых ходах <span className="num">≈{number.format(usage.total.live)}</span></div>}
        </div>
        <small>Вход учитывает контекст каждого запроса. Чтение из кэша уже входит в сумму. Стоимость зависит от тарифа.</small>
      </> : <p>{usage.waiting ? 'Ждём статистику текущего хода.' : range ? 'Нет данных за период.' : 'Нет данных. Агент ещё не сообщил расход токенов.'}</p>}
      {usage.waiting && total != null && <small>По части текущих ходов ещё нет данных.</small>}
      {usage.incompleteHistory ? <small>История неполная. Учтены только полученные данные о расходе за период.</small>
        : usage.total.partial && <small>Не все чаты передали полную статистику.</small>}
    </div>
    {(total != null || usage.waiting) && scope === 'all' && <>
      {chat && <UsageRow label="Текущий чат" usage={chat} />}
      {(team.length > 1 || active?.virtual) && <details>
        <summary>Чат с командой <span>{display(tokenTotals(team, range).total)}</span><ChevronDown /></summary>
        {team.map(s => <UsageRow key={s.id} label={s.title || s.agent} usage={tokenTotals([s], range)} />)}
      </details>}
      {measured.length > 0 && <details className="token-projects">
        <summary>По проектам <span>{measured.length}</span><ChevronDown /></summary>
        {measured.map(p => <UsageRow key={p.id ?? ''} label={p.name} usage={p.usage} />)}
      </details>}
    </>}
  </>
}

function readThreshold(storageKey: string) {
  try { return tokenThreshold(localStorage.getItem(storageKey) ?? '') } catch { return null }
}

export function TokenUsage() {
  // Read live sessions and retained totals together so a deletion never counts twice.
  const { sessions, deletedTokenUsage } = useThrottledStore(s => ({
    sessions: s.sessions, deletedTokenUsage: s.deletedTokenUsage,
  }), 500)
  const connected = useStore(s => s.conn === 'open')
  const spaces = useStore(s => s.workspaces)
  const trees = useStore(s => s.worktrees)
  const tab = useStore(activeTabOfView)
  const cwd = useActiveCwd()
  const anchor = useRef<HTMLButtonElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [period, setPeriod] = useState(readTokenPeriod)
  const [scope, setScope] = useState(readTokenScope)
  const [scopeUnsaved, setScopeUnsaved] = useState(false)
  const [periodUnsaved, setPeriodUnsaved] = useState(false)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (period === 'all') return
    const refresh = () => setTick(n => n + 1)
    const midnight = new Date().setHours(24, 0, 0, 0)
    const timer = window.setTimeout(refresh, midnight - Date.now())
    window.addEventListener('focus', refresh)
    return () => { window.clearTimeout(timer); window.removeEventListener('focus', refresh) }
  }, [period, tick])
  const range = useMemo(() => tokenRange(period), [period, tick, sessions])
  const data = useMemo(() => open || scope !== 'all'
    ? tokenBreakdown(sessions, tab?.startsWith('s:') ? tab.slice(2) : null, cwd, spaces, trees, range, deletedTokenUsage) : null,
  [open, scope, sessions, tab, cwd, spaces, trees, range, deletedTokenUsage])
  const chat = data?.active && !data.active.virtual ? data.active : undefined
  const project = data?.project
  const selected: TokenScope = scope === 'project' && project ? 'project' : scope === 'chat' && chat ? 'chat' : 'all'
  const target = selected === 'chat' ? chat : selected === 'project' ? project : null
  const name = selected === 'project' ? project!.name : selected === 'chat' ? chat!.title || chat!.agent : 'Все чаты'
  const usage = useMemo(() => selected === 'project' ? project!.usage
    : selected === 'chat' ? tokenTotals([chat!], range)
    : tokenTotals(sessions, range, deletedTokenUsage), [selected, project, chat, sessions, range, deletedTokenUsage])
  const storageKey = tokenWarningKey(period, selected, target?.id)!
  const [overrides, setOverrides] = useState<Record<string, number | null>>({})
  const [revision, refreshLimits] = useState(0)
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key == null || event.key.startsWith('harness.tokenWarning')) refreshLimits(value => value + 1)
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [])
  const localOnly = Object.hasOwn(overrides, storageKey)
  const limit = useMemo(() => localOnly ? overrides[storageKey] : readThreshold(storageKey),
    [overrides, storageKey, localOnly, revision])
  const settled = (usage.total.value ?? 0) - (usage.total.live ?? 0)
  const warning = limit != null && settled >= limit
  const hint = ['Токены', labels[period], name, usage.total.value == null ? usage.waiting ? 'ждём статистику' : 'нет данных за период' : display(usage.total),
    warning && 'порог достигнут', !connected && 'нет связи'].filter(Boolean).join(' · ')
  const save = (next: number | null) => {
    try {
      if (next == null) localStorage.removeItem(storageKey)
      else localStorage.setItem(storageKey, String(next))
      if (localOnly) setOverrides(previous => { const updated = { ...previous }; delete updated[storageKey]; return updated })
      refreshLimits(value => value + 1)
    } catch { setOverrides(previous => ({ ...previous, [storageKey]: next })) }
  }
  return <>
    <button className="sb-mcp token-trigger" type="button" ref={anchor} data-tip={open ? undefined : hint} aria-label={hint}
      aria-haspopup="dialog" aria-expanded={open} data-warning={warning || undefined} onClick={() => setOpen(!open)}>
      <ChartNoAxesColumn aria-hidden />
      <span><span className="token-caption">{selected === 'all' ? 'Токены' : selected === 'project' ? 'Проект' : 'Чат'} · </span>{labels[period]}</span>
      <strong className="num">{display(usage.total, compact)}</strong>
    </button>
    <span role="status" className="sr-only">{warning ? 'Достигнут порог расхода токенов ' + periods[period] + ' · ' + name : ''}</span>
    <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} placement="top-end" label="Расход токенов" className="sb-mcp-pop token-pop">
      <div className="sb-mcp-head"><strong>Расход токенов</strong>
        <button type="button" className="icon-btn icon-btn-sm" aria-label="Закрыть" onClick={() => { setOpen(false); anchor.current?.focus() }}><X /></button>
      </div>
      {!connected && <small role="status">Нет связи. Показаны последние доступные данные.</small>}
      <Segmented<TokenPeriod> label="Период расхода токенов" value={period} onChange={next => {
        setPeriod(next)
        setPeriodUnsaved(!saveTokenPeriod(next))
      }} options={[
        { value: 'day', label: labels.day }, { value: 'week', label: labels.week }, { value: 'all', label: labels.all },
      ]} />
      {periodUnsaved && <small role="status">Не удалось сохранить период. Выбор действует до перезагрузки окна.</small>}
      {open && data && <>
        <Select<TokenScope> size="sm" label="Область расхода и порога" className="token-scope" placement="top-start" value={selected}
          options={[
            { value: 'all', label: 'Все чаты' },
            { value: 'project', label: 'Текущий проект', hint: project?.name, disabled: !project },
            { value: 'chat', label: 'Текущий чат', hint: chat?.title || chat?.agent, disabled: !chat },
          ]}
          display={selected === 'all' ? 'Все чаты' : (selected === 'chat' ? 'Чат · ' : 'Проект · ') + name}
          onChange={next => { setScope(next); setScopeUnsaved(!saveTokenScope(next)) }} />
        {scopeUnsaved && <small role="status">Область выбрана до перезагрузки окна.</small>}
        <Breakdown usage={usage} data={data} period={period} scope={selected} range={range} />
      </>}
      <details className="token-settings">
      <summary data-warning={warning || undefined}><Bell aria-hidden />
        {limit == null ? 'Задать порог ' + periods[period] : 'Порог ' + periods[period] + (warning ? ' достигнут' : '')}
        <span className="num">{limit != null && number.format(limit)}</span><ChevronDown aria-hidden /></summary>
      <form className="token-limit" key={storageKey} onSubmit={e => {
        e.preventDefault()
        const next = tokenThreshold(field.current?.value ?? '')
        if (next != null) { save(next); const details = e.currentTarget.closest('details'); if (details) details.open = false }
      }}>
        <label htmlFor="token-limit">Предупредить при расходе токенов {periods[period]}</label>
        <input id="token-limit" key={limit ?? 'off'} ref={field} className="input num" type="number" min="1" max={Number.MAX_SAFE_INTEGER}
          required defaultValue={limit ?? ''} aria-describedby="token-limit-status" placeholder="Например, 100000"
          onChange={e => e.currentTarget.setCustomValidity(!e.currentTarget.value || tokenThreshold(e.currentTarget.value) ? '' : 'Введите целое положительное число.')} />
        <button className="btn btn-sm" type="submit">Сохранить</button>
        {limit != null && <button className="btn btn-sm btn-ghost" type="button" onClick={() => {
          save(null)
          if (field.current) { field.current.value = ''; field.current.focus() }
        }}>Отключить</button>}
      </form>
      <small id="token-limit-status" role="status" data-warning={warning || undefined}>
        {name} · {usage.total.live ? 'подтверждено ' + number.format(settled) : display(usage.total)} {periods[period]}. {period === 'day' ? 'Отсчёт с местной полуночи. ' : period === 'week' ? 'Отсчёт с понедельника. ' : ''}
        Предупреждение не останавливает работу.
      </small>
      </details>
      {localOnly && <small role="alert">Настройка действует до перезагрузки окна.</small>}
    </Popover>
  </>
}
