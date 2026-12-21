import { useState, type ComponentProps } from 'react'
import { ComboList, type ComboItem } from '../ui'
import { branchWindow, type BranchItem } from './branchWindow'

const PAGE_SIZE = 50
type Props = Omit<ComponentProps<typeof ComboList>, 'items' | 'extra'> & {
  items: BranchItem[]
  extra: (query: string) => ComboItem[]
}

export function BranchList({ items, extra, ...props }: Props) {
  const [expanded, setExpanded] = useState({ query: '', limit: PAGE_SIZE })
  return <ComboList {...props} items={[]} extra={query => {
    const limit = expanded.query === query ? expanded.limit : PAGE_SIZE
    const shown = branchWindow(items, query, limit, () => setExpanded({ query, limit: limit + PAGE_SIZE }))
    return [...shown, ...extra(query)]
  }} />
}
