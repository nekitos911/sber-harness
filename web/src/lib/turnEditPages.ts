type Page<T> = { items: T[]; next: number | null; snapshot?: string }

export async function readTurnEditPages<T>(read: (offset: number, snapshot?: string) => Promise<Page<T>>, signal: AbortSignal) {
  const rows: T[] = []
  let retried = false
  let offset = 0
  let snapshot: string | undefined
  for (;;) {
    signal.throwIfAborted()
    let page: Page<T>
    try {
      page = await read(offset, snapshot)
    } catch (error) {
      signal.throwIfAborted()
      const code = error && typeof error === 'object' && 'status' in error ? error.status : null
      if (code === 409 && snapshot && !retried) {
        retried = true
        rows.length = 0
        offset = 0
        snapshot = undefined
        continue
      }
      if (retried || typeof code !== 'number' || ![0, 408, 502, 503, 504].includes(code)) throw error
      retried = true
      await new Promise(resolve => setTimeout(resolve, 600))
      continue
    }
    signal.throwIfAborted()
    if (!Array.isArray(page?.items) || (offset > 0 && page.snapshot !== snapshot) ||
      (page.next !== null && (!Number.isSafeInteger(page.next) || page.next !== offset + page.items.length ||
        !page.items.length))) throw new Error('Некорректная страница изменений')
    for (const row of page.items) rows.push(row)
    if (page.next === null) return rows
    snapshot = page.snapshot
    offset = page.next
  }
}
