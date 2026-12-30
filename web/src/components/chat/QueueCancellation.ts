import type { Session } from '../../types'

// DELETE может потерять ответ, а WS ещё не успеть восстановиться. Подтверждённый
// отзыв убирает только исходную строку, сохраняя всё пришедшее за время запроса.
export function withoutCancelledItem(sessions: Session[], sessionId: string, id: string, clientMessageId?: string) {
  const current = sessions.find(s => s.id === sessionId)
  const index = current?.queue?.findIndex(q => q.id === id && q.clientMessageId === clientMessageId) ?? -1
  if (!current?.queue || index < 0) return sessions
  const queue = current.queue.filter((_, i) => i !== index)
  return sessions.map(s => s === current ? { ...s, queue, queued: queue.length } : s)
}
