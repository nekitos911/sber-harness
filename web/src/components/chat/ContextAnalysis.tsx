import { useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError, errorText } from '../../api'
import { getState, useStore, useThrottledStore } from '../../store'
import { contextBlocked, contextBusy, contextPresentation, estimateChatContext, profileBusy, type ContextRow } from '../../lib/chatContextEstimate'
import { RefreshCw, Search, X } from 'lucide-react'
import { Button } from '../ui'
import '../model-context.css'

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

function Category({ row, total, searching, color, approximate }: { color?: string; row: ContextRow; total: number | null; searching: boolean; approximate?: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const hasChildren = !!row.children?.length
  const header = <>
    {color && <span className="ctx-key" style={{ backgroundColor: color }} aria-hidden />}
    <span className="ctx-category-name" title={row.label}>{labelOf(row.label)}</span>
    <span className="num">{approximate && '≈ '}{row.display ?? num.format(row.tokens)}</span>
    {total != null && total > 0 && <span className="ctx-share num">{percent.format(row.tokens / total)}</span>}
  </>
  if (!hasChildren) return <li className="ctx-category"><div>{header}</div></li>
  return <li className="ctx-category">
    {searching ? <div>{header}</div> :
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{header}</button>}
    {(expanded || searching) && <ul>{sorted(row.children!).map((child, i) =>
      <Category key={child.label + i} row={child} total={total} searching={searching} approximate={approximate} />)}</ul>}
  </li>
}

function LocalContext({ sessionId, compressedThrough }: { sessionId: string; compressedThrough?: number }) {
  const messages = useThrottledStore(s => s.messages[sessionId], 250)
  const partial = useStore(s => !!(s.transcripts[sessionId]?.before || s.transcripts[sessionId]?.offset))
  const estimate = useMemo(() => estimateChatContext(messages ?? [], sessionId, compressedThrough), [messages, sessionId, compressedThrough])
  const { rows, total, truncated } = estimate
  if (!total) return <p className="muted">{compressedThrough != null ? 'После сжатия пока нет новых сообщений.' : 'Пока нет текста для оценки.'}</p>
  return <div className="ctx-local">
    <div className="ctx-usage">
      <span>{partial ? 'Загружена часть истории' : compressedThrough != null ? 'После сжатия' : 'Загруженная переписка'}</span>
      <strong className="num">≈ {num.format(total)} токенов</strong>
    </div>
    <div className="ctx-local-bar" aria-hidden>{rows.map((row, i) =>
      <span key={row.label} style={{ backgroundColor: colors[i % colors.length], flex: row.tokens }} />)}</div>
    <ul className="ctx-categories">{rows.map((row, i) =>
      <Category key={row.label} color={colors[i % colors.length]} row={row} total={total} searching={false} approximate />)}</ul>
    <small className="muted">Доли от загруженного текста, условно 4 байта на токен. Без системных инструкций и вложений.
      {truncated && ' Часть вывода инструментов обрезана.'}</small>
  </div>
}

export function ContextAnalysis({ sessionId, model, running, blocked, liveUsed, liveAt, limit, basis, canReport, compressedThrough }: {
  sessionId: string; model: string | null; running: boolean; blocked: boolean; liveUsed?: number; liveAt?: number; limit?: number | null; basis: string
  canReport: boolean; compressedThrough?: number
}) {
  const [report, setReport] = useState<Report | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(canReport)
  const [search, setSearch] = useState(false)
  const [query, setQuery] = useState('')
  const request = useRef<AbortController | null>(null)
  const url = '/sessions/' + encodeURIComponent(sessionId) + '/context'
  const cacheOnly = running || blocked || !model || !canReport
  async function load(refresh: boolean) {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const { signal } = controller
    const read = async (suffix: string) => {
      const data = await api<Report>('GET', url + suffix, undefined, { signal })
      return model && data.model && data.model.toLowerCase() !== model.toLowerCase() ? null : data
    }
    const canMeasure = () => {
      const { sessions } = getState()
      const chat = sessions.find(s => s.id === sessionId)
      return !signal.aborted && !cacheOnly && chat && !contextBlocked(chat) && !contextBusy(chat) && !profileBusy(sessions, chat.agent)
    }
    setBusy(true)
    setError('')
    try {
      const cached = await read('?detail=1')
      if (signal.aborted) return
      setReport(cached)
      if (!cached || !canMeasure() || (!refresh && contextPresentation(cached, liveAt, running).reuse)) return
      if (!refresh) {
        // Background chat events can spend up to 500 ms in the WebSocket batch.
        await new Promise(resolve => window.setTimeout(resolve, 500))
        if (!canMeasure()) return
      }
      try {
        const data = await read('?detail=1&refresh=1')
        if (!signal.aborted) setReport(data)
      } catch (e) {
        if (!canMeasure()) return
        if (e instanceof ApiError && e.status === 502 && e.message.includes('не возвращает чисел')) {
          if (!cached.items.length) {
            const brief = await read('?refresh=1')
            if (!signal.aborted) setReport(brief)
          }
          return
        }
        throw e
      }
    } catch (e) {
      if (!signal.aborted) setError(errorText(e))
    } finally { if (!signal.aborted) setBusy(false) }
  }
  useEffect(() => {
    if (!canReport) { setReport(null); setBusy(false); setError(''); return }
    let active = true
    queueMicrotask(() => { if (active) void load(false) })
    return () => { active = false; request.current?.abort() }
  }, [url, model, running, blocked, canReport])

  const rows = sorted(report?.items ?? [])
  const { local, stale } = contextPresentation(report, liveAt, running)
  const total = stale ? report?.effective ?? report?.nominal ?? null : limit ?? report?.nominal ?? null
  const estimate = report?.scope === 'estimate'
  const source = report?.source === 'cli-helper' ? 'Оценка в отдельной сессии' :
    report?.source === 'cli-session' ? estimate ? 'Оценка CLI при запуске' : 'Снимок чата' : 'Каталог модели'
  const filter = local ? '' : query.trim().toLocaleLowerCase()
  const filtered = filter ? filterRows(rows, filter) : rows
  const free = estimate ? report.estimatedFree : report?.free
  const amount = estimate ? report.estimatedUsed : stale ? report?.used
    : liveUsed != null && (report?.used == null || (liveAt ?? 0) >= (report.usageAt ?? 0)) ? liveUsed : report?.used
  const limits = [['Предупреждение', report?.thresholds?.warn], ['Автосжатие', report?.thresholds?.auto], ['Жёсткий предел', report?.thresholds?.hard]] as const
  const breakdown = !!rows.length && <>
    {total != null && total > 0 && <UsageGrid rows={rows} total={total} used={amount} />}
    {!local && search && <input className="input" type="search" autoFocus aria-label="Поиск по разбивке контекста" placeholder="Инструмент, навык или файл" value={query} onChange={e => setQuery(e.target.value)} />}
    {filtered.length ? <ul className="ctx-categories">{filtered.map((row, i) => <Category key={row.label + i}
      row={row} color={colors[rows.findIndex(r => r.label === row.label) % colors.length]} total={total} searching={!!filter} />)}</ul> : <p role="status">Совпадений нет.</p>}
  </>
  const caption = <>{stale ? estimate ? 'Прошлая оценка CLI' : 'Прошлый снимок CLI' : source}
    {report?.at ? ' · ' + new Date(report.at).toLocaleTimeString('ru-RU') : ''}{report?.partial && ' · неполные данные'}</>
  return <section className="ctx-analysis" aria-busy={busy}>
    <div className="ctx-analysis-head">
      <strong>{local ? 'Локальная оценка переписки' : 'Расход по категориям'}</strong>
      {!local && <button className="icon-btn icon-btn-sm" type="button" aria-label="Поиск по категориям"
        aria-expanded={search} onClick={() => { setSearch(!search); setQuery('') }}>{search ? <X /> : <Search />}</button>}
      {!cacheOnly && <Button size="sm" icon={<RefreshCw />} busy={busy} tip="Запросить новый снимок CLI без сообщения в чат"
        onClick={() => void load(true)}>Обновить оценку</Button>}
    </div>
    {local && <LocalContext sessionId={sessionId} compressedThrough={compressedThrough} />}
    {running && !blocked && canReport && model && <small className="muted">Обновим отчёт CLI, когда агент освободится.</small>}
    {error && <p role="alert">{error}</p>}
    {local ? breakdown && <details className="ctx-cached"><summary>{caption}</summary>{breakdown}</details>
      : <><small className="muted">{caption}</small>{breakdown}</>}
    {report && !stale && (rows.length > 0 || report.effective != null || report.reserve != null || limits.some(([, n]) => n != null)) && <details className="ctx-thresholds">
      <summary>Пороги и резерв</summary>
      {!!rows.length && !!total && <p className="muted">{limit ? basis : 'Полное окно'} · одна ячейка ≈ 1% ({num.format(Math.round(total / 100))} токенов)</p>}
      <dl className="ctx-rows">{([
      [estimate ? 'Занято по оценке CLI' : 'Занято', amount, null],
      ['Эффективное окно', report?.effective, report?.displays?.effective],
      ['Резерв', report?.reserve, report?.displays?.reserve], [estimate ? 'Свободно по оценке CLI' : 'Свободно', free, null],
      ['Без разбивки', report?.unaccounted, null],
    ] as const).map(([label, amount, display]) => amount != null && <div key={label} className="ctx-stat"><dt>{label}</dt><dd className="num">{display ?? num.format(amount)}</dd></div>)}</dl>
      <dl className="ctx-rows">{limits.map(([label, n], index) => n != null && <div className="ctx-stat" key={label}><dt>{label}</dt><dd className="num">{report?.displays?.[(['warn','auto','hard'] as const)[index]] ?? num.format(n)}</dd></div>)}</dl>
    </details>}
  </section>
}
