import type { DiffLine } from './diff.ts'

export interface CompareSide {
  text: string
  // Monaco rows are 1-based. Each element maps a displayed line back to
  // the Git patch, including the original numbers on partial PRs.
  indices: number[]
}

export function comparisonText(lines: DiffLine[], fragments = false) {
  function side(key: 'old' | 'new'): CompareSide {
    const text: string[] = []
    const indices: number[] = []
    let terminated = true
    for (let i = 0; i < lines.length; i++) {
      const row = lines[i]
      if (row.kind === 'note') {
        if (lines[i - 1]?.[key] != null) terminated = false
        continue
      }
      if (row[key] == null && !(fragments && row.kind === 'hunk')) continue
      // An identical boundary on both sides prevents adjacent partial
      // hunks from appearing to be consecutive source lines.
      text.push(row.text)
      indices.push(i)
      terminated = true
    }
    return { text: text.join('\n') + (text.length && terminated ? '\n' : ''), indices }
  }
  return { before: side('old'), after: side('new') }
}
