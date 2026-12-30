// «Обзор» of a chat: its original task, the tree of its helpers, where they worked, its key events. Pure: types only
// (node --test runs it as is).
import type { Message, Session, Task } from '../types'
import { answerWaitLabel, incompleteState, sessionVisualState, STATE_LABEL, teamProgress, type VisualState } from './sessionState.ts'
import { harnessMethod, mcpFailure, safeToolText, shellCommand, toolKind, toolRunSummary } from './toolRun.ts'
import { wtKey } from './workContext.ts'

// the harness's own paragraphs in a message (adopt.js cliTitle drops the same ones)
const HARNESS_BLOCK = /^\s*(\[harness\]|Ты работаешь внутри harness|Субагенты не запускают своих субагентов)/

/** Only Runtime can offer another attempt. The transcript alone cannot authorize it. */
export function verificationRetry(s: Session) {
  const id = s.nativeWorkflow?.retryAttemptId
  if (typeof id === 'string' && id.trim() && s.status === 'idle' && !s.archived && !s.readOnly && !s.turnClosing && !s.stopping &&
      !s.startWait && !s.executionQueued && !s.queued && !s.waitingFor && !s.openQuestionCount &&
      !s.deferredQuestionCount && !s.pendingPlanQuestions?.length && !s.delegatedPermissionId &&
      !s.bgShells?.length && !s.interrupted && !s.acpRecovery && !s.startBlocked && !s.sandboxBlocked &&
      !s.continuedTo && !s.report && s.approvalMode !== 'plan' && s.workerLiveness?.state !== 'unverifiable') return id
}

/** Keep an approved review distinct from a rejected final report. */
export function rejectedVerification(s: Session, messages: Message[]) {
  const workflow = s.nativeWorkflow
  if (!workflow || workflow.phase !== 'verifying' || workflow.verified >= workflow.required ||
      s.status !== 'idle' || s.turnClosing || s.executionQueued || s.queued || s.waitingFor || s.openQuestionCount) return
  const last = messages.findLast(m => m.sessionId === s.id && m.turn === s.turnCount && m.kind === 'tool' &&
    m.tool && ['workflow_begin_verify', 'workflow_verify'].includes(harnessMethod(m.tool)))
  const tool = last?.tool
  if (!tool || harnessMethod(tool) !== 'workflow_verify' || tool.status !== 'error' || tool.unconfirmed ||
      'timedOut' in tool && tool.timedOut || tool.outputTruncated || !tool.output) return
  if (mcpFailure(tool)?.code === 'STATE_CONFLICT') return last?.id
  try {
    const data = JSON.parse(tool.output)
    if (data?.code === 'STATE_CONFLICT' && (!data.tool || data.tool === 'workflow_verify')) return last?.id
  } catch { /* An incomplete response cannot confirm rejection. */ }
}

/** The words of a message without the harness preamble paragraphs (a recorded CLI chat may carry them). */
export function taskText(text: string): string {
  const kept = text.split(/\n\s*\n/).filter((p) => !HARNESS_BLOCK.test(p)).join('\n\n').trim()
  // a GigaCode record opens its first message with the folder on a line of its own
  const lines = kept.split('\n')
  return lines.length > 1 && /^([a-zA-Z]:[\\/]|\/)\S*$/.test(lines[0].trim()) ? lines.slice(1).join('\n').trim() : kept
}

/** Scroll that chat's transcript to a message (ChatView listens; it unfolds «Показать ранее» when needed). */
export const gotoMessage = (sessionId: string, messageId: string) =>
  window.dispatchEvent(new CustomEvent('harness:goto', { detail: { sessionId, messageId } }))

export const firstLine =(text: string) => text.split('\n').map((l) => l.trim()).find(Boolean)?.replace(/\s+/g, ' ') ?? ''

/**
 * One line of a person's markdown as plain text: «**модуль** `ledger/5.ts`» → «модуль ledger/5.ts». Underscores stay
 * (paths and identifiers use them far more often than emphasis does).
 */
