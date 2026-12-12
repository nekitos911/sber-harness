import { useEffect, useRef, useState } from 'react'
import { api, errorText } from '../../api'
import { Button } from '../ui'
import '../model-context.css'

interface ContextRow { label: string; tokens: number; display?: string; children?: ContextRow[] }
interface Report {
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
const colors = ['#9989bb', '#668eb3', '#ba985f', '#72a390', '#ad8094', '#849ba2']
const sorted = (rows: ContextRow[]) => [...rows].sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label))

function UsageGrid({ segments, total }: { segments: { n: number; color: string }[]; total: number }) {
  let end = 0
  const bands = segments.filter(segment => segment.n > 0).map(segment => {
    end += segment.n
    return { end, color: segment.color }
  })
  return <div className="ctx-segments" aria-hidden>{Array.from({ length: 80 }, (_, i) =>
    <span key={i} style={{ backgroundColor: bands.find(b => b.end > total * (i + 0.5) / 80)?.color }} />)}</div>
}

function filterRows(rows: ContextRow[], query: string): ContextRow[] {
  return rows.flatMap(row => {
    if (row.label.toLocaleLowerCase().includes(query)) return [row]
    const children = filterRows(row.children ?? [], query)
    return children.length ? [{ ...row, children }] : []
  })
}

