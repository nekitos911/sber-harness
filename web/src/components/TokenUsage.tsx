import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { Bell, ChartNoAxesColumn, ChevronDown, CircleHelp, History, RotateCcw, X } from 'lucide-react'
import { api, errorText } from '../api'
import { activeTabOfView, setState, useActiveCwd, useStore, useThrottledStore } from '../store'
import type { TokenActivity, TokenCounter, TokenResetRecord } from '../types'
import { readTokenPeriod, readTokenScope, saveTokenPeriod, saveTokenScope, tokenBreakdown, tokenMeterSessions, tokenRange, tokenThreshold, tokenTotals, tokenWarningKey, type TokenPeriod, type TokenScope, type TokenTotals } from '../lib/tokenUsage'
import { usagePercent } from './chat/contextRingUsage'
import { Popover, Segmented, Select } from './ui'
import './token-usage.css'

const labels = { day: 'День', week: 'Неделя', month: 'Месяц', all: 'Всего' }
const periodOptions = (Object.keys(labels) as TokenPeriod[]).map(value => ({ value, label: labels[value] }))
const periods = { day: 'за день', week: 'за неделю', month: 'за месяц', all: 'за всё время' }
const starts = { day: 'с 00:00', week: 'с понедельника', month: 'с 1-го числа' }
const number = new Intl.NumberFormat('ru-RU')
const dates = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' })
const timestamp = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'medium' })
const compact = new Intl.NumberFormat('ru-RU', { notation: 'compact', maximumFractionDigits: 1, roundingMode: 'floor' })
function display({ value, partial, live }: TokenTotals['total'], format = number) {
  return value == null ? '—' : (live ? '≈' : partial ? '≥' : '') + format.format(value)
}

const categories: Record<keyof TokenActivity, [string, string]> = {
  text: ['Ваши запросы', '#739bbb'], agents: ['Сообщения агентов', '#bb8d9f'],
  skills: ['Навыки', '#c39d64'], mcp: ['MCP', '#9d90be'], files: ['Файлы', '#76aa97'],
  tools: ['Прочие инструменты', '#91a5a9'], answers: ['Ответы', '#cb8368'], instructions: ['Инструкции ≈', '#9aab65'],
}

function Activity({ activity }: { activity?: TokenActivity }) {
  const rows = (Object.keys(categories) as (keyof TokenActivity)[]).flatMap(key => {
    const row = activity?.[key]
    return row && (row.count || row.chars) ? [{ key, label: categories[key][0], color: categories[key][1], ...row }] : []
  }).sort((a, b) => b.chars - a.chars || b.count - a.count)
  if (!rows.length) return <small className="token-empty">Пока нет замеров по категориям</small>
  const chars = rows.reduce((sum, row) => sum + row.chars, 0)
  const actions = rows.reduce((sum, row) => sum + row.count, 0)
  const share = (n: number) => chars ? usagePercent(100 * n / chars) : '—'
  return <details className="token-activity">
    <summary>
      <span className="token-activity-title">Объём по категориям
        <span className="num">{number.format(chars)} симв.</span><ChevronDown aria-hidden />
      </span>
      {chars > 0 && <>
        <span className="token-band" aria-hidden>{rows.map(row =>
          <i key={row.key} style={{ backgroundColor: row.color, flex: row.chars }} />)}</span>
        <span className="token-top">{rows.filter(row => row.chars).slice(0, 3).map(row =>
          <span key={row.key}><i style={{ backgroundColor: row.color }} />{row.label} {share(row.chars)}</span>)}</span>
      </>}
    </summary>
    <table className="token-table num">
      <thead><tr><th>Категория</th><th>Действия</th><th>Символы</th><th>Доля</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.key}>
        <th scope="row"><i style={{ backgroundColor: row.color }} />{row.label}</th>
        <td data-label="Действий">{number.format(row.count)}</td>
        <td data-label="Символов">{number.format(row.chars)}</td><td>{share(row.chars)}</td>
      </tr>)}</tbody>
      <tfoot><tr><th scope="row">Всего</th><td data-label="Действий">{number.format(actions)}</td>
        <td data-label="Символов">{number.format(chars)}</td><td>{share(chars)}</td></tr></tfoot>
    </table>
  </details>
}

