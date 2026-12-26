import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { ChevronDown, ChevronUp, X } from 'lucide-react'
import { IconButton } from '../ui'
import { firstIndex } from '../../lib/sorted'
import type { TranscriptSearchPage } from '../../ws'
import { TRANSCRIPT_SEARCH_LIMIT } from '../../../../server/transcript-view.js'

// CSS Custom Highlight API: matches are painted without touching the DOM React renders (styles: ::highlight(chat-find))
const hl = typeof Highlight !== 'undefined' && typeof CSS !== 'undefined' && 'highlights' in CSS ? CSS.highlights : null
const clearMarks = (mark: string) => { hl?.delete(mark); hl?.delete(`${mark}-cur`) }

/**
 * Every occurrence of `q` in the rendered transcript, in order. Text inside a folded block (inert) is not on screen:
 * skipped. shortcut: a match split across elements (`**полу**жирный`) is not found; a text index of the messages would be needed.
 */
function findRanges(root: HTMLElement, q: string): Range[] {
  const out: Range[] = []
  const needle = q.toLowerCase()
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    // folded (inert), hidden tabs and the find bar itself are not on screen
    acceptNode: (n) => (n.parentElement?.closest('[inert], [aria-hidden="true"], [hidden], .chat-find, script, style') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  })
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const t = (n.nodeValue ?? '').toLowerCase()
    for (let i = t.indexOf(needle); i >= 0; i = t.indexOf(needle, i + needle.length)) {
      const r = document.createRange()
      r.setStart(n, i)
      r.setEnd(n, i + needle.length)
      out.push(r)
    }
  }
  return out
}

/**
 * Ctrl/⌘+F: the chat can hand off matching across unloaded pages, while page-wide find uses rendered text.
 */
