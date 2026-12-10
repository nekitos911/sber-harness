/** Exact and contiguous matches outrank subsequences. Keep label offsets for highlighting. */
export function paletteMatch(label: string, context: string, words: string[]) {
  const primary = label.toLowerCase()
  const secondary = context.toLowerCase()
  const offsets = new Set<number>()
  let score = 0
  for (const word of words) {
    const at = primary.indexOf(word)
    if (at >= 0) {
      score += primary === word ? 100 : at === 0 ? 80 : /[\s/_.:-]/.test(primary[at - 1]) ? 65 : 50
      for (let i = at; i < at + word.length; i++) offsets.add(i)
      continue
    }
    if (secondary.includes(word)) {
      score += 30
      continue
    }
    const fuzzy: number[] = []
    let from = 0
    for (const char of word) {
      const next = primary.indexOf(char, from)
      if (next < 0) return null
      fuzzy.push(next)
      from = next + 1
    }
    if (fuzzy.length < 2) return null
    const gaps = from - fuzzy[0] - fuzzy.length
    score += 10 + 15 / (1 + gaps)
    for (const index of fuzzy) offsets.add(index)
  }
  return { score, offsets }
}
