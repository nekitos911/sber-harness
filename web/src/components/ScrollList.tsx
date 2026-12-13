import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Search } from 'lucide-react'
import { inspectorRows } from '../lib/overview'

// The sentinel is also a keyboard fallback. Loading additional rows never moves focus.
export function MoreRows({ onMore }: { onMore: () => void }) {
  const end = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const target = end.current
    if (!target || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting) || target.closest('[inert]')) return
      observer.disconnect()
      onMore()
    }, { rootMargin: '0px 0px 120px' })
    observer.observe(target)
    return () => observer.disconnect()
  }, [onMore])
  return <button type="button" className="btn btn-ghost btn-sm scroll-more" ref={end} onClick={onMore}>Показать ещё</button>
}

export function ScrollList<T>({ items, render, search, size = 12, older }: {
  items: T[]
  older?: (item: T) => boolean
  render: (item: T) => ReactNode
  search?: { label: string; text: (item: T) => string }
  size?: number
}) {
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(Math.max(size, 24))
  const [includeEarlier, setIncludeEarlier] = useState(false)
  const recent = older && !query.trim() ? items.filter(item => !older(item)) : items
  const hidden = items.length - recent.length
  const { rows, total } = inspectorRows(includeEarlier ? items : recent, limit, query, search?.text)
  return <>
    {search && <label className="ov-search">
      <Search aria-hidden />
      <input type="search" aria-label={search.label} placeholder={search.label} value={query} onChange={(e) => {
        setQuery(e.target.value)
        setLimit(Math.max(size, 24))
      }} />
    </label>}
    {total ? <div className="ov-list" key={query} data-scroll={total > size || undefined} tabIndex={total > size ? 0 : undefined}
      style={{ maxHeight: total > size ? 'var(--list-height, min(' + Math.min(size * 36, 380) + 'px, 42vh))' : undefined }}>
      {rows.map(render)}
      {rows.length < total && <MoreRows onMore={() => setLimit(n => n + 32)} />}
    </div> : !hidden && <p className="muted" role="status">{items.length ? 'Совпадений нет.' : 'Записей пока нет.'}</p>}
    {hidden > 0 && <button type="button" className="btn btn-ghost btn-sm scroll-more" aria-expanded={includeEarlier}
      onClick={() => setIncludeEarlier(!includeEarlier)}>{includeEarlier ? 'Свернуть историю' : `Показать более ранние · ${hidden}`}</button>}
  </>
}
