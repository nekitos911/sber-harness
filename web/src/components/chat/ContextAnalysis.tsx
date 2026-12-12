import { useEffect, useRef, useState } from 'react'
import { api, ApiError, errorText } from '../../api'
import { RefreshCw, Search, X } from 'lucide-react'
import { Button } from '../ui'
import '../model-context.css'

interface ContextRow { label: string; tokens: number; display?: string; children?: ContextRow[] }
interface Report {
  detail: boolean
  model: string | null; at: number | null; source: 'cli-helper' | 'cli-session' | 'catalogue' | null; stale?: boolean
  nominalPrecision?: 'exact' | 'approximate' | null; policyPrecision?: 'exact' | 'approximate' | null
  scope: 'estimate' | 'unknown' | 'active'; precision: 'exact' | 'approximate' | null
  used: number | null; usageAt?: number | null; estimatedUsed: number | null; free?: number | null; estimatedFree?: number | null
  effective: number | null; nominal: number | null; reserve: number | null
  thresholds?: { warn?: number | null; auto?: number | null; hard?: number | null } | null
  displays?: Partial<Record<'nominal' | 'effective' | 'reserve' | 'warn' | 'auto' | 'hard', string>>
  tier?: string | null; items: ContextRow[]; partial?: boolean; unaccounted?: number | null
}

const num = new Intl.NumberFormat('ru-RU')
const percent = new Intl.NumberFormat('ru-RU', { style: 'percent', maximumFractionDigits: 1 })
const sorted = (rows: ContextRow[]) => [...rows].sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label))

const colors = ['#9d90be', '#739bbb', '#c39d64', '#76aa97', '#bb8d9f', '#91a5a9']
const names: Record<string, string> = {
  'Memory files': 'Файлы памяти', 'Built-in tools': 'Встроенные инструменты', 'System prompt': 'Системный промпт',
  'Startup context': 'При запуске', 'Skills': 'Навыки', 'MCP tools': 'Инструменты MCP', 'Messages': 'Сообщения',
}
const labelOf = (label: string) => Object.hasOwn(names, label) ? names[label] : label

function UsageGrid({ rows, total, used }: { rows: ContextRow[]; total: number; used?: number | null }) {
  // Cumulative boundaries avoid rounding each category up. Keep the unclassified part distinct from free space.
  let end = 0
  const bands = rows.map((row, i) => ({ start: end, end: end += row.tokens, color: colors[i % colors.length], label: labelOf(row.label) }))
  if (used != null && used > end) bands.push({ start: end, end: used, color: 'var(--ink-3)', label: 'Без разбивки' })
  return <div className="ctx-segments" aria-hidden>{Array.from({ length: 100 }, (_, i) => {
    const start = total * i / 100
    const width = total / 100
    const parts = bands.filter(b => b.end > start && b.start < start + width)
    return <span key={i} title={parts.map(b => b.label).join(' · ')}>{parts.map(b =>
      <i key={b.label + b.start} style={{ background: b.color, width: 100 * (Math.min(start + width, b.end) - Math.max(start, b.start)) / width + '%' }} />)}</span>
  })}</div>
}

function filterRows(rows: ContextRow[], query: string): ContextRow[] {
  return rows.flatMap(row => {
    if ((row.label + " " + labelOf(row.label)).toLocaleLowerCase().includes(query)) return [row]
    const children = filterRows(row.children ?? [], query)
    return children.length ? [{ ...row, children }] : []
  })
}

