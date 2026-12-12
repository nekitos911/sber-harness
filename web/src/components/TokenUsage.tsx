import { useMemo, useRef, useState } from 'react'
import { Bell, ChartNoAxesColumn, ChevronDown, TriangleAlert, X } from 'lucide-react'
import { activeTabOfView, useActiveCwd, useStore, useThrottledStore } from '../store'
import type { Session } from '../types'
import { tokenBreakdown, tokenThreshold, tokenTotals, type TokenTotals } from '../lib/tokenUsage'
import { Popover } from './ui'
import './token-usage.css'

const storageKey = 'harness.tokenWarning'
const number = new Intl.NumberFormat('ru-RU')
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

function Breakdown({ all, sessions }: { all: TokenTotals; sessions: Session[] }) {
  const spaces = useStore(s => s.workspaces)
  const trees = useStore(s => s.worktrees)
  const tab = useStore(activeTabOfView)
  const cwd = useActiveCwd()
  const { active, team, projects } = useMemo(() =>
    tokenBreakdown(sessions, tab?.startsWith('s:') ? tab.slice(2) : null, cwd, spaces, trees),
  [sessions, tab, cwd, spaces, trees])

  const measured = projects.filter(p => p.usage.total.value != null)
  const total = all.total.value
  const chat = active && !active.virtual ? tokenTotals([active]) : null
  const pct = total && all.input.value && all.output.value ? 100 * all.input.value / total : null
  return <>
    <div className="token-total">
      {total != null ? <>
        <div className="token-number"><span>{all.total.partial ? 'Учтено' : 'Всего'}</span><strong className="num">{number.format(total)}</strong></div>
        {pct != null && <span className="token-track token-split" aria-hidden><i style={{ width: pct + '%' }} /></span>}
        <div className="token-legend">
          <span>Вход <b className="num">{all.input.value == null ? 'Нет данных' : number.format(all.input.value)}</b></span>
          <span>Выход <b className="num">{all.output.value == null ? 'Нет данных' : number.format(all.output.value)}</b></span>
        </div>
        {all.total.partial && <small>Не все чаты передали статистику.</small>}
      </> : <p>Нет данных. Агент ещё не сообщил расход токенов.</p>}
    </div>
    {total != null && <>
      {chat && <UsageRow label="Текущий чат" usage={chat} />}
      {(team.length > 1 || active?.virtual) && <details>
        <summary>Чат с командой <span>{display(tokenTotals(team).total)}</span><ChevronDown /></summary>
        {team.map(s => <UsageRow key={s.id} label={s.title || s.agent} usage={tokenTotals([s])} />)}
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
  const [limit, setLimit] = useState(readThreshold)
  const [localOnly, setLocalOnly] = useState(false)
  const warning = limit != null && all.total.value != null && all.total.value >= limit
  const hint = `Токены · ${all.total.value == null ? 'нет данных' : display(all.total)}${warning ? ' · порог достигнут' : ''}${connected ? '' : ' · нет связи'}`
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
      {warning ? <TriangleAlert aria-hidden /> : <ChartNoAxesColumn aria-hidden />}
      <span>Токены</span><strong className="num">{display(all.total, compact)}</strong>
    </button>
    <span role="status" className="sr-only">{warning ? 'Достигнут порог расхода токенов' : ''}</span>
    <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} placement="top-end" label="Расход токенов" className="sb-mcp-pop token-pop">
      <div className="sb-mcp-head"><strong>Расход токенов</strong>
        <button type="button" className="icon-btn icon-btn-sm" aria-label="Закрыть" onClick={() => { setOpen(false); anchor.current?.focus() }}><X /></button>
      </div>
      {!connected && <small role="status">Нет связи. Показаны последние доступные данные.</small>}
      <small>Сколько текста обработано за всё время во всех сохранённых чатах, включая архив.</small>
      {open && <Breakdown all={all} sessions={sessions} />}
      <details className="token-settings">
      <summary><Bell />{limit == null ? 'Уведомлять о расходе' : warning ? 'Порог достигнут' : 'Порог уведомления'}
        <span>{limit != null && number.format(limit)}</span><ChevronDown /></summary>
      <form className="token-limit" onSubmit={e => {
        e.preventDefault()
        const next = tokenThreshold(String(field.current?.valueAsNumber))
        if (next != null) { save(next); const details = e.currentTarget.closest('details'); if (details) details.open = false }
      }}>
        <label htmlFor="token-limit">Предупредить при расходе токенов</label>
        <input id="token-limit" ref={field} className="input num" type="number" min="1" max={Number.MAX_SAFE_INTEGER}
          required defaultValue={limit ?? ''} aria-describedby="token-limit-status" placeholder="Например, 100000" />
        <button className="btn btn-sm" type="submit">Сохранить</button>
        {limit != null && <button className="btn btn-sm btn-ghost" type="button" onClick={() => {
          save(null)
          if (field.current) { field.current.value = ''; field.current.focus() }
        }}>Отключить</button>}
      </form>
      <small id="token-limit-status" role="status" data-warning={warning || undefined}>
        Учитываются все чаты, включая архив. Работа продолжится и после уведомления.
      </small>
      </details>
      {localOnly && <small role="alert">Настройка действует до перезагрузки окна.</small>}
    </Popover>
  </>
}
