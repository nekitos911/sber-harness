import type { Message, Session } from '../types'
import type { Outgoing } from './outbox'

type Item = NonNullable<Session['queue']>[number]

/** Project the in-flight submission before its server queue row arrives. */
export function pendingQueueSend(session: Session, o: Outgoing): boolean {
  if (o.error || o.legacyAccepted || o.cut || o.restored && !o.receipt ||
      session.archived || session.continuedTo || session.userInputRestriction || session.virtual ||
      (o.targetId && o.targetId !== session.id) || o.receipt?.coordinatorAccepted ||
      (o.routingStatus && !['pending', 'routed'].includes(o.routingStatus)) ||
      (o.receipt && o.receipt.state !== 'queued')) return false
  if (o.wait === 'turn') return true
  return !!((session.status === 'running' || session.turnClosing) &&
    (o.deliveryMode === 'queue' || session.nextModelPending))
}

export type QueueRowItem = Item & {
  steer?: { checkpoint?: unknown }
  intent?: string
  options?: unknown
  modelRetryBatch?: unknown
  modelErrorId?: string
  verificationRetry?: string
  taskQuestion?: string
  taskAction?: string
  report?: boolean
  executionText?: string
}

/** A refused prompt is already recorded, but is still editable in the queue. */
export function withoutHeldCopies(messages: Message[], queue: readonly QueueRowItem[] | undefined) {
  const held = queue?.filter(q => q.recorded && q.modelErrorId)
  if (!held?.length) return messages
  const ids = new Set(held.map(q => q.id))
  return messages.filter(m => !(m.kind === 'user' && m.queueId && ids.has(m.queueId) && m.deliveryState === 'queued'))
}

export function canSendQueueRow(s: Session, q: QueueRowItem) {
  if (s.stopping || s.turnClosing || s.archived || s.continuedTo || s.waitingFor || s.userInputRestriction ||
      s.modelBlocked || s.startBlocked || s.sandboxBlocked || s.acpRecovery || s.interrupted?.reason === 'unknown_result' ||
      s.nextModelPending || s.ownership?.state === 'handoff' || s.origin === 'cli' && s.externalSessionId ||
      s.queue?.some((other: QueueRowItem) => other.recoveryReadOnly || other.steer?.checkpoint ||
        other.taskQuestion && !other.taskAction)) return false
  if (s.status === 'running' && (q.displayText || q.executionText || q.inBandTurn === s.turnCount && q.inBandTurn != null)) return false
  return q.from === 'user' && !q.answerTo && !q.questionWake && !q.options && !q.intent && !q.report &&
    !q.recorded && !q.agentMessage && !q.modelRetryBatch && !q.verificationRetry && !q.taskQuestion &&
    !q.text.trimStart().startsWith('/') && (!q.cut || s.status !== 'running' && q.priorityTurn != null)
}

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