export function FindBar({ root, focusKey, search, jump, onClose, label = 'Найти в чате', mark = 'chat-find', className = 'chat-find-anchor' }: {
  root: RefObject<HTMLElement | null>
  focusKey: number // changes on each Ctrl+F: the input takes focus again
  search?: (query: string, offset: number, signal: AbortSignal) => Promise<TranscriptSearchPage>
  jump?: (id: string) => void
  onClose: () => void
  label?: string
  mark?: string // highlight name: the chat's and the page's bars paint separately
  className?: string
}) {
  const [q, setQ] = useState('')
  const [results, setResults] = useState<TranscriptSearchPage | null>(null)
  const [move, setMove] = useState<{ index: number } | null>(null)
  const [status, setStatus] = useState<'loading' | 'error' | null>(null)
  const [ranges, setRanges] = useState<Range[]>([])
  const [cur, setCur] = useState(0)
  const [go, setGo] = useState(0) // a move to a match (new query, Enter, arrows): scroll to it; a refresh while streaming does not
  const input = useRef<HTMLInputElement>(null)
  const fresh = useRef(true) // a new query starts at the first match on screen, not at the old index

  useLayoutEffect(() => { input.current?.focus({ preventScroll: true }); input.current?.select() }, [focusKey])

  useEffect(() => {
    const needle = q.trim()
    if (!move) {
      setResults(null)
      setCur(0)
    }
    if (!search || !needle) { setStatus(null); return }
    const index = move?.index ?? 0
    const offset = Math.floor(index / TRANSCRIPT_SEARCH_LIMIT) * TRANSCRIPT_SEARCH_LIMIT
    const controller = new AbortController()
    setStatus('loading')
    const timer = window.setTimeout(() => {
      search(needle, offset, controller.signal).then((value) => {
        if (controller.signal.aborted) return
        const i = index - offset
        if (move && (value.offset !== offset || !value.ids[i])) { setStatus('error'); return }
        setStatus(null)
        setResults(value)
        setCur(i)
        if (value.ids[i]) jump?.(value.ids[i])
      }, () => {
        if (!controller.signal.aborted) setStatus('error')
      })
    }, move ? 0 : 180)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [q, search, jump, move])

  // what is on screen is searched again when it changes (streaming, a block unfolded, older messages shown)
  useEffect(() => {
    const el = root.current
    const needle = q.trim()
    fresh.current = true
    if (!el || !needle) { setRanges([]); return }
    let timer = 0
    const run = () => { timer = 0; setRanges(findRanges(el, needle)) }
    run()
    const mo = new MutationObserver(() => { if (!timer) timer = window.setTimeout(run, 150) })
    mo.observe(el, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['inert'] })
    return () => { mo.disconnect(); window.clearTimeout(timer) }
  }, [q, root])

  // a new query: the first match from the top of the visible area (else the last one, the newest)
  useEffect(() => {
    if (search) return
    if (!fresh.current || !ranges.length) { setCur((c) => Math.min(c, Math.max(0, ranges.length - 1))); return }
    fresh.current = false
    const scroller = root.current?.closest('.chat-scroll') ?? root.current
    const top = scroller?.getBoundingClientRect().top ?? 0
    // ranges are in document order: a binary search measures ~log n of them (each measure forced a layout: 1.4 s for 3000 matches)
    const i = firstIndex(ranges, (r) => r.getBoundingClientRect().top >= top)
    setCur(i >= 0 ? i : ranges.length - 1)
    setGo((g) => g + 1)
  }, [ranges, root, search])

  // paint the matches, the current one stronger
  useEffect(() => {
    clearMarks(mark)
    if (!hl || !ranges.length) return
    hl.set(mark, new Highlight(...ranges))
    const selected = search ? ranges.find((r) => r.startContainer.parentElement?.closest('[data-mid]')?.getAttribute('data-mid') === results?.ids[cur]) : ranges[Math.min(cur, ranges.length - 1)]
    if (selected) hl.set(`${mark}-cur`, new Highlight(selected))
  }, [ranges, cur, mark, results, search])

  // ...and scrolled to the middle (twice: an off-screen block gets its real height once laid out)
  useEffect(() => {
    const el = ranges[cur]?.startContainer.parentElement
    if (search || !go || !el) return
    el.scrollIntoView({ block: 'center' })
    const raf = requestAnimationFrame(() => el.scrollIntoView({ block: 'center' }))
    return () => cancelAnimationFrame(raf)
  }, [go]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => clearMarks(mark), [mark])

  // Servers without an offset echo only support navigation within the first page.
  const offset = results?.offset ?? 0
  const length = !search ? ranges.length : results?.offset === undefined ? results?.ids.length ?? 0 : results.total
  const loading = status === 'loading'
  const step = (d: number) => {
    if (!length || loading) return
    const next = (offset + cur + d + length) % length
    const local = next - offset
    if (results && !results.ids[local]) { setMove({ index: next }); return }
    setStatus(null)
    setCur(local)
    if (search && results) jump?.(results.ids[local])
    else setGo((g) => g + 1)
  }
  const count = !q.trim() ? '' : status === 'error' ? 'Ошибка поиска' : search && (loading || !results) ? 'Поиск…'
    : length ? `${offset + cur + 1} из ${results?.total ?? length}${(results?.total ?? 0) > length ? ` (первые ${length})` : ''}` : 'нет'

  return (
    <div className={className}>
      <div className="chat-find" role="search" aria-label={label}>
        <input
          ref={input}
          className="chat-find-input"
          placeholder={label}
          aria-label={label}
          value={q}
          onChange={(e) => { setQ(e.target.value); setMove(null) }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1) }
            else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); step(e.key === 'ArrowUp' ? -1 : 1) }
            else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose() }
          }}
        />
        <span className="chat-find-count muted num" aria-live="polite">{count}</span>
        <IconButton size="sm" label="Предыдущее (Shift+Enter)" icon={<ChevronUp />} disabled={!length || loading} onClick={() => step(-1)} />
        <IconButton size="sm" label="Следующее (Enter)" icon={<ChevronDown />} disabled={!length || loading} onClick={() => step(1)} />
        <IconButton size="sm" label="Закрыть (Esc)" icon={<X />} onClick={onClose} />
      </div>
    </div>
  )
}
