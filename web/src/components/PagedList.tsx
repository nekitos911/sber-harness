import { useState, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, Search } from 'lucide-react'
import { inspectorPage } from '../lib/overview'

export function PagedList<T>({ items, render, search, size = 12 }: {
  items: T[]
  render: (item: T) => ReactNode
  search?: { label: string; text: (item: T) => string }
  size?: number
}) {
  const [query, setQuery] = useState('')
  const [position, setPosition] = useState(0)
  const { rows, page, pages, total } = inspectorPage(items, position, size, query, search?.text)
  return <>
    {search && <label className="ov-search">
      <Search aria-hidden />
      <input type="search" aria-label={search.label} placeholder={search.label} value={query} onChange={(e) => {
        setQuery(e.target.value)
        setPosition(0)
      }} />
    </label>}
    {total ? <div className="ov-list">{rows.map(render)}</div>
      : <p className="muted" role="status">{items.length ? 'Совпадений нет.' : 'Записей пока нет.'}</p>}
    {pages > 1 && <div className="ov-page">
      <span className="num" aria-live="polite">{page * size + 1}–{Math.min((page + 1) * size, total)} из {total}</span>
      <button type="button" className="icon-btn icon-btn-sm" aria-label="Предыдущая страница" aria-disabled={page === 0} onClick={() => setPosition(Math.max(0, page - 1))}><ChevronLeft /></button>
      <button type="button" className="icon-btn icon-btn-sm" aria-label="Следующая страница" aria-disabled={page === pages - 1} onClick={() => setPosition(Math.min(pages - 1, page + 1))}><ChevronRight /></button>
    </div>}
  </>
}
