import type { Message, Session } from '../../types.ts'
import { compactionModelNote, quietCompactionTurns } from './contextCompaction.ts'

/** Only the complete last turn can stand in for missing usage. This is display data, never a new context gauge. */
export function lastCompression(session: Session, messages: Message[], partial: boolean, command = '/compress') {
  const { compression, turnCount } = session
  if ((session.status !== 'idle' && session.status !== 'done') || session.turnClosing || session.virtual ||
      (compression && compression.state !== 'completed')) return null
  const turn = messages.at(-1)?.turn
  if (!turn || (turnCount && turnCount !== turn) || (compression && compression.turn !== turn) ||
      (partial && messages[0]?.turn === turn)) return null
  const current = messages.filter(m => m.turn === turn)
  const entry = quietCompactionTurns(current, command).get(turn)
  if (!entry || entry.request.sessionId !== session.id || typeof entry.result !== 'object' ||
      (entry.request.deliveryState && entry.request.deliveryState !== 'completed')) return null
  // The transcript can arrive before the first session summary. Require a completed receipt in that case.
  if (!turnCount && !compression && entry.request.deliveryState !== 'completed') return null
  const note = current.find(compactionModelNote)
  const model = note?.text.slice('Модель: '.length).split(' · ')[0] ?? null
  return { ...entry.result, turn, requestId: entry.request.id, model }
}
