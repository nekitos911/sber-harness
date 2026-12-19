import type { Notification, Session, Task } from '../types'
import { incompleteState, sessionVisualState } from './sessionState.ts'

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

const currentFailure = (task: Task | undefined, id: string, notice: Notification) =>
  notice.kind === 'failed' && task?.assigneeSessionId === id && (
    task.checks?.workerSessionId === id && task.checks.state === 'failed' && (task.checks.startedAt ?? 0) <= notice.at ||
    task.review?.workerSessionId === id && task.review.state === 'changes_requested' && (task.review.startedAt ?? 0) <= notice.at)

export function openEscalations(notifications: Notification[], sessions: Session[], tasks: Task[], closed: Record<string, number> = {}) {
  if (!notifications.some(n => n.kind === 'escalation')) return []
  const latest = new Map<string, Notification>()
  const taskById = new Map(tasks.map(t => [t.id, t]))
  const chatById = new Map(sessions.map(s => [s.id, s]))
  const open: Notification[] = []
  for (const n of notifications) {
    if (n.kind !== 'escalation') continue
    const task = n.taskId ? taskById.get(n.taskId) : undefined
    if (n.taskId && (!task || task.status === 'done' || task.pr ||
        n.sessionId && task.assigneeSessionId && task.assigneeSessionId !== n.sessionId)) continue
    if (!missingReport(n)) {
      const s = n.sessionId ? chatById.get(n.sessionId) : undefined
      if (!n.read && closed[n.id] !== n.at && (!n.sessionId || s && !s.archived && !s.continuedTo &&
          (s.finishedAt ?? 0) <= n.at)) open.push(n)
      continue
    }
    const previous = latest.get(n.sessionId!)
    if (!previous || previous.at < n.at) latest.set(n.sessionId!, n)
  }
  for (const [id, n] of latest) {
    if (closed[n.id] === n.at) continue
    const t = taskById.get(n.taskId!)
    const s = chatById.get(id)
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
      session, questionKeys: session.openQuestionRefs?.length ? new Set() : null,
      other: session.waitingFor === 'auth' || session.waitingFor === 'permission' && !session.delegatedPermissionId,
    }
    rows.set(session.id, row)
    for (const ref of session.openQuestionRefs ?? []) {
      if (ref.coordinatorOnly) continue
      const key = questionIdentity(ref)
      if (!owners.has(key) || ref.sessionId === session.id) owners.set(key, row)
    }
  }
  for (const [key, owner] of owners) owner.questionKeys?.add(key)
  // An undelivered mirror must not hide a decision just because the worker has continued other work.
  for (const session of sessions) {
    if (rows.has(session.id) || !session.parentId || !listedChat(session) ||
        !(session.deferredQuestionCount || session.waitingFor === 'answer' && !session.waitingForCoordinator)) continue
    const refs = session.openQuestionRefs
    const row: InboxRequest = { session, questionKeys: refs?.length ? new Set() : null, other: false }
    for (const ref of refs ?? []) {
      if (ref.coordinatorOnly || session.waitingForCoordinator && session.pendingPlanQuestions?.includes(ref.questionId)) continue
      const key = questionIdentity(ref)
      if (owners.has(key)) continue
      row.questionKeys?.add(key)
      owners.set(key, row)
    }
    if (!row.questionKeys || row.questionKeys.size) rows.set(session.id, row)
  }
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

const DAY = 24 * 3600_000

/** One entry per actionable chat. The full notification history stays in the inbox. */
export function sidebarAttention(sessions: Session[], tasks: Task[], notes: Notification[], closed: Record<string, number>, now: number) {
  const live = sessions.filter(s => listedChat(s) && !s.continuityRootId)
  const { waiting } = inboxRequests(live)
  const requests = new Set(waiting.map(row => row.session.id))
  const byId = new Map(live.map(s => [s.id, s]))
  const byTask = new Map(tasks.map(t => [t.id, t]))
  const escalations = new Set(openEscalations(notes, live, tasks, closed))
  const review = new Set<string>()
  for (const n of notes) {
    if (!n.sessionId || !['done', 'failed', 'escalation'].includes(n.kind)) continue
    const task = n.taskId ? byTask.get(n.taskId) : undefined
    if (n.taskId && (!task || task.status === 'done' || task.pr)) continue
    if (n.kind === 'done') {
      if (!n.read && task && doneForReview(task)) review.add(task.assigneeSessionId || n.sessionId)
      continue
    }
    if (task?.assigneeSessionId && task.assigneeSessionId !== n.sessionId) continue
    if (n.kind === 'escalation' && !escalations.has(n)) continue
    if (missingReport(n)) {
      requests.add(n.sessionId)
      continue
    }
    const s = byId.get(n.sessionId)
    if (s && !n.read && (s.dismissedAt ?? 0) < n.at &&
        (currentFailure(task, s.id, n) || now - n.at < DAY && (s.finishedAt ?? 0) <= n.at)) review.add(s.id)
  }
  return live.filter(s => {
    if (requests.has(s.id) || s.phase === 'auth') return true
    if ((s.startRetryAt ?? 0) > now || (s.revive?.due ?? 0) > now || s.acpRecovery?.state === 'running') return false
    const unknown = s.startBlocked === 'reconciliation' || s.interrupted?.reason === 'unknown_result'
    if (unknown && s.queued) return true
    const state = sessionVisualState(s)
    if (state === 'stalled') return true
    if (state === 'running' || state === 'starting' || state === 'queued' || (s.dismissedAt ?? 0) >= s.lastActivityAt) return false
    if (state === 'waiting_answer' || state === 'waiting_permission') return false
    if (s.interrupted?.noticeOnly && !s.startBlocked) return review.has(s.id)
    return review.has(s.id) || (unknown || state === 'error' || state === 'interrupted' || incompleteState(state)) && now - s.lastActivityAt < DAY
  })
}
