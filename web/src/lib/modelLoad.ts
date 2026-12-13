import type { ModelEntry } from '../types.ts'

const labels = { low: 'низкая', elevated: 'повышенная', high: 'высокая', unknown: 'нет данных' }

function reading(entry: ModelEntry | null | undefined, now: number) {
  const load = entry?.load
  const at = load?.at ?? 0
  const expiresAt = load?.expiresAt ?? 0
  const valid = !!load?.source && at > 0 && at <= now && Number.isFinite(expiresAt) && expiresAt > at
  const stale = valid && expiresAt <= now
  const level = valid && !stale && Object.hasOwn(labels, load.level) ? load.level : 'unknown'
  return { level, stale }
}

export function modelLoadNotice(models: ModelEntry[], now: number) {
  const readings = models.map(m => reading(m, now))
  if (readings.some(r => r.level !== 'unknown')) return 'Загрузка моделей по данным CLI'
  return readings.some(r => r.stale) ? 'Свежих данных о загрузке моделей нет.' : 'CLI не передал данные о загрузке моделей.'
}

export function modelLoad(entry: ModelEntry | null | undefined, now: number) {
  const load = entry?.load
  const { level, stale } = reading(entry, now)
  const text = [stale ? 'Загрузка модели: данные устарели' : 'Загрузка модели: ' + labels[level],
    load?.source ? 'Источник: ' + (load.source === 'catalogue' ? 'каталог CLI' : load.source) : null,
    load?.at ? new Date(load.at).toLocaleString('ru-RU') : null].filter(Boolean).join(' · ')
  return { level, stale, text }
}
