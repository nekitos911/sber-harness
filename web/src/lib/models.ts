// The model picker's list (pure: also run by node --test, so no runtime imports).
import type { AgentSettings, Grade, ModelEntry } from '../types'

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

export interface ChatModelTurn {
  running: boolean
  confirmed: boolean
  requested?: string | null
  saving?: boolean
}

export function pickerSelection(catalog: readonly ModelEntry[], reported: string | null | undefined,
  requested: string | null, fallback?: string | null, turn?: ChatModelTurn) {
  const actual = reported?.trim() || null
  const planned = requested || fallback || null
  const key = (name?: string | null) => (catalogModel(name, catalog)?.id ?? name)?.toLowerCase()
  const current = !!(turn?.running && turn.confirmed && actual)
  const differs = !!(actual && planned && key(actual) !== key(planned))
  const next = !!(current && differs && (turn?.saving || (turn?.requested && key(turn.requested) !== key(planned))))
  // Only an active, confirmed turn can supersede the user's selection. A
  // genuine fallback still reports the model handling the current request.
  const preferChoice = !!(turn && planned && (!current || next))
  const id = preferChoice ? planned : actual || planned
  const hint = !differs ? '' : next ? `Сейчас работает ${actual}. Следующий ход — ${planned}.`
    : preferChoice ? `Предыдущий ход — ${actual}. Выбрана ${planned}.`
      : `Запрошена ${planned}. Работает ${actual}.`
  return { id, entry: catalogModel(id, catalog), hint, next }
}

type TeamSettings = Pick<AgentSettings, 'launcher' | 'allowedGrades' | 'modelGrades' | 'modelGradeFallbacks'>

// A single confirmed option can be offered for an explicit first assignment.
// Never silently change a selection, a disabled assignment or its reserves.
export function singleTeamCandidate(a: TeamSettings, catalog: readonly ModelEntry[]) {
  if (a.launcher !== 'gigacode' || a.allowedGrades.length && !a.allowedGrades.includes('default') ||
      Object.values(a.modelGrades).some(Boolean) || Object.values(a.modelGradeFallbacks ?? {}).some(list => list?.length)) return null
  const available = catalog.filter(m => m.available === true)
  return available.length === 1 ? available[0] : null
}

/** A chat default is not a worker assignment. Unknown availability is not a failure. */
export function teamModelHint(a: TeamSettings, catalog: readonly ModelEntry[]) {
  if (a.launcher !== 'gigacode') return null
  const grades = Object.keys({ ...a.modelGrades, ...a.modelGradeFallbacks }) as Grade[]
  const assigned = grades.filter(g => a.modelGrades[g]?.trim() || a.modelGradeFallbacks?.[g]?.length)
  if (!assigned.length) return 'Выберите модель исполнителя и отметьте её уровень в «Разрешённых уровнях».'
  const allowed = assigned.filter(g => a.allowedGrades.includes(g))
  if (!allowed.length) return 'Разрешите хотя бы один уровень с назначенной моделью.'
  const candidates = allowed.flatMap(g => [a.modelGrades[g], ...(a.modelGradeFallbacks?.[g] ?? [])])
  if (candidates.some(id => id?.trim() && catalogModel(id, catalog)?.available !== false)) return null
  return 'Все разрешённые модели недоступны. Выберите другую модель или добавьте резервную.'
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

/** The server marks members true only for a fresh non-empty listing. Keep the
 * full catalogue for labels, existing selections and the settings inventory. */
export function modelChoices(catalog: readonly ModelEntry[], seen: readonly string[] = []) {
  const confirmed = catalog.some(m => m.available === true)
  const models = catalog.filter(m => confirmed ? m.available === true : m.available !== false)
  // An old server can still mark individual IDs unavailable. Check their bare
  // and context-suffixed aliases even when the rest of the list is unverified.
  const blocked = confirmed ? [] : catalog.filter(m => m.available === false).map(m => ({ id: m.id }))
  const unavailable = (id?: string | null) => !!id && !catalogModel(id, models) && (confirmed || !!catalogModel(id, blocked))
  const history: ModelEntry[] = []
  if (!confirmed) {
    for (const id of seen) {
      if (id && !catalogModel(id, catalog) && !catalogModel(id, blocked) && !catalogModel(id, history)) history.push({ id })
    }
  }
  // An unverified catalogue may only know the bare ID. Allow a person to
  // enter an explicit context suffix while suppressing duplicate exact IDs.
  const canEnter = (id: string) => !confirmed && !!id && !catalogModel(id, blocked) &&
    ![...models, ...history].some(m => m.id.toLowerCase() === id.toLowerCase())
  return { models, history, unavailable, canEnter }
}

/** K and M use the CLI's decimal units. Rounding the menu caption must not
 * change the actual observation or turn an estimate into an exact count. */
export function modelWindowLabel(model: ModelEntry) {
  const info = model.contextWindow
  const size = info?.nominal ?? info?.limit
  if (!info || !size || size < 1 || !Number.isSafeInteger(size)) {
    return model.context
      ? { label: model.context, details: `Окно контекста ${model.context} · источник неизвестен` }
      : { label: 'Нет данных', details: 'Размер окна контекста неизвестен' }
  }
  const source = {
    catalogue: 'из каталога CLI', acp: 'номинал CLI по ACP', 'catalogue-label': 'из названия модели',
    'context-command': info.detail ? 'замер /context detail' : 'замер /context',
    configured: 'из настроек модели', 'global-fallback': 'из общих настроек',
  }[info.source]
  const unit = size >= 1_000_000 ? 1_000_000 : size >= 1_000 ? 1_000 : 1
  const scaled = Number((size / unit).toPrecision(3))
  const approximate = info.precision === 'approximate'
  const compact = (approximate || scaled * unit !== size ? '≈' : '') + scaled.toLocaleString('ru-RU') +
    (unit === 1_000_000 ? 'M' : unit === 1_000 ? 'K' : '')
  const full = (approximate ? '≈' : '') + size.toLocaleString('ru-RU')
  const details = [`Окно контекста ${full} токенов`, source,
    info.displays?.nominal, info.stale && 'данные устарели']
    .filter(Boolean).join(' · ')
  return { label: info.source === 'acp' ? full : compact, details }
}