function CalculationHelp() {
  return <details className="token-method">
    <summary><CircleHelp aria-hidden />Как считается</summary>
    <small>Токены сообщает модель. Вход уже включает контекст каждого запроса и чтение из кэша. Знак ≥ означает неполные данные, ≈ — оценку, прочерк — нет сведений.</small>
    <small>Доли рассчитаны по символам. GigaCode не сообщает расход токенов по категориям. С этой версии учитываем сообщения и вызовы инструментов в завершённых ходах, их видимый текст, параметры и ответы.</small>
    <small>Инструкции — оценка текста, который Harness добавляет к запросу. Скрытый промпт модели сюда не входит. Кольцо в чате оценивает текущий контекст отдельно от расхода.</small>
    <small>Периоды начинаются по местному времени. До обновления хранились только последние 7 дней, поэтому первый месяц может быть неполным.</small>
  </details>
}

function CacheRows({ cache }: { cache: NonNullable<TokenTotals['cache']> }) {
  return <>
    <div>Вход из кэша <span className="num">{number.format(cache.read)}</span></div>
    <div>Вход без кэша <span className="num">{number.format(cache.uncached)}</span></div>
    {cache.unknown > 0 && <div>Вход без сведений о кэше <span className="num">{number.format(cache.unknown)}</span></div>}
  </>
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

function Breakdown({ usage, data, scope, range, since }: {
  usage: TokenTotals; data: ReturnType<typeof tokenBreakdown>; scope: TokenScope
  range: ReturnType<typeof tokenRange>; since: number
}) {
  const { active, team, projects } = data
  const measured = projects.filter(p => p.usage.total.value || p.usage.waiting)
  const confirmed = usage.settled ?? usage
  const total = confirmed.total.value
  const chat = active && !active.virtual ? tokenTotals([active], range, [], since) : null
  const pct = total && confirmed.input.value && confirmed.output.value ? 100 * confirmed.input.value / total : null
  const afterReset = since > 0 && (!range || since >= range.start)
  return <>
    <small>{afterReset ? 'После сброса ' + timestamp.format(since)
      : range ? dates.formatRange(range.start, range.now) : 'За всё время'}
      {scope !== 'chat' && ' · включая архив'}</small>
    <div className="token-total" aria-live="polite">
      {total != null ? <>
        <div className="token-number"><span>{usage.total.live ? 'Подтверждено' : confirmed.total.partial ? 'Учтено токенов' : 'Итого токенов'}</span><strong className="num">{display(confirmed.total)}</strong></div>
        {pct != null && <span className="token-track token-split" aria-hidden><i style={{ width: pct + '%' }} /></span>}
        <div className="token-legend">
          <span>Вход <b className="num">{confirmed.input.value == null ? 'Нет данных' : display(confirmed.input)}</b></span>
          <span>Выход <b className="num">{confirmed.output.value == null ? 'Нет данных' : display(confirmed.output)}</b></span>
          {!!confirmed.input.value && !confirmed.cache && <span className="token-no-cache">Кэш —</span>}
        </div>
        {(confirmed.cache || !!confirmed.deleted) && <div className="token-accounting">
          {!!confirmed.deleted && <div>В том числе в удалённых чатах <span className="num">{number.format(confirmed.deleted)}</span></div>}
          {confirmed.cache && <CacheRows cache={confirmed.cache} />}
        </div>}
      </> : <p>{usage.waiting || usage.total.live ? 'Ждём итог текущего хода.' : range ? 'Нет данных за период.' : 'Нет данных. Агент ещё не сообщил расход токенов.'}</p>}
      {!!usage.total.live && <div className="token-accounting">
        <div>В работе, предварительно <span className="num">≈{number.format(usage.total.live)}</span></div>
        <div>С учётом незавершённых ходов <span className="num">{display(usage.total)}</span></div>
      </div>}
      {usage.waiting && total != null && <small>По части текущих ходов ещё нет данных.</small>}
      {(confirmed.incompleteHistory || confirmed.total.partial) && <small>Неполные данные</small>}
    </div>
    <Activity activity={confirmed.activity} />
    {(!!usage.total.value || usage.waiting) && scope === 'all' && <>
      {chat && <UsageRow label="Текущий чат" usage={chat} />}
      {(team.length > 1 || active?.virtual) && <details>
        <summary>Чат с командой <span>{display(tokenTotals(team, range, [], since).total)}</span><ChevronDown aria-hidden /></summary>
        {team.map(s => <UsageRow key={s.id} label={s.title || s.agent} usage={tokenTotals([s], range, [], since)} />)}
      </details>}
      {measured.length > 0 && <details className="token-projects">
        <summary>По проектам <span>{measured.length}</span><ChevronDown aria-hidden /></summary>
        {measured.map(p => <UsageRow key={p.id ?? ''} label={p.name} usage={p.usage} />)}
      </details>}
    </>}
  </>
}

function historicalTotal(counter: TokenCounter) {
  const value = counter.input + counter.output
  return counter.partial && !value ? '—' : display({ value, partial: !!counter.partial })
}

function ResetHistory({ history, summary }: { history: TokenResetRecord[]; summary: RefObject<HTMLElement | null> }) {
  const [open, setOpen] = useState(false)
  return <details className="token-history" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary ref={summary}><History aria-hidden />История сбросов <span>{history.length}</span><ChevronDown aria-hidden /></summary>
    <small>Все проекты и чаты на момент сброса</small>
    {open && history.map(({ at, ...record }, index) => {
      const { input, cacheInput, cacheRead, activity } = record.all
      return <details key={at} className="token-record" open={index === 0}>
        <summary><time dateTime={new Date(at).toISOString()}>{timestamp.format(at)}</time>
          <span className="num">{historicalTotal(record.all)}</span><ChevronDown aria-hidden /></summary>
        <table className="token-table num">
          <thead><tr><th>Период</th><th>Вход</th><th>Выход</th><th>Итого</th></tr></thead>
          <tbody>{periodOptions.map(({ value, label }) => {
            const row = record[value]
            return <tr key={value}><th scope="row">{label}</th>
              <td data-label="Вход">{!row.input && row.partial ? '—' : number.format(row.input)}</td>
              <td data-label="Выход">{!row.output && row.partial ? '—' : number.format(row.output)}</td>
              <td>{historicalTotal(row)}</td>
            </tr>
          })}</tbody>
        </table>
        {(cacheInput != null || activity) && <small>За весь период до сброса</small>}
        {cacheInput != null && cacheRead != null && <div className="token-accounting">
          <CacheRows cache={{ read: cacheRead, uncached: cacheInput - cacheRead, unknown: input - cacheInput }} />
        </div>}
        {activity && <Activity activity={activity} />}
      </details>
    })}
  </details>
}

function ResetControls({ history, connected, amount }: { history: TokenResetRecord[]; connected: boolean; amount: TokenTotals['total'] }) {
  const since = history[0]?.at ?? 0
  const [expected, setExpected] = useState<number | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const button = useRef<HTMLButtonElement>(null)
  const summary = useRef<HTMLElement>(null)
  const disabled = !connected || !amount.value || saving
  useEffect(() => {
    if (expected != null && expected !== since) {
      setExpected(null)
      setSaving(false)
      summary.current?.focus()
    }
  }, [since, expected])
  const cancel = () => {
    setExpected(null)
    requestAnimationFrame(() => button.current?.focus())
  }
  const reset = async () => {
    if (disabled || expected !== since) return
    setSaving(true)
    setError('')
    try {
      const result = await api<{ history: TokenResetRecord[] }>('POST', '/token-usage/reset', { confirm: true, expectedResetAt: expected })
      // The WebSocket may have already delivered this reset and newer receipts.
      setState(s => result.history[0].at > (s.tokenResetHistory?.[0]?.at ?? 0)
        ? { tokenResetHistory: result.history, deletedTokenUsage: [] } : {})
    } catch (e) {
      setSaving(false)
      setError(errorText(e))
      cancel()
    }
  }
  return <>
    {history.length > 0 && <ResetHistory history={history} summary={summary} />}
    {expected === since ? <div className="token-reset-confirm" role="group" aria-labelledby="token-confirm-title" aria-describedby="token-confirm-info">
      <strong id="token-confirm-title">Сбросить счётчики за все периоды?</strong>
      <small id="token-confirm-info">Расход обнулится во всех проектах и чатах. Общие итоги останутся в истории. Переписка и пороги сохранятся.</small>
      <small>Подтверждённый расход по всем чатам — <b className="num">{display(amount)}</b>. Незавершённые ходы войдут в новый период.</small>
      <div>
        <button type="button" className="btn btn-sm" autoFocus disabled={saving} onClick={cancel}>Отмена</button>
        <button type="button" className="btn btn-sm btn-primary btn-danger" disabled={disabled} onClick={reset}>
          {saving ? 'Сбрасываем…' : 'Сбросить для всех'}
        </button>
      </div>
    </div> : <div className="token-actions">
      <CalculationHelp />
      <button type="button" className="btn btn-sm btn-ghost token-reset" ref={button} disabled={disabled}
        onClick={() => { setError(''); setExpected(since) }}><RotateCcw aria-hidden />Сбросить счётчики</button>
    </div>}
    {error && <small className="token-error" role="alert">{error}</small>}
    {since > 0 && <span className="sr-only" role="status">Последний сброс {timestamp.format(since)}</span>}
  </>
}

function readThreshold(storageKey: string) {
  try { return tokenThreshold(localStorage.getItem(storageKey) ?? '') } catch { return null }
}

export function TokenUsage() {
  // Read live sessions and retained totals together so a deletion never counts twice.
  const { sessions: original, deletedTokenUsage, history } = useThrottledStore(s => ({
    sessions: s.sessions, deletedTokenUsage: s.deletedTokenUsage, history: s.tokenResetHistory ?? [],
  }), 500)
  const since = history[0]?.at ?? 0
  const sessions = useMemo(() => tokenMeterSessions(original, since), [original, since])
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
    ? tokenBreakdown(sessions, tab?.startsWith('s:') ? tab.slice(2) : null, cwd, spaces, trees, range, deletedTokenUsage, since) : null,
  [open, scope, sessions, tab, cwd, spaces, trees, range, deletedTokenUsage, since])
  const chat = data?.active && !data.active.virtual ? data.active : undefined
  const project = data?.project
  const selected: TokenScope = scope === 'project' && project ? 'project' : scope === 'chat' && chat ? 'chat' : 'all'
  const target = selected === 'chat' ? chat : selected === 'project' ? project : null
  const name = selected === 'project' ? project!.name : selected === 'chat' ? chat!.title || chat!.agent : 'Все чаты'
  const usage = useMemo(() => selected === 'project' ? project!.usage
    : selected === 'chat' ? tokenTotals([chat!], range, [], since)
    : tokenTotals(sessions, range, deletedTokenUsage, since), [selected, project, chat, sessions, range, deletedTokenUsage, since])
  const global = useMemo(() => !open || selected === 'all' && !range ? usage
    : tokenTotals(sessions, undefined, deletedTokenUsage, since), [open, selected, range, usage, sessions, deletedTokenUsage, since])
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
  const settled = (usage.settled ?? usage).total.value ?? 0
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
      }} options={periodOptions} />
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
        <Breakdown usage={usage} data={data} scope={selected} range={range} since={since} />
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
        {name} · {usage.total.live ? 'подтверждено ' + number.format(settled) : display(usage.total)} {periods[period]}. {range && since < range.start && 'Отсчёт ' + starts[range.period] + '. '}
        Предупреждение не останавливает работу.
      </small>
      </details>
      {localOnly && <small role="alert">Настройка действует до перезагрузки окна.</small>}
      <ResetControls history={history} connected={connected} amount={(global.settled ?? global).total} />
    </Popover>
  </>
}
