import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { Search } from 'lucide-react'
import { api } from '../../api'
import type { Message } from '../../types'
import { previewAnswer } from './contextCompaction'
import './MessageNavigator.css'

type Entry = { id: string; n: number; at: number; text: string }
type Page = { count: number; before: number; total: number; offset: number; items: Entry[] }
type Props = {
  id: string; scroller: RefObject<HTMLDivElement | null>; list: Message[]; tail: Message[]
  latest: boolean; jump: (id: string) => void
}
const mine = (m: Message) => m.kind === 'user' && (!m.from || m.from === 'user')
const clock = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const rowHeight = 32
const previewLimit = 12

// Используем только уже показанный фрагмент, номера до него сообщает user-nav.
function previewPair(list: Message[], index: number) {
  let request: Message | undefined
  let answer: string | undefined
  for (const message of list) {
    if (request && (message.sessionId !== request.sessionId || message.turn !== request.turn || message.kind === 'user')) break
    if (mine(message)) {
      if (index-- === 0) request = message
    } else if (request && message.kind === 'assistant') {
      const text = previewAnswer(message)
      if (text.trim()) answer = text
    }
  }
  if (!request) return null
  const excerpt = (text: string) => text.slice(0, 480).replace(/\s+/gu, ' ').trim()
  return { id: request.id, text: excerpt(request.displayText ?? request.text) || 'Вложения', answer: answer && excerpt(answer) }
}
const load = (id: string, params: Record<string, string>, signal: AbortSignal) =>
  api<Page>('GET', '/sessions/' + encodeURIComponent(id) + '/messages?' + new URLSearchParams({ view: 'user-nav', ...params }),
    undefined, { signal })

