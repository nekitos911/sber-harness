import { useState, type ReactNode } from 'react'
import { MoreRows } from '../ScrollList'
import './PanelRows.css'

const batch = 48

/** Search operates on all items. Reveal must mount its target and every ancestor in the same render. */
export function PanelRows<T>({ items, children, list = false, revealIndex = -1 }: {
  items: T[]
  children: (item: T) => ReactNode
  list?: boolean
  revealIndex?: number
}) {
  // Start around a distant search hit. Scrolling up exposes the preceding siblings too.
  const [before, setBefore] = useState(batch)
  const [after, setAfter] = useState(batch)
  const start = Math.max(0, revealIndex - before)
  const end = Math.max(0, revealIndex) + after
  const more = end < items.length && <MoreRows onMore={() => setAfter(n => n + batch)} />
  return <>
    {start > 0 && <MoreRows onMore={() => setBefore(n => n + batch)} />}
    {items.slice(start, end).map(children)}
    {more && (list ? <li>{more}</li> : more)}
  </>
}
