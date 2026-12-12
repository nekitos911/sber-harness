import type { Notification, Session, Task } from '../types'

/** The agents the UI counts and lists: chats, not archived, not harness-internal, not a CLI's internal sub-agent. */
export const listedChat = (s: Session) => s.kind === 'chat' && !s.archived && !s.system && !s.virtual

/** A chat that waits for the person (question, permission, login); a sub-agent's request shows in its parent. */
export const waitsForMe = (s: Session) => !s.archived && !s.virtual && ((s.waitingFor === 'answer' && !s.waitingForCoordinator && !s.pendingPlanQuestions?.length) || (s.waitingFor === 'permission' && !s.delegatedPermissionId) || s.waitingFor === 'auth')

/** The exact chat to open when a task's assigned agent or reviewer needs the person. */
export function taskAttentionChat(task: Task, sessions: Map<string, Session>): Session | undefined {
  for (const id of [task.review?.reviewerSessionId, task.assigneeSessionId]) {
    const session = id ? sessions.get(id) : undefined
    if (session && waitsForMe(session)) return session
  }
}

export function taskAttentionLabel(session: Session) {
  return session.waitingFor === 'permission' ? 'Проверить запрос доступа'
    : session.waitingFor === 'auth' ? 'Открыть вход' : 'Ответить агенту'
}

/** A task whose agent reported it done and nobody has taken it further yet (no PR, not closed, not reworked). */
export const questionsForMe = (s: Session) => listedChat(s) && !s.parentId && !!s.openQuestionCount

export const doneForReview = (t: Task) => t.agentState === 'done' && t.status !== 'done' && !t.pr

/** An escalation the person has not handled yet (an agent stopped without a report or with an error). */
export const missingReport = (n: Notification) => n.kind === 'escalation' && !!n.taskId && !!n.sessionId && /без отч[её]та/i.test(n.text)

export function openEscalations(notifications: Notification[], sessions: Session[], tasks: Task[], closed: Record<string, number> = {}) {
  const latest = new Map<string, Notification>()
  const open: Notification[] = []
  for (const n of notifications) {
    if (n.kind !== 'escalation') continue
    if (!missingReport(n)) {
      if (!n.read) open.push(n)
      continue
    }
    const previous = latest.get(n.sessionId!)
    if (!previous || previous.at < n.at) latest.set(n.sessionId!, n)
  }
  for (const [id, n] of latest) {
    if (closed[n.id] === n.at) continue
    const t = tasks.find(t => t.id === n.taskId)
    const s = sessions.find(s => s.id === id)
    if (t?.assigneeSessionId !== id || t.status !== 'in_progress' || t.agentState !== 'waiting' ||
        !s || s.archived || s.continuedTo || s.status === 'running' || s.queued || (s.finishedAt ?? 0) > n.at) continue
    open.push(n)
  }
  return open.sort((a, b) => b.at - a.at)
}

export const questionIdentity = ({ sessionId, questionId, turn }: NonNullable<Session['openQuestionRefs']>[number]) =>
  JSON.stringify([sessionId, questionId, turn])

export const notificationQuestionKey = (n: Notification) => n.kind === 'question' && n.sessionId && n.questionId && n.expectedTurn != null
  ? questionIdentity({ sessionId: n.sessionId, questionId: n.questionId, turn: n.expectedTurn }) : null

/** Reading a notification leaves its underlying question or permission open. */
export function settledAsk(n: Notification, sessions: Session[]) {
  if (n.kind !== 'question' && n.kind !== 'permission') return false
  const session = sessions.find(s => s.id === n.sessionId && !s.archived)
  if (n.kind === 'permission') return session?.waitingFor !== 'permission'
  if (n.answered || !session) return true
  const key = notificationQuestionKey(n)
  return key && session.openQuestionRefs
    ? !session.openQuestionRefs.some(ref => questionIdentity(ref) === key)
    : !(session.waitingFor || session.openQuestionCount)
}

/** Unread in «Входящие» that still says something (the sidebar's quiet count when nothing waits for the person). */
export const unreadCount = (notifications: Notification[], sessions: Session[]) =>
  notifications.filter((n) => !n.read && !settledAsk(n, sessions)).length

export interface InboxRequest {
  session: Session
  questionKeys: Set<string> | null // null keeps the legacy transcript fallback
  other: boolean
}

/** Mirrors and their source share an address. Prefer the original when it has its own waiting entry. */
export function inboxRequests(sessions: Session[]) {
  const rows = new Map<string, InboxRequest>()
  const owners = new Map<string, InboxRequest>()
  for (const session of sessions) {
    if (!waitsForMe(session) && !questionsForMe(session)) continue
    const row: InboxRequest = {
      session, questionKeys: session.openQuestionRefs ? new Set() : null,
      other: session.waitingFor === 'auth' || session.waitingFor === 'permission' && !session.delegatedPermissionId,
    }
    rows.set(session.id, row)
    for (const ref of session.openQuestionRefs ?? []) {
      const key = questionIdentity(ref)
      if (!owners.has(key) || ref.sessionId === session.id) owners.set(key, row)
    }
  }
  for (const [key, owner] of owners) owner.questionKeys?.add(key)
  const waiting = [...rows.values()].filter(row => row.other || !row.questionKeys || row.questionKeys.size ||
    (row.session.waitingFor === 'answer' && !row.session.openQuestionCount))
  const count = waiting.reduce((sum, row) => {
    if (!row.questionKeys || row.session.waitingFor === 'answer' && !row.session.openQuestionCount) return sum + 1
    return sum + row.questionKeys.size + Number(row.other)
  }, 0)
  return { waiting, questionKeys: owners, count }
}

/** «Ждёт меня»: what needs the person now — for the inbox, the tab title and the sidebar count. */
export const pendingCount = (sessions: Session[], tasks: Task[], notifications: Notification[] = [], closed?: Record<string, number>) =>
  inboxRequests(sessions).count + tasks.filter(doneForReview).length + openEscalations(notifications, sessions, tasks, closed).length
