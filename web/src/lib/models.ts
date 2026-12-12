// The model picker's list (pure: also run by node --test, so no runtime imports).
import type { ModelEntry } from '../types'

const norm = (list: (ModelEntry | string)[] | null | undefined): ModelEntry[] =>
  (Array.isArray(list) ? list : []).map((m) => (typeof m === 'string' ? { id: m } : m)).filter((m) => m && typeof m.id === 'string' && m.id)

const windowSuffix = /-\d+[km]$/i
export function compactModelName(id: string, catalog: readonly ModelEntry[]) {
  const display = (wire: string) => wire.replace(windowSuffix, '').replace(/[-_]\d{4,8}$/, '').replace(/[-_]+/g, ' ').trim() || wire
  const name = display(id)
  return catalog.some(m => m.id !== id && (m.label || display(m.id)).toLowerCase() === name.toLowerCase()) ? id : name
}
export function catalogModel(id: string | null | undefined, catalog: readonly ModelEntry[]): ModelEntry | undefined {
  if (!id) return
  const key = id.toLowerCase()
  const exact = catalog.find(m => m.id.toLowerCase() === key)
  if (exact && exact.available !== false) return exact
  const base = key.replace(windowSuffix, '')
  const variants = catalog.filter(m => m.available !== false && m.id.toLowerCase().replace(windowSuffix, '') === base)
  if (variants.length === 1 && (!windowSuffix.test(id) || !windowSuffix.test(variants[0].id))) return variants[0]
  return exact
}

export function pickerSelection(catalog: readonly ModelEntry[], reported: string | null | undefined, requested: string | null, fallback?: string | null) {
  const id = reported?.trim() || requested || fallback || null
  return { id, entry: catalogModel(id, catalog) }
}

/**
 * Every model of the agent's catalogue (/api/state agents[].models, availability included), with the labels the user
 * set in settings; entries only the settings know are kept too. Nothing is filtered: unavailable ones (available ===
 * false) go to the end, unchecked ones (null/undefined) stay in place.
 */
export function pickerModels(catalogue: (ModelEntry | string)[] | null | undefined, configured?: (ModelEntry | string)[] | null): ModelEntry[] {
  const fromState = norm(catalogue)
  const fromSettings = norm(configured)
  const labels = new Map<string, string>()
  const extras: ModelEntry[] = []
  for (const m of fromSettings) {
    const listed = catalogModel(m.id, fromState)
    if (listed) {
      if (m.label && (!labels.has(listed.id) || m.id === listed.id)) labels.set(listed.id, m.label)
    } else if (!extras.some(x => x.id.toLowerCase() === m.id.toLowerCase())) {
      // Settings snapshots can include old observations. Only the live catalogue owns those.
      const { load: _load, available: _available, contextWindow: _window, ...manual } = m
      extras.push(manual)
    }
  }
  const out = [...fromState.map(m => labels.has(m.id) ? { ...m, label: labels.get(m.id) } : m), ...extras]
  return out
    .map((m, i) => ({ m, i }))
    .sort((a, b) => Number(a.m.available === false) - Number(b.m.available === false) || a.i - b.i)
    .map((x) => x.m)
}
