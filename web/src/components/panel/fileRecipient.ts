import { commentTargets } from '../../lib/agentComment.ts'
import type { Session } from '../../types'

export function fileRecipients(sessions: Session[], cwd: string, file: string) {
  // Live activity must not reorder the options while the user is choosing.
  return commentTargets(sessions, file, null, cwd)
    .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id))
}

export const NEW_CHAT = 'new'

export function fileRecipient(target: string, chats: Session[]) {
  if (!target) return null
  if (target === NEW_CHAT) return NEW_CHAT
  return chats.find(chat => chat.id === target) ?? null
}
