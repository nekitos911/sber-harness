import type { DiffLine } from '../../../server/unified-diff.js'

export { parseDiff, type DiffFile, type DiffLine, type LineKind } from '../../../server/unified-diff.js'

/** Side-by-side rows reference original indexes so selections still use unified order. */
export function splitDiffRows(lines: DiffLine[]): { old: number | null; next: number | null }[] {
  const rows: { old: number | null; next: number | null }[] = []
  for (let i = 0; i < lines.length;) {
    if (lines[i].kind !== 'add' && lines[i].kind !== 'del') {
      rows.push({ old: i, next: i })
      i++
      continue
    }
    const old: number[] = []
    const next: number[] = []
    while (i < lines.length && (lines[i].kind === 'add' || lines[i].kind === 'del')) {
      (lines[i].kind === 'del' ? old : next).push(i++)
    }
    for (let j = 0; j < Math.max(old.length, next.length); j++) {
      rows.push({ old: old[j] ?? null, next: next[j] ?? null })
    }
  }
  return rows
}

/**
 * Word-level emphasis: a block of N removed lines followed by N added lines is read as N edited lines,
 * and the changed middle of each pair (between the common prefix and suffix) is highlighted.
 */
export function emphasis(lines: DiffLine[], visible = lines.length): Map<number, [number, number]> {
  const out = new Map<number, [number, number]>()
  for (let i = 0; i < visible && i < lines.length;) {
    if (lines[i].kind !== 'del') { i++; continue }
    let j = i
    while (j < lines.length && lines[j].kind === 'del') j++
    let k = j
    while (k < lines.length && lines[k].kind === 'add') k++
    const n = j - i
    if (n > 0 && n === k - j && n <= 40) {
      for (let p = 0; p < n && i + p < visible; p++) {
        const a = lines[i + p].text
        const b = lines[j + p].text
        let pre = 0
        while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
        let suf = 0
        while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
        // A pair that changed almost entirely is a rewrite, not an edit: no emphasis.
        if (pre + suf < Math.min(a.length, b.length) * 0.3) continue
        if (a.length - suf > pre) out.set(i + p, [pre, a.length - suf])
        if (j + p < visible && b.length - suf > pre) out.set(j + p, [pre, b.length - suf])
      }
    }
    i = k > j ? k : j
  }
  return out
}
