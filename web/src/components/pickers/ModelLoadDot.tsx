import { useNow } from '../../lib/useNow'
import { modelLoad } from '../../lib/modelLoad'
import type { ModelEntry } from '../../types'

export function ModelLoadDot({ entry, showLabel = false }: { entry?: ModelEntry | null; showLabel?: boolean }) {
  const now = useNow()
  const { level, stale, text } = modelLoad(entry, Math.max(now, Date.now()))
  if (showLabel && !stale && level === 'unknown') return null
  return <span className="model-load-hit" role="img" aria-label={text} data-tip={text}>
    <i data-load={level} />{showLabel && <small>{{low:'Низкая', elevated:'Повышенная', high:'Высокая', unknown:'Устарело'}[level]}</small>}
  </span>
}
