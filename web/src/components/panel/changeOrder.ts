import type { GitFile } from '../../types'

const pathOrder = new Intl.Collator('ru', { numeric: true })
// Only the permutation depends on paths. Always read flags and counts from the new snapshot.
let previous: { paths: string[]; order: number[] } | undefined

export function groupStats(files: GitFile[]) {
  const stats = { added: 0, removed: 0, partial: false }
  for (const f of files) {
    stats.added += f.added ?? 0
    stats.removed += f.removed ?? 0
    if (f.x === '?' && f.added == null) stats.partial = true
  }
  return stats
}

export function orderedChanges(files: GitFile[]) {
  const cached = previous
  if (cached && files.length === cached.paths.length && files.every((f, i) => f.path === cached.paths[i])) {
    return cached.order.map(i => files[i])
  }
  const paths = files.map(f => f.path)
  const order = paths.map((_, i) => i).sort((a, b) => pathOrder.compare(paths[a], paths[b]))
  previous = { paths, order }
  return order.map(i => files[i])
}
