import { useEffect, useState } from 'react'
import { useNow } from '../../lib/useNow'
import { modelLoad } from '../../lib/modelLoad'
import type { ModelEntry } from '../../types'

/** One timer per picker, even for long lists. The normal clock ticks only
 * every 30 s, so also wake at the next visible load observation's expiry. */
export function useModelLoadTime(current?: ModelEntry | null, rows: readonly ModelEntry[] = []) {
  const [tick, setTick] = useState(0)
  const now = Math.max(useNow(), tick, Date.now())
  let expiresAt = Infinity
  for (const model of [current, ...rows]) {
    const end = model?.load?.expiresAt
    if (end && end > now) expiresAt = Math.min(expiresAt, end)
  }
  useEffect(() => {
    if (!Number.isFinite(expiresAt)) return
    const timer = window.setTimeout(() => setTick(Date.now()), Math.min(2_147_483_647, Math.max(0, expiresAt - Date.now())))
    return () => window.clearTimeout(timer)
  }, [expiresAt, tick])
  return now
}

export function ModelLoadDot({ entry, now }: { entry?: ModelEntry | null; now?: number }) {
  const localTime = useModelLoadTime(now === undefined ? entry : null)
  const { level, stale, text } = modelLoad(entry, now ?? localTime)
  return <span className="model-load-hit" role="img" aria-label={text} data-tip={text}>
    <i data-load={level} data-stale={stale || undefined} />
  </span>
}
