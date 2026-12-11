import type { ModelEntry } from '../types.ts'

const labels = { low: 'низкая', elevated: 'повышенная', high: 'высокая', unknown: 'нет данных' }

export function modelLoad(entry: ModelEntry | null | undefined, now: number) {
  const load = entry?.load
  const fresh = !!load?.source && load.at != null && load.at > 0 && load.at <= now && load.expiresAt != null && load.expiresAt > now
  const level = fresh && Object.hasOwn(labels, load.level) ? load.level : 'unknown'
  const text = ['Загрузка модели: ' + labels[level], load?.at && !fresh ? 'данные устарели' : null,
    load?.source ? 'Источник: ' + (load.source === 'catalogue' ? 'каталог CLI' : load.source) : null,
    load?.at ? new Date(load.at).toLocaleString('ru-RU') : null].filter(Boolean).join(' · ')
  return { level, text }
}