function Category({ row, total, color, searching }: { row: ContextRow; total: number | null; color: string; searching: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const hasChildren = !!row.children?.length
  const header = <>
    <span className="ctx-key" style={{ backgroundColor: color }} aria-hidden />
    <span className="ctx-category-name">{row.label}</span>
    <span className="num">{row.display ?? num.format(row.tokens)}</span>
    {total != null && total > 0 && <span className="ctx-share num">{percent.format(row.tokens / total)}</span>}
  </>
  if (!hasChildren) return <li className="ctx-category"><div>{header}</div></li>
  return <li className="ctx-category">
    {searching ? <div>{header}</div> :
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{header}</button>}
    {(expanded || searching) && <ul>{sorted(row.children!).map((child, i) =>
      <Category key={child.label + i} row={child} total={total} color={color} searching={searching} />)}</ul>}
  </li>
}

export function ContextAnalysis({ sessionId, model, running, liveUsed, liveAt, requestInChat }: {
  sessionId: string; model: string | null; running: boolean; liveUsed?: number; liveAt?: number; requestInChat: () => void
}) {
  const [report, setReport] = useState<Report | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const [query, setQuery] = useState('')
  const generation = useRef(0)
  const url = '/sessions/' + encodeURIComponent(sessionId) + '/context?detail=1'
  async function load(refresh: boolean) {
    const current = ++generation.current
    setBusy(true)
    setError('')
    try {
      const data = await api<Report>('GET', url + (refresh ? '&refresh=1' : ''))
      if (current === generation.current) setReport(data)
    } catch (e) {
      if (current === generation.current) setError(errorText(e))
    } finally { if (current === generation.current) setBusy(false) }
  }
  useEffect(() => {
    void load(false)
    return () => { generation.current++ }
  }, [url, model])

  const rows = report?.items ?? []
  const total = report?.nominal ?? null
  const filtered = sorted(filterRows(rows, query.trim().toLocaleLowerCase()))
  const colorOf = (label: string) => colors[Math.max(0, rows.findIndex(row => row.label === label)) % colors.length]
  const estimate = report?.scope === 'estimate'
  const stale = report?.stale || (report?.at != null && liveAt != null && liveAt > report.at && rows.length > 0)
  const free = estimate ? report.estimatedFree : report?.free
  const amount = estimate ? report.estimatedUsed : stale ? report?.used
    : liveUsed != null && (report?.used == null || (liveAt ?? 0) >= (report.usageAt ?? 0)) ? liveUsed : report?.used
  const segments = rows.map(row => ({ n: row.tokens, color: colorOf(row.label) }))
  if (free != null) segments.push({ n: free, color: 'var(--deck-3)' })
  if (report?.reserve != null) segments.push({ n: report.reserve, color: 'var(--ink-4)' })
  const accounted = segments.reduce((n, item) => n + item.n, 0)
  const limits = [['Предупреждение', report?.thresholds?.warn], ['Автосжатие', report?.thresholds?.auto], ['Жёсткий предел', report?.thresholds?.hard]] as const
  return <section className="ctx-analysis" aria-busy={busy}>
    <div className="ctx-analysis-head"><strong>Разбивка контекста</strong>
      <Button size="sm" variant="ghost" busy={busy} disabled={busy}
        tip={running ? 'Обновить показатели текущей сессии' : 'Запросить /context detail'}
        onClick={() => void load(!running)}>Обновить</Button></div>
    {busy && <p role="status">{report ? 'Обновляем разбивку…' : 'Загружаем разбивку…'}</p>}
    {error && <div><p role="alert">{error}</p><Button size="sm" variant="ghost" disabled={running}
      onClick={requestInChat}>Запросить отчёт в этом чате</Button></div>}
    {stale && <p className="ctx-stale" role="status">Данные отчёта устарели.{running ? ' Обновите после завершения хода.' : ''}</p>}
    {report?.source && <p className="muted">{report.source === 'cli-helper' ? 'Оценка CLI из отдельной сессии'
      : report.source === 'cli-session' ? (estimate ? 'Оценка CLI до первого ответа' : 'Отчёт CLI текущей сессии') : 'По каталогу CLI'}
      {report.model && ' · ' + report.model}{report.at ? ' · ' + new Date(report.at).toLocaleString('ru-RU') : ''}</p>}
    {report?.precision === 'approximate' && <p className="muted">CLI указал приблизительные значения.</p>}
    {rows.length > 0 && <>
      {total != null && total > 0 && <small className="muted">Доли от номинального окна · {report?.displays?.nominal ?? num.format(total)}</small>}
      {total != null && total > 0 && accounted <= total && <UsageGrid segments={segments} total={total} />}
      <input className="input" type="search" aria-label="Поиск по разбивке контекста" placeholder="Найти инструмент, навык или файл" value={query} onChange={e => setQuery(e.target.value)} />
      {filtered.length ? <ul className="ctx-categories">{filtered.map((row, i) => <Category key={row.label + i}
        row={row} color={colorOf(row.label)} total={total} searching={!!query.trim()} />)}</ul> : <p role="status">Совпадений нет.</p>}
    </>}
    {!rows.length && !busy && !error && <p className="muted">Разбивка по категориям ещё не получена.</p>}
    <dl className="ctx-rows">{([
      [estimate ? 'Занято по оценке CLI' : stale ? 'Занято по отчёту' : 'Занято', amount,
        amount != null && total != null && total > 0 ? `${num.format(amount)} · ${percent.format(amount / total)} окна модели` : null],
      ['Номинальное окно', total, report?.displays?.nominal], ['Эффективное окно', report?.effective, report?.displays?.effective],
      ['Резерв', report?.reserve, report?.displays?.reserve], [estimate ? 'Свободно по оценке CLI' : 'Свободно', free, null],
      ['Без разбивки', report?.unaccounted, null],
    ] as const).map(([label, amount, display]) => amount != null && <div key={label} className="ctx-stat"><dt>{label}</dt><dd className="num">{display ?? num.format(amount)}</dd></div>)}</dl>
    {report?.partial && rows.length > 0 && <p className="muted">CLI сообщил часть разбивки.</p>}
    {(limits.some(([, n]) => n != null) || report?.tier) && <details className="ctx-thresholds">
      <summary>Пороги сжатия{report?.tier && ' · ' + report.tier}</summary>
      <dl className="ctx-rows">{limits.map(([label, n], index) => n != null && <div className="ctx-stat" key={label}><dt>{label}</dt><dd className="num">{report?.displays?.[(['warn','auto','hard'] as const)[index]] ?? num.format(n)}</dd></div>)}</dl>
    </details>}
  </section>
}
