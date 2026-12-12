import { useEffect } from 'react'
import { api, errorText, qs } from '../api'
import { getState, hasFeature, setState, useFeature, useStore, wtKey } from '../store'
import type { HistoryItem } from '../types'

const inflight = new Map<string, Promise<void>>()

/** CLI sessions recorded for a folder (GET /history?cwd=), newest first; cached per folder in the store. */
export function loadHistory(cwd: string, force = false) {
  if (!hasFeature('cli-history')) return
  const k = wtKey(cwd)
  if (inflight.has(k)) return inflight.get(k)
  if (!force && k in getState().history) return
  const request = api<HistoryItem[]>('GET', `/history${qs({ cwd })}`, undefined, { timeoutMs: 30000 })
    .then(list => {
      if (!Array.isArray(list)) throw new Error('Не удалось прочитать список чатов')
      const recent = [...list].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      setState(s => ({ history: { ...s.history, [k]: recent }, historyErrors: { ...s.historyErrors, [k]: '' } }))
    })
    .catch(error => setState(s => ({ historyErrors: { ...s.historyErrors, [k]: errorText(error) } })))
    .finally(() => inflight.delete(k))
  inflight.set(k, request)
  return request
}

export function useHistory(cwd: string | null, on = true) {
  const enabled = useFeature('cli-history')
  useEffect(() => { if (cwd && on && enabled) loadHistory(cwd) }, [cwd, on, enabled])
  return useStore((s) => (cwd ? s.history[wtKey(cwd)] : undefined))
}
