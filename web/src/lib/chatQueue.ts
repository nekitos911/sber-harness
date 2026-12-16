import type { Message, Session } from '../types'

type Item = NonNullable<Session['queue']>[number]

/** One surface per pending delivery. Keep queue controls available on an actual pause. */
export function queueLocation(session: Session, item: Item, paused = false): 'chat' | 'question' | 'queue' {
  const active = session.status === 'running' && !session.stopping && !session.turnClosing
  const blocked = paused || session.stopping || session.startBlocked || session.sandboxBlocked || session.acpRecovery ||
    session.interrupted || session.startRetryAt || session.archived || session.continuedTo ||
    session.ownership?.state === 'handoff' || session.origin === 'cli' && session.externalSessionId ||
    (session.status !== 'idle' && session.status !== 'running')
  if (item.answerTo) return blocked ? 'queue' : 'question'
  if (item.from !== 'user' || item.recorded || item.agentMessage || item.questionWake || item.recoveryReadOnly) return 'queue'
  if (active && item.clientMessageId && item.inBandTurn != null && item.inBandTurn === session.turnCount) return 'chat'
  // The server briefly publishes the pending item before the transcript
  // entry. An ordinary Enter in an idle chat stays in the same surface.
  const immediate = session.status === 'idle' && item.deliveryMode === 'steer' && item.clientMessageId && !item.cut
  if (!blocked && !session.waitingFor && (!session.turnCount || immediate) && session.queue?.[0]?.id === item.id) return 'chat'
  return 'queue'
}

export function alreadyRecorded(item: Item, messages: readonly Message[]) {
  return messages.some(m => m.queueId === item.id || !!item.clientMessageId && m.clientMessageId === item.clientMessageId)
}

export function answerDeliveryLabel(state: Message['deliveryState']) {
  switch (state) {
    case 'queued': return 'Ждёт передачи'
    case 'dispatching': return 'Передаётся'
    case 'unknown_delivery': return 'Доставка не подтверждена'
    case 'cancelled': return 'Передача отменена'
  }
}
