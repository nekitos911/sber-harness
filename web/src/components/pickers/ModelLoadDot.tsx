import { useNow } from '../../lib/useNow'
import { modelLoad } from '../../lib/modelLoad'
import type { ModelEntry } from '../../types'

export function ModelLoadDot({ entry, showLabel = false }: { entry?: ModelEntry | null; showLabel?: boolean }) {
  const now = useNow()
  const { level, text } = modelLoad(entry, Math.max(now, Date.now()))
  return <span className="model-load-hit" role="img" aria-label={text} data-tip={text} title={text}>
    <i data-load={level} />{showLabel && level !== 'unknown' && <small>{{low:'Низкая', elevated:'Повышенная', high:'Высокая'}[level]}</small>}
  </span>
}
