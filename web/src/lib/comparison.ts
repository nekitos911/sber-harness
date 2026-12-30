import { splitDiffRows, type DiffLine } from './diff.ts'

export interface CompareRow { old: number | null; next: number | null }
export interface ChangeBlock { from: number; to: number; added: number; removed: number }

// Keep original indices: switching sides, folding and commenting must all
// point into the same patch, even when a replacement has unequal sides.
export function compareRows(lines: DiffLine[], split: boolean, folded: boolean, fragments = false) {
  const rows: CompareRow[] = []
  const changes: ChangeBlock[] = []
  let current: ChangeBlock | undefined
  const source = split ? splitDiffRows(lines) : lines.map((_, i) => ({ old: i, next: i }))
  for (const pair of source) {
    const line = lines[pair.old ?? pair.next!]
    if (line.kind === 'hunk') {
      if (fragments) rows.push(pair)
      current = undefined
      continue
    }
    if (line.kind === 'ctx') {
      current = undefined
      if (folded) continue
    } else if (line.kind === 'add' || line.kind === 'del') {
      if (!current) {
        current = { from: rows.length, to: rows.length, added: 0, removed: 0 }
        changes.push(current)
      }
      current.to = rows.length
      if (pair.old != null && lines[pair.old].kind === 'del') current.removed++
      if (pair.next != null && lines[pair.next].kind === 'add') current.added++
    }
    rows.push(pair)
  }
  return { rows, changes }
}

export function changeAt(changes: ChangeBlock[], row: number) {
  let lo = 0, hi = changes.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (changes[mid].to < row) lo = mid + 1
    else hi = mid
  }
  return lo && (lo === changes.length || row - changes[lo - 1].to <= changes[lo].from - row) ? lo - 1 : lo
}
