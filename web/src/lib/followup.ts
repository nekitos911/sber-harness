import type { Session } from '../types'

type Candidate = NonNullable<Session['promptSuggestion']>

export const followupKey = (sessionId: string, proposal: Candidate) =>
  JSON.stringify([sessionId, proposal.turn, proposal.promptId])

export function visibleFollowup(session: Session, options: {
  active: boolean; connected: boolean; model: string | null; text: string; attached: boolean; composing: boolean; dismissed: string | null
}) {
  const proposal = session.promptSuggestion
  if (!proposal || proposal.turn !== session.turnCount || proposal.model !== options.model || !options.active || !options.connected || options.text !== ''
    || options.attached || options.composing || options.dismissed === followupKey(session.id, proposal)
    || (session.status !== 'idle' && session.status !== 'done') || !session.warm || session.turnClosing
    || session.queued || session.waitingFor || session.openQuestionCount || session.acpRecovery || session.interrupted
    || session.approvalMode === 'plan') return null
  return proposal
}

export function followupAction(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey' | 'repeat'>, shown: boolean) {
  if (!shown || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.repeat) return null
  if (event.key === 'Escape') return 'dismiss'
  if (event.key === 'Tab' || event.key === 'ArrowRight') return 'accept'
  return null
}
