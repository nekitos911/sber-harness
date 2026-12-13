import { useEffect, useMemo, useRef, useState } from 'react'
import { Bell, ChartNoAxesColumn, ChevronDown, X } from 'lucide-react'
import { activeTabOfView, useActiveCwd, useStore, useThrottledStore } from '../store'
import type { Session } from '../types'
import { readTokenPeriod, saveTokenPeriod, tokenBreakdown, tokenRange, tokenThreshold, tokenTotals, type TokenPeriod, type TokenTotals } from '../lib/tokenUsage'
import { Popover, Segmented } from './ui'
import './token-usage.css'

const storageKey = 'harness.tokenWarning'
const labels = { day: 'День', week: 'Неделя', all: 'Всего' }
const number = new Intl.NumberFormat('ru-RU')
const dates = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' })
const compact = new Intl.NumberFormat('ru-RU', { notation: 'compact', maximumFractionDigits: 1, roundingMode: 'floor' })
function display({ value, partial }: TokenTotals['total'], format = number) {
  return value == null ? '—' : (partial ? '≥' : '') + format.format(value)
}

function UsageRow({ label, usage }: { label: string; usage: TokenTotals }) {
  const value = usage.total.value
  return <div className="token-row">
    <span className="ellipsis" title={label}>{label}</span>
    <span className="num" data-tip={value != null ? 'Вход ' + display(usage.input) + ' · Выход ' + display(usage.output) : undefined}>
      {value != null ? display(usage.total) : 'Нет данных'}
    </span>
  </div>
}

function Breakdown({ usage, sessions, period, range }: {
  usage: TokenTotals; sessions: Session[]; period: TokenPeriod; range: ReturnType<typeof tokenRange>
}) {
  const spaces = useStore(s => s.workspaces)
  const trees = useStore(s => s.worktrees)
  const tab = useStore(activeTabOfView)
  const cwd = useActiveCwd()
  const { active, team, projects } = useMemo(() =>
    tokenBreakdown(sessions, tab?.startsWith('s:') ? tab.slice(2) : null, cwd, spaces, trees, range),
  [sessions, tab, cwd, spaces, trees, range])

  const measured = projects.filter(p => p.usage.total.value != null)
  const total = usage.total.value
  const chat = active && !active.virtual ? tokenTotals([active], range) : null
  const pct = total && usage.input.value && usage.output.value ? 100 * usage.input.value / total : null
  return <>
    <small>{range ? <>{dates.formatRange(range.start, range.now)} · {period === 'day' ? 'с 00:00' : 'с понедельника'}<br />
      Все чаты, включая архив · местное время</> : 'Все сохранённые чаты, включая архив.'}</small>
    <div className="token-total" aria-live="polite">
      {total != null ? <>
        <div className="token-number"><span>{usage.total.partial ? 'Учтено' : 'Итого'}</span><strong className="num">{display(usage.total)}</strong></div>
        {pct != null && <span className="token-track token-split" aria-hidden><i style={{ width: pct + '%' }} /></span>}
        <div className="token-legend">
          <span>Вход <b className="num">{usage.input.value == null ? 'Нет данных' : display(usage.input)}</b></span>
          <span>Выход <b className="num">{usage.output.value == null ? 'Нет данных' : display(usage.output)}</b></span>
        </div>
      </> : <p>{range ? 'Нет данных за период.' : 'Нет данных. Агент ещё не сообщил расход токенов.'}</p>}
      {usage.incompleteHistory ? <small>История неполная. Для части чатов нет разбивки по дням за весь период.</small>
        : usage.total.partial && <small>Не все чаты передали полную статистику.</small>}
    </div>
    {total != null && <>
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

function readThreshold() {
  try { return tokenThreshold(localStorage.getItem(storageKey) ?? '') } catch { return null }
}

export function TokenUsage() {
  const sessions = useThrottledStore(s => s.sessions, 500)
  const connected = useStore(s => s.conn === 'open')
  const all = useMemo(() => tokenTotals(sessions), [sessions])
  const anchor = useRef<HTMLButtonElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [period, setPeriod] = useState(readTokenPeriod)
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
  const usage = useMemo(() => range ? tokenTotals(sessions, range) : all, [range, sessions, all])
  const [limit, setLimit] = useState(readThreshold)
  const [localOnly, setLocalOnly] = useState(false)
  const warning = limit != null && all.total.value != null && all.total.value >= limit
  const hint = `Токены · ${labels[period]} · ${usage.total.value == null ? 'нет данных за период' : display(usage.total)}` +
    (warning ? ' · порог за всё время достигнут' : '') + (connected ? '' : ' · нет связи')
  const save = (next: number | null) => {
    setLimit(next)
    try {
      if (next == null) localStorage.removeItem(storageKey)
      else localStorage.setItem(storageKey, String(next))
      setLocalOnly(false)
    } catch { setLocalOnly(true) }
  }
  return <>
    <button className="sb-mcp token-trigger" type="button" ref={anchor} data-tip={open ? undefined : hint} aria-label={hint}
      aria-haspopup="dialog" aria-expanded={open} data-warning={warning || undefined} onClick={() => setOpen(!open)}>
      <ChartNoAxesColumn aria-hidden />
      <span><span className="token-caption">Токены · </span>{labels[period]}</span>
      <strong className="num">{display(usage.total, compact)}</strong>
    </button>
    <span role="status" className="sr-only">{warning ? 'Достигнут порог расхода токенов за всё время' : ''}</span>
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
      {open && <Breakdown usage={usage} sessions={sessions} period={period} range={range} />}
      <details className="token-settings">
      <summary><Bell />{limit == null ? 'Задать порог за всё время' : warning ? 'Порог за всё время достигнут' : 'Порог за всё время'}
        <span>{limit != null && number.format(limit)}</span><ChevronDown /></summary>
      <form className="token-limit" onSubmit={e => {
        e.preventDefault()
        const next = tokenThreshold(String(field.current?.valueAsNumber))
        if (next != null) { save(next); const details = e.currentTarget.closest('details'); if (details) details.open = false }
      }}>
        <label htmlFor="token-limit">Предупредить при расходе токенов за всё время</label>
        <input id="token-limit" ref={field} className="input num" type="number" min="1" max={Number.MAX_SAFE_INTEGER}
          required defaultValue={limit ?? ''} aria-describedby="token-limit-status" placeholder="Например, 100000" />
        <button className="btn btn-sm" type="submit">Сохранить</button>
        {limit != null && <button className="btn btn-sm btn-ghost" type="button" onClick={() => {
          save(null)
          if (field.current) { field.current.value = ''; field.current.focus() }
        }}>Отключить</button>}
      </form>
      <small id="token-limit-status" role="status" data-warning={warning || undefined}>
        Расход за всё время · {display(all.total)}. Уведомление не останавливает работу.
      </small>
      </details>
      {localOnly && <small role="alert">Настройка действует до перезагрузки окна.</small>}
    </Popover>
  </>
}
