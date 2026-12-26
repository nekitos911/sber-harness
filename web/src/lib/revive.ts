import { api, ApiError } from '../api'
import { getState, setState, upsertSession } from '../store'
import type { Session } from '../types'
import { runAction, useActionJob } from './jobs'

export async function refreshSession(id: string) {
  const snapshot = getState().sessions.find(s => s.id === id)
  const state = await api<{ sessions: Session[] }>('GET', '/state', undefined, { timeoutMs: 5000 })
  const current = state.sessions.find(s => s.id === id)
  if (!snapshot || !current) return
  setState(s => ({ sessions: upsertSession(s.sessions, current, snapshot) }))
  return getState().sessions.find(s => s.id === id)
}

export const useReviving = (id?: string | null) => !!useActionJob('revive:' + id)

export function reviveSession(session: Session, onError: (message: string) => void) {
  return runAction('revive:' + session.id, 'Повторный запуск', async () => {
    const attempt = session.acpRecovery?.attemptId
    const retryAt = session.startRetryAt ?? session.revive?.due
    const expected = attempt ? { expectedAttemptId: attempt } : retryAt ? { expectedRetryAt: retryAt } : undefined
    const response = await api<{ queued: boolean }>('POST', `/sessions/${encodeURIComponent(session.id)}/revive`, expected, { timeoutMs: 12000 })
      .catch(e => {
        if (e instanceof ApiError && e.responseLost) return null
        throw e
      })
    if (response?.queued === true) return 'queued'
    // A stale request can also return an attemptId. Only a live session confirms an immediate start.
    const current = await refreshSession(session.id).catch(() => undefined)
    if (!current || response?.queued !== false) return 'unknown'
    if (current.acpRecovery?.state === 'running') return 'recovering'
    if (current.status === 'running' || current.executionQueued) return 'running'
    throw new Error('Сервер не подтвердил запуск. Проверьте состояние чата.')
  }, { inline: true, onError })
}