function Category({ row, total, searching, color }: { color?: string; row: ContextRow; total: number | null; searching: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const hasChildren = !!row.children?.length
  const header = <>
    {color && <span className="ctx-key" style={{ backgroundColor: color }} aria-hidden />}
    <span className="ctx-category-name" title={row.label}>{labelOf(row.label)}</span>
    <span className="num">{row.display ?? num.format(row.tokens)}</span>
    {total != null && total > 0 && <span className="ctx-share num">{percent.format(row.tokens / total)}</span>}
  </>
  if (!hasChildren) return <li className="ctx-category"><div>{header}</div></li>
  return <li className="ctx-category">
    {searching ? <div>{header}</div> :
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{header}</button>}
    {(expanded || searching) && <ul>{sorted(row.children!).map((child, i) =>
      <Category key={child.label + i} row={child} total={total} searching={searching} />)}</ul>}
  </li>
}

export function ContextAnalysis({ sessionId, model, running, blocked, liveUsed, liveAt, limit, basis }: {
  sessionId: string; model: string | null; running: boolean; blocked: boolean; liveUsed?: number; liveAt?: number; limit?: number | null; basis: string
}) {
  const [report, setReport] = useState<Report | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const [search, setSearch] = useState(false)
  const [query, setQuery] = useState('')
  const generation = useRef(0)
  const url = '/sessions/' + encodeURIComponent(sessionId) + '/context'
  const cacheOnly = running || blocked || !model
  async function load(refresh: boolean) {
    const current = ++generation.current
    setBusy(true)
    setError('')
    try {
      const cached = await api<Report>('GET', url + '?detail=1')
      if (current !== generation.current) return
      setReport(cached)
      if (cacheOnly || (!refresh && cached.detail && !cached.stale && cached.scope !== 'unknown')) return
      try {
        const data = await api<Report>('GET', url + '?detail=1&refresh=1')
        if (current === generation.current) setReport(data)
      } catch (e) {
        if (current !== generation.current) return
        if (e instanceof ApiError && e.status === 502 && e.message.includes('не возвращает чисел') && !cached.items.length) {
          const brief = await api<Report>('GET', url + '?refresh=1')
          if (current === generation.current) setReport(brief)
        }
        throw e
      }
    } catch (e) {
      if (current === generation.current) setError(errorText(e))
    } finally { if (current === generation.current) setBusy(false) }
  }
  useEffect(() => {
    void load(false)
    return () => { generation.current++ }
  }, [url, model, running, blocked])

  const rows = sorted(report?.items ?? [])
  const total = limit ?? report?.nominal ?? null
  const source = report?.source === 'cli-helper' ? 'Оценка в отдельной сессии' :
    report?.source === 'cli-session' ? 'Снимок чата' : 'Каталог модели'
  const filtered = sorted(filterRows(rows, query.trim().toLocaleLowerCase()))
  const estimate = report?.scope === 'estimate'
  const stale = report?.stale || (report?.at != null && liveAt != null && liveAt > report.at && rows.length > 0)
  const free = estimate ? report.estimatedFree : report?.free
  const amount = estimate ? report.estimatedUsed : stale ? report?.used
    : liveUsed != null && (report?.used == null || (liveAt ?? 0) >= (report.usageAt ?? 0)) ? liveUsed : report?.used
  const limits = [['Предупреждение', report?.thresholds?.warn], ['Автосжатие', report?.thresholds?.auto], ['Жёсткий предел', report?.thresholds?.hard]] as const
  return <section className="ctx-analysis" aria-busy={busy}>
    <div className="ctx-analysis-head">
      <strong>Расход по категориям</strong>
      {!!rows.length && <button className="icon-btn icon-btn-sm" type="button" aria-label="Поиск по категориям"
        aria-expanded={search} onClick={() => { setSearch(!search); setQuery('') }}>{search ? <X /> : <Search />}</button>}
      {!cacheOnly && <Button size="sm" icon={<RefreshCw />} busy={busy} tip="Запросить новый снимок CLI без сообщения в чат"
        onClick={() => void load(true)}>Обновить оценку</Button>}
    </div>
    {busy && !report && <p role="status">Загружаем разбивку…</p>}
    {running && !blocked && <p role="status" className="muted">Обновим после завершения очереди, если окно останется открытым.</p>}
    {error && <p role="alert">{error}</p>}
    {!!rows.length && <>
      {total != null && total > 0 && <UsageGrid rows={rows} total={total} used={amount} />}
      {search && <input className="input" type="search" autoFocus aria-label="Поиск по разбивке контекста" placeholder="Инструмент, навык или файл" value={query} onChange={e => setQuery(e.target.value)} />}
      {filtered.length ? <ul className="ctx-categories">{filtered.map((row, i) => <Category key={row.label + i}
        row={row} color={colors[rows.findIndex(r => r.label === row.label) % colors.length]} total={total} searching={!!query.trim()} />)}</ul> : <p role="status">Совпадений нет.</p>}
    </>}
    {!rows.length && !busy && !error && <p className="muted">Разбивка по категориям ещё не получена.</p>}
    {report?.source && <small className="muted">{stale ? 'Прошлый снимок' : source}
      {report.at ? ' · ' + new Date(report.at).toLocaleTimeString('ru-RU') : ''}{report?.partial && ' · неполные данные'}</small>}
    {report && <details className="ctx-thresholds">
      <summary>Пороги и резерв</summary>
      <p className="muted">{limit ? basis : 'Полное окно'} · одна ячейка ≈ 1%{total ? ' (' + num.format(Math.round(total / 100)) + ' токенов)' : ''}</p>
      <dl className="ctx-rows">{([
      [estimate ? 'Занято по оценке CLI' : stale ? 'Занято по отчёту' : 'Занято', amount, null],
      ['Эффективное окно', report?.effective, report?.displays?.effective],
      ['Резерв', report?.reserve, report?.displays?.reserve], [estimate ? 'Свободно по оценке CLI' : 'Свободно', free, null],
      ['Без разбивки', report?.unaccounted, null],
    ] as const).map(([label, amount, display]) => amount != null && <div key={label} className="ctx-stat"><dt>{label}</dt><dd className="num">{display ?? num.format(amount)}</dd></div>)}</dl>
      <dl className="ctx-rows">{limits.map(([label, n], index) => n != null && <div className="ctx-stat" key={label}><dt>{label}</dt><dd className="num">{report?.displays?.[(['warn','auto','hard'] as const)[index]] ?? num.format(n)}</dd></div>)}</dl>
    </details>}
  </section>
}