export const plainInline = (line: string) => line
  .replace(/^\s*(#{1,6}|>|[-*+])\s+/, '')
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/`([^`]+)`/g, '$1')
  .replace(/\*\*(\S(?:.*?\S)?)\*\*/g, '$1')
  .replace(/(^|[^\w*])\*(\S(?:.*?\S)?)\*(?!\w)/g, '$1$2')

/** The message that started the chat. */
export const firstTask = (list: Message[]): Message | null => list.find((m) => m.kind === 'user') ?? null

/** Only this turn's activity and response belong in the top of the work panel. */
export function workSnapshot(s: Session, messages: Message[], workers: Session[]) {
  const state = sessionVisualState(s)
  const turn = s.turnCount ?? messages.at(-1)?.turn
  const current = messages.filter(m => m.sessionId === s.id && m.turn === turn)
  const tools = current.filter(m => m.kind === 'tool' && m.tool?.status === 'running')
  const plan = s.orchestrationPlan
  const error = state === 'error' || state === 'interrupted'
  // PlanProgress knows which workers are actually running. The first open item may just be waiting.
  const step = s.waitingFor === 'answer' ? answerWaitLabel(s)
    : s.delegatedPermissionId ? 'Ждёт решения команды'
    : state === 'running' && tools.length ? toolRunSummary(tools, true, s.cwd)
    : state === 'idle' ? '' : STATE_LABEL[state]
  const answer = error ? current.findLast(m => m.kind === 'error')
    : state === 'idle' || state === 'done' || incompleteState(state) ? current.findLast(m => m.kind === 'assistant' && m.text.trim()) : undefined
  const report = s.status !== 'running' && s.report?.summary?.trim() ? s.report : null
  const result = error ? answer?.text || report?.summary : report?.summary ?? answer?.text
  const label = error || report?.status === 'failed' || report?.status === 'timeout' ? 'Ошибка'
    : report?.status === 'no_report' ? 'Без отчёта' : report ? 'Отчёт' : 'Ответ'
  return { step, label, result: result ? plainInline(firstLine(result)).slice(0, 320) : '',
    messageId: report && !error ? undefined : answer?.id, totals: plan?.nodes.length ? '' : teamProgress(workers).summary }
}

/** One line of the task: «/full-task KEY · title» for a command with a bound task, else the first line. */
export function taskHead(text: string, task?: { key: string; title: string } | null): string {
  const line = plainInline(firstLine(taskText(text)))
  if (!line.startsWith('/') || !task) return line
  return `${line.includes(task.key) ? line : `${line} ${task.key}`} · ${task.title}`
}

/** Legacy managed calls return their child session ID in the tool receipt. */
export function childOfCall(output: string | null): string | null {
  return /"sessionId"\s*:\s*"([^"]+)"/.exec(output ?? '')?.[1] ?? null
}

export interface TreeNode{ s: Session; depth: number }

/** Every chat started from `id` (its helpers, theirs, GigaCode's built-in ones), depth-first in start order. */
export function descendants(sessions: Session[], id: string): TreeNode[] {
  const kids = new Map<string, Session[]>()
  for (const s of sessions) {
    if (!s.parentId || s.system || s.kind !== 'chat') continue
    const l = kids.get(s.parentId)
    if (l) l.push(s)
    else kids.set(s.parentId, [s])
  }
  const out: TreeNode[] = []
  const seen = new Set([id]) // a parent loop must not hang the panel
  const pending: TreeNode[] = []
  const push = (parent: string, depth: number) => {
    const rows = kids.get(parent)
    if (!rows) return
    rows.sort((a, b) => a.createdAt - b.createdAt)
    for (let i = rows.length - 1; i >= 0; i--) pending.push({ s: rows[i], depth })
  }
  push(id, 0)
  while (pending.length) {
    const node = pending.pop()!
    if (seen.has(node.s.id)) continue
    seen.add(node.s.id)
    out.push(node)
    push(node.s.id, node.depth + 1)
  }
  return out
}

export type Bucket = 'queued' | 'run' | 'wait' | 'done' | 'fail' | 'stop'

/** A helper's state in the counts at the top: its report decides once it settled, else what it is doing. */
export function bucket(v: VisualState, report?: Session['report']): Bucket {
  if (v === 'waiting_answer' || v === 'waiting_permission' || v === 'auth') return 'wait'
  if (v === 'queued') return 'queued'
  if (v === 'running' || v === 'starting' || v === 'stalled') return 'run'
  if (v === 'error' || v === 'interrupted' || report?.status === 'failed' || report?.status === 'timeout') return 'fail'
  if (v === 'stopped' || report?.status === 'stopped') return 'stop'
  if (incompleteState(v)) return 'wait'
  return 'done'
}

/** A helper that awaits a coordinator also needs attention when the transcript itself keeps running. */
export function workerGroup(s: Session, state: VisualState): Bucket {
  if (s.pendingPlanQuestions?.length || s.delegatedPermissionId) return 'wait'
  return bucket(state, s.report)
}

export function workerResult(s: Session, messages: Message[]) {
  const turn = s.turnCount ?? messages.at(-1)?.turn
  if (workerGroup(s, sessionVisualState(s)) === 'fail') {
    const error = messages.findLast(m => m.turn === turn && m.kind === 'error' && m.text.trim())
    return error ? firstLine(safeToolText(error.text)) : 'Причина сбоя неизвестна.'
  }
  return messages.findLast(m => m.turn === turn && m.kind === 'assistant' && m.text.trim())?.text || s.preview?.trim()
}

export interface Place { path: string; branch: string | null; sessions: number }

/** The folders (worktrees) the chats worked in, the chat's own first. */
export function places(list: Session[]): Place[] {
  const out = new Map<string, Place>()
  for (const s of list) {
    const path = s.worktreePath || s.cwd
    if (!path) continue
    const k = wtKey(path)
    const p = out.get(k)
    if (p) { p.sessions++; p.branch ??= s.branch } else out.set(k, { path, branch: s.branch, sessions: 1 })
  }
  return [...out.values()]
}

export type EventKind = 'user' | 'harness' | 'agent' | 'error' | 'question' | 'permission' | 'git' | 'sub-start' | 'sub-end'
export interface ChatEvent { key: string; at: number; kind: EventKind; text: string; messageId?: string; sessionId?: string; from?: string | null }

const GIT_CMD = /\bgit\s+(commit|push)\b/
const PR_TOOL = /pull_?request|create_?pr|pr_create/i

/** The chat's key events: who wrote, its helpers starting and finishing, errors, questions, commits and PRs. */
export function timeline(list: Message[], kids: Session[]): ChatEvent[] {
  const out: ChatEvent[] = []
  for (const m of list) {
    const at = { key: m.id, at: m.at, messageId: m.id }
    if (m.kind === 'user') {
      const kind = !m.from || m.from === 'user' ? 'user' : m.from === 'harness' ? 'harness' : 'agent'
      out.push({ ...at, kind, text: plainInline(firstLine(taskText(m.text))), from: m.from })
    } else if (m.kind === 'error') out.push({ ...at, kind: 'error', text: firstLine(m.text) })
    else if (m.kind === 'question' || (m.options?.length && m.kind !== 'permission')) out.push({ ...at, kind: 'question', text: firstLine(m.question?.text || m.text) })
    else if (m.kind === 'permission') out.push({ ...at, kind: 'permission', text: m.permission?.tool || firstLine(m.text) })
    else if (m.kind === 'tool' && m.tool && m.tool.status !== 'error') {
      const input = m.tool.input as { command?: unknown } | null
      const cmd = typeof input?.command === 'string' ? input.command : ''
      if (GIT_CMD.test(cmd)) out.push({ ...at, kind: 'git', text: firstLine(safeToolText(cmd)) })
      else if (PR_TOOL.test(m.tool.name)) out.push({ ...at, kind: 'git', text: m.tool.name })
    }
  }
  for (const s of kids) {
    out.push({ key: `start-${s.id}`, at: s.createdAt, kind: 'sub-start', text: s.title, sessionId: s.id })
    const end = s.report?.at ?? (s.status !== 'running' ? s.finishedAt : null)
    if (end) out.push({ key: `end-${s.id}`, at: end, kind: 'sub-end', text: s.title, sessionId: s.id })
  }
  return out.sort((a, b) => a.at - b.at)
}

// ---------- the running-agents dock above the composer ----------

export interface DockRow { s: Session; indent: number }

/** A chat that is doing something or waits for a person: it stays in the dock's main list. */
export const isLive = (s: Pick<Session, 'status' | 'waitingFor'>) => s.status === 'running' || !!s.waitingFor

/**
 * The dock of chat `id`: its live descendants (indented under a live parent, flat under a finished one) and the finished
 * ones for «История», newest first.
 */
export function dockRows(sessions: Session[], id: string): { live: DockRow[]; done: Session[] } {
  const live: DockRow[] = []
  const done: Session[] = []
  const indent = new Map<string, number>()
  for (const { s } of descendants(sessions, id)) {
    if (!isLive(s)) { done.push(s); continue }
    const up = s.parentId ? indent.get(s.parentId) : undefined
    indent.set(s.id, up === undefined ? 0 : up + 1)
    live.push({ s, indent: indent.get(s.id)! })
  }
  const end = (s: Session) => s.finishedAt ?? s.lastActivityAt
  return { live, done: done.sort((a, b) => end(b) - end(a)) }
}

export interface ShellRun { id: string; command: string; at: number; background: boolean; last?: string }

/**
 * Shell commands a running agent has going right now: calls still running, and background ones started in its current
 * turn. A background command the harness watches (tool.bgShell) is listed while its status file says it runs, whatever
 * the turn; for one it does not (shortcut: no status file known) the end of the turn is its end.
 */
export function runningShells(list: Message[]): ShellRun[] {
  const out: ShellRun[] = []
  const turn = list[list.length - 1]?.turn
  for (let i = Math.max(0, list.length - 80); i < list.length; i++) {
    const t = list[i].tool
    if (list[i].kind !== 'tool' || !t || toolKind(t) !== 'shell') continue
    if (t.bgShell) {
      if (t.bgShell.state === 'running') out.push(watchedRun(list[i]))
      continue
    }
    const input = (t.input ?? {}) as { is_background?: unknown; run_in_background?: unknown }
    const background = input.is_background === true || input.run_in_background === true
    if (t.status !== 'running' && !(background && t.status === 'ok' && list[i].turn === turn)) continue
    out.push({ id: list[i].id, command: firstLine(shellCommand(t.input ?? t.displayInput)) || t.name, at: list[i].at, background })
  }
  return out
}

/** A background command the harness watches (s.bgShells: its messages), still running: wherever it is in the transcript. */
export function watchedShells(list: Message[], ids: string[]): ShellRun[] {
  return ids.map((id) => list.find((m) => m.id === id)).filter((m): m is Message => m?.tool?.bgShell?.state === 'running').map(watchedRun)
}
function watchedRun(m: Message): ShellRun {
  const sh = m.tool!.bgShell!
  const command = shellCommand(sh.command ?? m.tool!.input) || m.tool!.name
  return { id: m.id, command: firstLine(command), at: sh.startedAt, background: true, last: sh.tail ? firstLine(safeToolText(sh.tail).split('\n').filter((l) => l.trim()).pop() ?? '') : undefined }
}

export interface BackgroundActivity {
  id: string
  label: string
  verifiedAt: number | null
}

export const BACKGROUND_CONFIRM_MS = 15_000
export function backgroundActivityRunning(command: Pick<BackgroundActivity, 'verifiedAt'>, now: number) {
  const at = command.verifiedAt
  return at !== null && Number.isFinite(at) && at <= now + 2000 && now - at < BACKGROUND_CONFIRM_MS
}

export function workerActivityState(s: Session): 'active' | 'waiting' | 'unknown' | 'lost' | 'inactive' {
  if (s.archived || s.status === 'stopped' || s.status === 'exited') return 'inactive'
  const state = s.workerLiveness?.state
  if (state === 'lost') return 'lost'
  if (state === 'settled' || s.turnClosing) return 'inactive'
  if (s.waitingFor || s.phase === 'auth' || s.pendingPlanQuestions?.length || s.delegatedPermissionId) return 'waiting'
  if (s.status !== 'running') return 'inactive'
  return state === 'verified_running' && !s.stalled && s.phase !== 'starting' ? 'active' : 'unknown'
}

/** Use the live tail and pinned refs only. A CLI background flag is evidence of a request, not of liveness. */
export function backgroundActivity(tail: Message[], refs: Message[], trackedIds: string[], inTurn: boolean): BackgroundActivity[] {
  const messages = new Map([...refs, ...tail].map((m) => [m.id, m]))
  const commands = new Map<string, BackgroundActivity>()
  for (const run of watchedShells([...messages.values()], trackedIds)) {
    const message = messages.get(run.id)
    const launch = shellInvocation(message).invocation
    const shell = message?.tool?.bgShell
    const watched = shell?.goneAt == null
    commands.set(run.id, { id: run.id, label: firstLine(launch || run.command).slice(0, 180),
      verifiedAt: watched ? shell?.verifiedAt ?? null : null })
  }
  if (inTurn) for (const run of runningShells(tail)) {
    const message = messages.get(run.id)
    if (!run.background || message?.tool?.bgShell || commands.has(run.id)) continue
    commands.set(run.id, { id: run.id, label: firstLine(shellInvocation(message).invocation || run.command).slice(0, 180), verifiedAt: null })
  }
  return [...commands.values()]
}

function shellInvocation(message: Message | undefined) {
  const tool = message?.tool
  const input = (tool?.input ?? tool?.displayInput ?? {}) as { argv?: unknown; command?: unknown; cmd?: unknown }
  const command = tool?.bgShell?.command ?? input.command ?? input.cmd
  const args = input.argv ?? (Array.isArray(command) ? command : null)
  const argv = Array.isArray(args) && args.length > 0 && args.every((arg) => typeof arg === 'string') ? args : null
  return { invocation: argv ? safeToolText(JSON.stringify(argv)) : shellCommand(command), kind: argv ? 'argv' : 'command' }
}

export function shellActivityDetail(message: Message | undefined) {
  const tool = message?.tool
  if (!tool) return null
  const watched = tool.bgShell
  return {
    ...shellInvocation(message),
    output: (watched ? watched.tail ?? '' : tool.status === 'running' ? tool.liveOutput ?? tool.output ?? '' : tool.output ?? '').slice(-4000),
    startedAt: watched?.startedAt ?? null,
    endedAt: watched?.endedAt ?? null,
    exitCode: watched?.exitCode ?? null,
    state: watched?.state === 'running' && watched.goneAt != null ? null : watched?.state ?? null,
  }
}

/** 39 с · 11 мин 39 с · 2 ч 05 мин: a running clock, finer than sessionState's dur(). */
export function clock(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s} с`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} мин ${String(s % 60).padStart(2, '0')} с`
  return `${Math.floor(m / 60)} ч ${String(m % 60).padStart(2, '0')} мин`
}

/** Only the task argument of a /full-task command identifies its worktrees; notes can mention other tickets. */
export function commandTaskKey(text: string): string | undefined {
  const arg = taskText(text).match(/^\/full-task(?:-harness)?\s+([^\s?#]+)/i)?.[1]
  return arg?.split('/').filter(Boolean).at(-1)?.match(/^[A-Z][A-Z0-9_]*-\d+$/i)?.[0].toUpperCase()
}
/** Older task chats can still have the tracker URL as their title. */
export function chatDisplayTitle(title: string, task?: Pick<Task, 'title' | 'externalId' | 'externalUrl'>) {
  if (!task) return title
  const ref = title.trim().replace(/^\/?full-task(?:-harness)?\s+/i, '').split(/\s/, 1)[0].replace(/…$/, '')
  if (!/^https?:\/\//i.test(ref)) return title
  const key = commandTaskKey(`/full-task ${ref}`)
  return (key && key === task.externalId?.toUpperCase()) || task.externalUrl?.startsWith(ref)
    ? task.title : title
}

export function branchHasTask(branch: string | null, keys: Set<string>) {
  return (branch?.toUpperCase().match(/(?<![A-Z0-9_])[A-Z][A-Z0-9_]*-\d+(?![A-Z0-9_])/g) ?? []).some((key) => keys.has(key))
}

/** Filter the whole collection before limiting the mounted rows. */
export function inspectorRows<T>(items: T[], limit: number, query = '', text?: (item: T) => string) {
  const needle = query.trim().replace(/\\/g, '/').toLowerCase()
  const matching = needle && text ? items.filter((item) => text(item).replace(/\\/g, '/').toLowerCase().includes(needle)) : items
  return { rows: matching.slice(0, limit), total: matching.length }
}