export function MessageNavigator({ id, scroller, list, tail, latest, jump }: Props) {
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const hover = useRef<number | undefined>(undefined)
  const pending = useRef<AbortController | null>(null)
  const [preview, setPreview] = useState<number | null>(null)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState<'hover' | 'pinned' | null>(null)
  const [summary, setSummary] = useState({ count: 0, before: 0, anchor: '' })
  const [current, setCurrent] = useState(1)
  const [box, setBox] = useState({ top: 0, height: 0 })
  const anchor = list[0]?.id ?? ''
  const newest = tail.findLast(mine)?.id
  const lastShown = list.findLast(mine)?.id
  const { count, before } = summary

  useEffect(() => {
    const controller = new AbortController()
    load(id, { anchor, limit: '0' }, controller.signal).then(result => {
      if (controller.signal.aborted) return
      setSummary({ count: result.count, before: result.before, anchor })
      if (result.count < 2) setOpen(null)
    }).catch(() => {})
    return () => controller.abort()
  }, [id, anchor, newest])

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || count < 2) return
    const order = new Map(list.filter(mine).map((m, i) => [m.id, before + i + 1]))
    const readRows = () => el.querySelectorAll<HTMLElement>('[data-bubble="true"][data-mid]')
    let rows = readRows()
    let frame = 0
    const measure = () => {
      frame = 0
      const height = el.clientHeight
      const top = el.offsetTop + height / 2
      setBox(old => old.top === top && old.height === height ? old : { top, height })
      const line = el.getBoundingClientRect().top + Math.min(64, height / 4)
      let lo = 0, hi = rows.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        // Команда и её краткий итог имеют один и тот же id, но разные узлы.
        // У удалённого узла top равен нулю, и указатель перескакивает вперёд.
        if (!el.contains(rows[mid])) {
          rows = readRows()
          lo = 0
          hi = rows.length
          continue
        }
        if (rows[mid].getBoundingClientRect().top <= line) lo = mid + 1
        else hi = mid
      }
      const n = lo && order.get(rows[lo - 1].dataset.mid!)
      const bottom = latest && el.scrollTop > 0 && el.scrollHeight - el.scrollTop - height <= 3
      setCurrent(bottom ? count : Math.min(count, n || before || 1))
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure) }
    const observer = new ResizeObserver(schedule)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    el.addEventListener('scroll', schedule, { passive: true })
    measure()
    return () => { observer.disconnect(); el.removeEventListener('scroll', schedule); cancelAnimationFrame(frame) }
  }, [scroller, anchor, lastShown, latest, count, before])

  const cancel = () => {
    pending.current?.abort()
    pending.current = null
    clearTimeout(hover.current)
  }
  useLayoutEffect(() => () => cancel(), [id, count, anchor, newest])
  const choose = (mid: string) => {
    cancel()
    setOpen(null)
    setPreview(null)
    scroller.current?.focus({ preventScroll: true })
    jump(mid)
  }
  const jumpMark = async (n: number) => {
    cancel()
    setFailed(false)
    setOpen(null)
    const controller = new AbortController()
    pending.current = controller
    try {
      const page = await load(id, { offset: String(n - 1), anchor }, controller.signal)
      if (controller.signal.aborted) return
      const target = page.items[0]
      if (page.count !== count || target?.n !== n) {
        setSummary({ count: page.count, before: page.before, anchor })
        setFailed(true)
        return
      }
      choose(target.id)
    } catch {
      if (!controller.signal.aborted) setFailed(true)
    } finally {
      if (pending.current === controller) pending.current = null
    }
  }
  useEffect(() => {
    if (open === 'pinned') input.current?.focus({ preventScroll: true })
    const outside = (e: Event) => {
      if (root.current?.contains(e.target as Node)) return
      cancel()
      setOpen(null)
      setFailed(false)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || (!open && !pending.current && !failed)) return
      cancel()
      setFailed(false)
      if (root.current?.contains(document.activeElement)) {
        e.preventDefault()
        e.stopPropagation()
        trigger.current?.focus({ preventScroll: true })
      }
      setOpen(null)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
      document.removeEventListener('keydown', escape, true)
    }
  }, [open, failed])

  if (count < 2 || box.height < 48) return null
  const marks = Math.min(count, 19, Math.floor((box.height - 12) / 11))
  const selected = Math.round((current - 1) * (marks - 1) / (count - 1))
  const positions = Array.from({ length: marks }, (_, i) => 1 + Math.round(i * (count - 1) / (marks - 1)))
  const pair = open === 'hover' && preview && summary.anchor === anchor && count <= previewLimit && count === marks && preview > before
    ? previewPair(list, preview - before - 1) : null
  const previewTop = preview ? (positions.indexOf(preview) - (marks - 1) / 2) * 11 : 0
  return <div className="msg-nav" ref={root} style={{ top: box.top }}
    onMouseEnter={() => clearTimeout(hover.current)}
    onMouseLeave={() => {
      clearTimeout(hover.current)
      hover.current = window.setTimeout(() => setOpen(v => v === 'hover' ? null : v), 180)
    }}>
    <div className="msg-nav-trigger" role="group"
      aria-label={`Сообщения пользователя, текущее ${current} из ${count}`}
      onWheel={e => {
        if (e.ctrlKey || !scroller.current) return
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? scroller.current.clientHeight : 1
        scroller.current.scrollBy({ top: e.deltaY * unit })
      }}>
      {positions.map((n, i) => <button key={n} type="button" className="msg-nav-mark"
        ref={i === selected ? trigger : undefined} tabIndex={i === selected ? 0 : -1}
        aria-label={`Перейти к сообщению №${n}`} aria-current={i === selected || undefined} data-tip-off
        aria-keyshortcuts="ArrowLeft Space" data-number={n}
        onMouseEnter={() => {
          setPreview(n)
          clearTimeout(hover.current)
          if (!open) hover.current = window.setTimeout(() => setOpen('hover'), 130)
        }}
        onClick={() => pair && preview === n ? choose(pair.id) : void jumpMark(n)}
        onKeyDown={e => {
          if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
          const next = e.key === 'ArrowUp' ? i - 1 : e.key === 'ArrowDown' ? i + 1 :
            e.key === 'Home' ? 0 : e.key === 'End' ? marks - 1 : null
          if (next === null && e.key !== 'ArrowLeft' && e.key !== ' ') return
          e.preventDefault()
          e.stopPropagation()
          cancel()
          if (next === null) {
            setPreview(n)
            setOpen('pinned')
          } else if (positions[next]) {
            const button = e.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-number="${positions[next]}"]`)
            button?.focus({ preventScroll: true })
            setPreview(positions[next])
            setOpen('hover')
          }
        }} />)}
    </div>
    {failed && !open && <span className="msg-nav-error" role="status">Не удалось перейти. Повторите выбор.</span>}
    {pair ? <button type="button" className="msg-nav-preview" tabIndex={-1} data-tip-off
      style={{ top: `calc(50% + ${previewTop}px)`, maxHeight: Math.max(40, box.height - 12) }}
      onClick={() => choose(pair.id)}>
      <strong>{pair.text}</strong>
      {pair.answer && <span>{pair.answer}</span>}
    </button> : open && <NavigatorPanel id={id} count={count} current={current} preview={preview} height={box.height}
      input={input} pin={() => { cancel(); setOpen('pinned') }} choose={choose} />}
  </div>
}

function NavigatorPanel({ id, count, current, preview, height, input, pin, choose }: {
  id: string; count: number; current: number; preview: number | null; height: number; input: RefObject<HTMLInputElement | null>
  pin: () => void; choose: (mid: string) => void
}) {
  const listId = useId()
  const viewport = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState((preview ?? current) - 1)
  const [first, setFirst] = useState(Math.max(0, (preview ?? current) - 6))
  const [page, setPage] = useState<Page | null>(null)
  const [error, setError] = useState(false)
  const offset = Math.max(0, Math.floor(first / 50) * 50 - 20)
  const total = page?.total ?? (query ? 0 : count)
  const option = page?.items[cursor - page.offset]

  useEffect(() => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      load(id, { offset: String(offset), q: query }, controller.signal).then(result => {
        if (!controller.signal.aborted) { setPage(result); setError(false) }
      }).catch(() => { if (!controller.signal.aborted) setError(true) })
    }, query && !page ? 120 : 35)
    return () => { clearTimeout(timer); controller.abort() }
  }, [id, offset, query, count])

  useLayoutEffect(() => {
    const el = viewport.current!
    if (query && page) return
    const target = preview ?? current
    setCursor(query ? 0 : target - 1)
    el.scrollTop = query ? 0 : Math.max(0, (target - 0.5) * rowHeight - el.clientHeight / 2)
    setFirst(Math.floor(el.scrollTop / rowHeight))
  }, [query, preview])

  const navigate = (index: number) => {
    const el = viewport.current!
    const next = Math.max(0, Math.min(total - 1, index))
    setCursor(next)
    if (next * rowHeight < el.scrollTop) el.scrollTop = next * rowHeight
    else if ((next + 1) * rowHeight > el.scrollTop + el.clientHeight)
      el.scrollTop = (next + 1) * rowHeight - el.clientHeight
    setFirst(Math.floor(el.scrollTop / rowHeight))
  }
  return <div className="msg-nav-panel" style={{ maxHeight: Math.max(96, height - 12) }}
    onPointerDown={pin} onFocus={pin}>
    <label className="msg-nav-filter"><Search size={14} aria-hidden />
      <input ref={input} type="text" role="combobox" aria-controls={listId} aria-expanded="true"
        aria-activedescendant={option ? listId + '-' + option.n : undefined}
        aria-label="Фильтр сообщений" placeholder="Фильтр сообщений" maxLength={256} value={query}
        onChange={e => {
          const value = e.target.value
          setQuery(value); setPage(null); setError(false)
          setCursor(value ? 0 : current - 1)
          setFirst(value ? 0 : Math.max(0, current - 6))
        }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return
          if (e.key === 'Enter' && option) choose(option.id)
          else if (e.key === 'ArrowDown') navigate(cursor + 1)
          else if (e.key === 'ArrowUp') navigate(cursor - 1)
          else if (e.key === 'PageDown') navigate(cursor + 8)
          else if (e.key === 'PageUp') navigate(cursor - 8)
          else if (!query && e.key === 'Home') navigate(0)
          else if (!query && e.key === 'End') navigate(total - 1)
          else return
          e.preventDefault()
          e.stopPropagation()
        }} />
    </label>
    <div ref={viewport} className="msg-nav-list" id={listId} role="listbox" aria-label="Сообщения пользователя"
      onScroll={e => setFirst(Math.floor(e.currentTarget.scrollTop / rowHeight))}>
      {error || !total ? <div className="msg-nav-empty" role="status">{error ? 'Не удалось загрузить сообщения' : page ? 'Ничего не найдено' : 'Поиск…'}</div>
        : <div style={{ height: total * rowHeight, position: 'relative' }}>
          {page?.items.map((item, i) => {
            const index = page.offset + i
            return <div key={item.id} id={listId + '-' + item.n} role="option" aria-selected={cursor === index}
              aria-setsize={total} aria-posinset={index + 1} aria-current={current === item.n || undefined}
              className="msg-nav-option" style={{ top: index * rowHeight, height: rowHeight }}
              onClick={() => choose(item.id)}>
              <span>{item.n}</span><span className="ellipsis">{item.text}</span><time>{item.at ? clock.format(item.at) : '—'}</time>
            </div>
          })}
        </div>}
    </div>
  </div>
}
