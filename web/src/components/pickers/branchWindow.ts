import type { ComboItem } from '../ui'

export type BranchItem = Omit<ComboItem, 'node'> & { render: () => ComboItem['node'] }

export function branchWindow(items: BranchItem[], query: string, limit: number, more: () => void): ComboItem[] {
  const search = query.toLowerCase()
  const matches = search ? items.filter(i => i.text.toLowerCase().includes(search)) : items
  const shown = matches.slice(0, limit)
  // Keep an exact name reachable even after hundreds of substring matches.
  const exact = query && matches.find(i => i.text === query || i.key === 'r:origin/' + query)
  if (exact && !shown.includes(exact)) shown[shown.length - 1] = exact
  const rows: ComboItem[] = shown.map(({ render, ...item }) => ({ ...item, node: render() }))
  if (matches.length > limit) {
    const text = `Показать ещё · осталось ${matches.length - limit}`
    rows.push({ key: 'more:branches', text, node: text, onSelect: more })
  }
  return rows
}
