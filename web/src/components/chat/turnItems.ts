import type { Message, Session } from '../../types'
import type { ChatMode } from './ToolSteps'
import { projectToolDiagnostics, stepDiagnostic } from '../../lib/toolDiagnostics.ts'
import { sentMail } from './mailView.ts'
import type { TurnEditRow } from '../../../../server/turn-edits.js'
import { chatEditSummary, confirmedEditor, pathOf } from '../../../../server/chat-diff.js'
import { SERVICE_FILE } from '../../../../server/turn-edit-paths.js'
import { toPerson } from '../../lib/toolcall.ts'
import { harnessMethod, isChatTechnicalNote, isSubagentTool, mcpFailure, missingToolResult, obj, reservationOutcome, safeToolText, skillIssue, skillKind, skillName, stoppedToolDetails, toolFileKey, toolKind } from '../../lib/toolRun.ts'
import { compactionView, compactionModelNote, isContextCompacting, quietCompactionTurns, type ContextCommandResult } from './contextCompaction.ts'

export function transcriptRunningTurn(session?: Pick<Session, 'status' | 'turnClosing' | 'turnCount' | 'phase' | 'compression'>): number | null {
  if (!session || session.turnClosing) return null
  if (isContextCompacting(session)) return session.compression?.turn ?? session.turnCount ?? null
  return session.status === 'running' ? session.turnCount ?? null : null
}

/** What the transcript renders: messages, runs of tool calls folded into one line, turn headers and footers, «НОВОЕ». */
export type Item =
  | { kind: 'mail'; key: string; target: string; msgs: Message[] }
  | { kind: 'recovery'; key: string; m: Message }
  | { kind: 'msg'; key: string; m: Message; until?: number | null; count?: number; stopDetails?: string } // until: when a thought ended; count: a repeated ⚠
  | { kind: 'technical'; key: string; msgs: Message[] }
  | { kind: 'thoughts'; key: string; msgs: Message[]; until: number | null }
  | { kind: 'tools'; key: string; anchor: string; growing: boolean; msgs: Message[] }
  | { kind: 'head'; key: string; start: number; end: number | null }
  | { kind: 'files'; key: string; turn: number; msgs: Message[] }
  | { kind: 'recorded-files'; key: string; turn: number; rows: TurnEditRow[] }
  | { kind: 'new'; key: string }
  | { kind: 'compacted'; key: string; id: string; result: ContextCommandResult }

// Only successful one-to-one notes can share a row. A question, answer or failure stays visible.
function noteTarget(m: Message) {
  const tool = m.tool
  if (m.kind !== 'tool' || !tool || tool.status !== 'ok' || tool.execution || tool.inputDeferred ||
      m.action || m.permission || m.question || m.link || m.options?.length || harnessMethod(tool) !== 'send_message') return
  const input = obj(tool.input)
  if (typeof input.to !== 'string' || !input.to.startsWith('s_') || typeof input.body !== 'string' ||
      input.expect_reply || input.reply_to || input.subtype != null && input.subtype !== 'info' && input.subtype !== 'requirements_clarification') return
  const mail = sentMail(tool, input.to, false, m.deliveryState)
  if (mail.receiptId && mail.target === input.to && (!mail.status.priority || mail.status.priority === 'pending')) return input.to
}

const isGroupable = (m: Message) => m.kind === 'tool' && !!m.tool && !isSubagentTool(m.tool)
  && !/^(?:mcp__harness__|harness\.)?send_message$/i.test(m.tool.name)
const autoNote = (m: Message) => m.kind === 'system' && m.systemInfo === 'auto-permission' &&
  !m.permission && !m.question && !m.action && !m.link && !m.options?.length

// The agent's own polling belongs to diagnostics, even when the poll failed.
const routineTools = new Set([
  'check_in', 'plan_status', 'inspect_context', 'whoami', 'read_chat_history',
  'worker_list', 'worker_inspect', 'workspace_list', 'task_list', 'task_get',
  'approval_list', 'question_list', 'mcp_search', 'mcp_describe',
])
const workspaceReads = new Set(['areas', 'list', 'stat', 'read', 'search', 'git_status', 'artifact_read', 'artifact_list',
  'list_results', 'zip_list', 'zip_read'])

export function diagnosticPoll(m: Message, live: boolean) {
  const t = m.tool
  if (m.kind !== 'tool' || !t || m.permission || m.question || m.action || m.outgoingMessage || m.link || m.options?.length ||
      m.deliveryState || missingToolResult(t, live) || t.bgShell || t.subSessionId || t.execution || t.exitCode != null && t.exitCode !== 0) return false
  const name = harnessMethod(t)
  if (name === 'plan_status' && t.status === 'error') return false
  if (name !== 'workspace_ops') return routineTools.has(name)
  const action = obj(t.input ?? t.displayInput).action
  // A missing action in older history cannot establish that a failed write was harmless.
  return action == null ? t.status === 'ok' || live && t.status === 'running' : typeof action === 'string' && workspaceReads.has(action)
}

// Keep only the already verified output string, never its parsed payload.
// The cache disappears with the tool, and all live flags are checked first.
const quietOutput = new WeakMap<NonNullable<Message['tool']>, string>()

export function routinePoll(m: Message, live = false, rootChat = false) {
  const tool = m.tool
  const pending = live && tool?.status === 'running'
  if (m.kind !== 'tool' || !tool || (!pending && tool.status !== 'ok') || m.permission || m.question || m.action ||
      m.outgoingMessage || m.link || m.options?.length || m.deliveryState === 'unknown_delivery' ||
      tool.execution || tool.mcpIdentityConflict || tool.unconfirmed || tool.outputTruncated || tool.bgShell || tool.subSessionId ||
      tool.exitCode != null && tool.exitCode !== 0) return false
  if (pending && (tool.output || tool.liveOutput || tool.progress?.length || tool.stillRunning)) return false
  const placeholder = live && tool.name === 'tool' && !tool.mcpCall && tool.input == null && tool.displayInput == null
  const name = harnessMethod(tool)
  if (pending && name === 'send_message') {
    const input = tool.input ?? tool.displayInput
    const to = obj(input).to
    return input == null || to === 'user' || (to === 'parent' && rootChat)
  }
  if (name === 'worktree_claim' || name === 'worktree_peers') return pending || reservationOutcome(tool) === 'quiet'
  if (!placeholder && name !== 'assess_work' && name !== 'set_test_policy' && !['tool_search', 'list_agents'].includes(tool.name)) return false
  if (!tool.output?.trimStart().startsWith('{')) return true
  if (quietOutput.get(tool) === tool.output) return true
  try {
    const result = obj(JSON.parse(tool.output))
    const quiet = result.ok !== false && result.success !== false && result.accepted !== false && !result.isError && !result.error && !result.warning &&
      (!result.warnings || Array.isArray(result.warnings) && !result.warnings.length)
    if (quiet) quietOutput.set(tool, tool.output)
    return quiet
  } catch { return false }
}

// One deadline for the active view. Old, interrupted and unrelated calls are never deferred.
export function pendingActivity(messages: Message[], sessionId: string, turn: number, now: number, rootChat = false) {
  const held = new Set<Message>()
  let releaseAt: number | undefined
  for (const m of messages) {
    if (m.turn !== turn || m.sessionId !== sessionId || m.deliveryState === 'unknown_delivery') continue
    const until = m.at + 3000
    if (!(m.at <= now && now < until)) continue
    if (!(m.autoPermissionToolId && autoNote(m)) &&
        !((m.tool?.status === 'running' || m.tool?.name === 'tool') && routinePoll(m, true, rootChat))) continue
    held.add(m)
    if (releaseAt === undefined || until < releaseAt) releaseAt = until
  }
  return { held, releaseAt }
}

// Keep actionable notices visible even when the provider tagged them as routine metadata.
const routineNote = (m: Message) => !m.outgoingMessage && m.recoveryInfo?.status !== 'completed' &&
  m.systemInfo !== 'operation-review' && m.systemInfo !== 'tool-stop' &&
  isChatTechnicalNote(m) && !m.action && !m.link && !m.options?.length &&
  m.deliveryState !== 'unknown_delivery' && !/[⚠✗×]|ошибк|не подтвержд|неизвест|недоступ|fail(?:ed|ure)?|unknown|unavailable|timeout/i.test(m.text)

/**
 * Turns a page of the transcript into items. `runningTurn` is the turn still in progress (or null);
 * `newSince` puts «НОВОЕ» before the first agent message newer than the last time the chat was read.
 */
export const turnFilesKey = (sessionId: string, turn: number) => JSON.stringify([sessionId, turn])

// Only collapse a known protocol refusal followed by an exact positive
// receipt in this turn. Never guess from similar text, a later command or time.
function recoveredAttempts(messages: Message[]) {
  const resolved = new Set<Message>()
  const receipts = new Set<string>()
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i], t = m.tool
    if (m.kind !== 'tool' || !t?.output || t.unconfirmed || t.outputTruncated || t.inputDeferred || m.action || m.link ||
        m.question || m.permission || m.options?.length || t.output.length > 65536) continue
    const name = /^(?:mcp__harness__|harness\.)(send_message|worker_done)$/.exec(t.name)?.[1]
    if (!name || !['ok', 'error'].includes(t.status)) continue
    const input = obj(t.input)
    let response: Record<string, unknown> = {}
    try { response = obj(JSON.parse(t.output)) } catch { /* wrapped MCP error below */ }
    let key: string
    if (name === 'send_message') {
      if (!['info', 'requirements_clarification'].includes(String(input.subtype ?? 'info')) ||
          typeof input.to !== 'string' || !input.to.startsWith('s_') || typeof input.body !== 'string' || !input.body.trim()) continue
      key = JSON.stringify([m.sessionId, m.turn, name, input.to, input.body, input.subtype ?? 'info', input.plan_revision])
      if (t.status === 'ok' && response.accepted === true && response.target === input.to &&
          ['queued', 'completed', 'delivered'].includes(String(obj(response.receipt).state))) receipts.add(key)
    } else {
      if (input.status !== 'done' || typeof input.attemptId !== 'string' || !input.attemptId) continue
      key = JSON.stringify([m.sessionId, m.turn, name, input.attemptId])
      if (t.status === 'ok' && response.ok === true && !response.duplicate && !response.error &&
          (response.state === 'accepted' || response.state == null && response.review === 'started')) receipts.add(key)
    }
    if (t.status !== 'error' || !receipts.has(key)) continue
    const error = mcpFailure(t)
    if ((error?.code ?? response.code) !== 'STATE_CONFLICT') continue
    const reason = error?.reason ?? response.error
    if (typeof reason === 'string' && (name === 'send_message' ? /^Поручение изменилось\./ : /^в отчёте отсутствуют обязательные критерии/i).test(reason)) resolved.add(m)
  }
  return resolved
}

// Filter before assigning anchors, unread markers and totals. Only an actual
// named native call gets a row, once per turn. Keep failed attempts separate.
function quietSkill(m: Message, live: boolean, seen: Set<string>) {
  const t = m.tool
  if (m.kind !== 'tool' || !t || m.permission || m.question || m.action || m.link || m.options?.length ||
      m.outgoingMessage || m.deliveryState || t.stillRunning || t.outputTruncated || missingToolResult(t, live) ||
      (t.status !== 'ok' && t.status !== 'running')) return false
  const kind = skillKind(t)
  if (!kind || skillIssue(t)) return false
  if (kind === 'delivery' || t.status === 'running') return true
  const name = skillName(t)
  if (!name || name === 'harness-orchestration') return true
  const key = JSON.stringify([m.sessionId, m.turn, name])
  if (seen.has(key)) return true
  seen.add(key)
  return false
}

function repeatedSkill(m: Message, seen: Set<string>) {
  const tool = m.tool
  if (m.kind !== 'tool' || !tool?.output || tool.status !== 'ok' || tool.unconfirmed || tool.inputDeferred || tool.outputTruncated ||
      m.permission || m.question || m.action || m.link || m.options?.length ||
      skillKind(tool) !== 'delivery' || skillIssue(tool)) return false
  try {
    const result = obj(JSON.parse(tool.output))
    const input = obj(tool.input)
    if (result.available !== true || result.name !== input.name || typeof result.name !== 'string' ||
        typeof result.source !== 'string' || typeof result.digest !== 'string' || !/^[a-f0-9]{64}$/.test(result.digest) ||
        typeof input.phase !== 'string' || result.error || result.warning) return false
    const key = JSON.stringify([m.sessionId, m.turn, input.phase, result.source, result.name, result.digest])
    if (result.alreadyDelivered === true) return seen.has(key)
    if (typeof result.text !== 'string' || !result.text || !Number.isSafeInteger(result.offset)) return false
    const page = JSON.stringify([key, result.offset, result.nextOffset, result.text])
    if (seen.has(page)) return true
    seen.add(page)
    if (result.state === 'full' && result.nextOffset === null) seen.add(key)
  } catch { /* diagnostic and unrecognized payloads stay visible */ }
  return false
}

export function confirmedEdit(m: Message) {
  return m.kind === 'tool' && confirmedEditor(m.tool)
}

export function liveTurnEdits(tail: Message[], sessionId: string, turn: number | null, clipped: boolean, diagnostic: boolean, editRevision = 0) {
  const msgs: Message[] = []
  let needsPage = clipped && tail[0]?.turn === turn
  for (const m of tail) {
    if (m.turn !== turn || m.sessionId !== sessionId) continue
    if (!diagnostic && m.kind === 'user' && m.answerTo) needsPage = true
    if (!confirmedEdit(m)) continue
    const tool = m.tool!
    const input = obj(tool.input)
    if (!pathOf(input) || /^(apply_patch|multiedit)$/i.test(tool.name) ||
        [input.paths, input.file_paths, input.absolute_paths, input.files, input.edits].some(Array.isArray) ||
        /\n(?:diff --git |--- )/.test(tool.output ?? '')) needsPage = true
    msgs.push(m)
  }
  // An earlier parallel call can finish without changing the last edit in the tail.
  return { msgs, cursor: needsPage ? JSON.stringify([editRevision, ...msgs.map(m => m.id)]) : '' }
}

export function localEdit(m: Message) {
  if (!m.tool || !confirmedEdit(m)) return
  const edit = chatEditSummary(m.tool)
  const file = edit?.file ?? pathOf(m.tool.input)
  if (!file || file.length > 2048 || /[\r\n\0]/.test(file) || SERVICE_FILE.test(file)) return
  return { file, edit }
}

export function supplementEdits(rows: TurnEditRow[], msgs: Message[]) {
  const seen = new Set(rows.map(r => r.id))
  const extra: TurnEditRow[] = []
  for (const m of msgs) {
    if (seen.has(m.id)) continue
    const local = localEdit(m)
    if (!local) continue
    const { file, edit } = local
    seen.add(m.id)
    extra.push({ sessionId: m.sessionId, turn: rows[0]?.turn ?? m.turn, sourceTurn: m.turn, id: m.id,
      file: safeToolText(file), added: edit?.added ?? null, removed: edit?.removed ?? null })
  }
  return extra.length ? rows.concat(extra) : rows
}

// History excludes the running turn. Its live projection can move edits from a
// previous turn onto a linked reply. Keep just one footer for each source.
export function indexTurnEdits(history: TurnEditRow[], live: TurnEditRow[], runningTurn: number | null) {
  const groups = new Map<string, TurnEditRow[]>()
  // Once history includes this closed turn, an offline note cannot revive its older live snapshot.
  if (runningTurn === null && live.length && history.some(row => row.sessionId === live[0].sessionId && row.turn === live[0].turn)) live = []
  const moved = new Set(live.map(row => turnFilesKey(row.sessionId, row.sourceTurn)))
  for (const row of history) {
    if (moved.has(turnFilesKey(row.sessionId, row.sourceTurn))) continue
    const key = turnFilesKey(row.sessionId, row.turn)
    const group = groups.get(key) ?? []
    group.push(row)
    groups.set(key, group)
  }
  if (live.length) groups.set(turnFilesKey(live[0].sessionId, live[0].turn), live)
  return groups
}

export function groupRecordedTurnFiles(rows: readonly TurnEditRow[], cwd: string): TurnEditRow[][] {
  const files = new Map<string, TurnEditRow[]>()
  const seen = new Set<string>()
  for (const row of rows) {
    const key = toolFileKey(row.file, cwd)
    const operation = JSON.stringify([row.sessionId, row.id, key])
    if (seen.has(operation)) continue
    seen.add(operation)
    const edits = files.get(key) ?? []
    edits.push(row)
    files.set(key, edits)
  }
  return [...files.values()]
}

export function buildItems(messages: Message[], runningTurn: number | null, newSince: number | null, lastActivity = 0, quiet = quietCompactionTurns(messages), compression?: Session['compression'], mode: ChatMode = 'normal', recorded?: ReadonlyMap<string, TurnEditRow[]>, held?: ReadonlySet<Message>): Item[] {
  // ACP can announce permission before or after a call. Older transcripts only recorded its name.
  const approvals = new Set<string>()
  const noticesById = new Set<string>()
  const scope = (m: Message) => turnFilesKey(m.sessionId, m.turn)
  if (messages.some(autoNote)) for (const m of messages) {
    if (m.autoPermissionToolId && autoNote(m)) noticesById.add(scope(m) + ':id:' + m.autoPermissionToolId)
    if (!m.tool || (!isGroupable(m) && !(mode === 'normal' && m.kind === 'tool' && m.tool.id))) continue
    approvals.add(scope(m) + ':id:' + m.tool.id)
    if (m.tool.autoApproved) approvals.add(scope(m) + ':name:' + m.tool.name)
  }
  const notices = new Map<Message, ContextCommandResult>()
  const seenNotices = new Set<string>()
  const sent = new Map<Message, string>()
  const byTurn = new Map<string, Set<string>>()
  if (mode !== 'diagnostic') {
    for (const m of messages) {
      if (m.deliveryState === 'unknown_delivery' || m.deliveryState === 'not_received' || m.deliveryState === 'cancelled') continue
      const body = m.outgoingMessage?.targets.includes('user') ? m.text.trim() : mode === 'normal' && m.tool && toPerson(m.tool)
      if (!body) continue
      sent.set(m, safeToolText(body))
      const turn = turnFilesKey(m.sessionId, m.turn)
      if (!byTurn.has(turn)) byTurn.set(turn, new Set())
    }
    if (sent.size) for (const m of messages) {
      if (m.kind === 'assistant') byTurn.get(turnFilesKey(m.sessionId, m.turn))?.add(m.text.trim())
    }
  }
  const list: Message[] = []
  const recovered = mode === 'diagnostic' ? null : recoveredAttempts(messages)
  const seenSkills = new Set<string>()
  const inRun = (m: Message) => isGroupable(m) && !(mode === 'normal' && skillKind(m.tool!))
  const steps = projectToolDiagnostics(messages, mode === 'normal')
  for (const m of steps) {
    if (recovered?.has(m)) continue
    if (mode !== 'diagnostic' && diagnosticPoll(m, runningTurn === m.turn)) continue
    if (mode === 'normal' && quietSkill(m, runningTurn === m.turn, seenSkills)) continue
    if (mode === 'detailed' && repeatedSkill(m, seenSkills)) continue
    if (m.kind === 'assistant' && m.toolSyntaxError && mode !== 'diagnostic') {
      list.push({ ...m, kind: 'system', text: 'Агент вывел служебную разметку. Инструмент не запускался.' })
      continue
    }
    if (mode === 'normal' && (held?.has(m) || routinePoll(m))) continue
    if (mode === 'normal' && m.agentMessage?.subtype === 'worker_checkpoint' && m.agentMessage.status === 'step' &&
        !m.options?.length && !m.permission && !m.question && !m.action && !m.link) continue
    const body = sent.get(m)
    if (body) {
      const shown = byTurn.get(turnFilesKey(m.sessionId, m.turn))!
      if (!shown.has(body)) list.push({ ...m, kind: 'assistant', text: body, tool: null, outgoingMessage: undefined })
      shown.add(body)
      continue
    }
    if (m.kind === 'system' && m.recoveryInfo?.status === 'completed') {
      if (mode !== 'diagnostic' && m.recoveryInfo.continued && !m.recoveryInfo.confirmationRequired) continue
      list.push(m)
      continue
    }
    const view = mode !== 'diagnostic' && compactionView(m, seenNotices)
    if (view) {
      if (view.notice) {
        notices.set(m, view.notice)
        list.push(m)
      } else if (view.text.trim()) {
        // A provider-tagged paragraph with a real answer must survive the routine-note filter.
        list.push(view.text === m.text && !m.systemInfo ? m : { ...m, text: view.text, systemInfo: undefined })
      }
      continue
    }
    if (autoNote(m)) {
      const name = /^Разрешено автоматически: (\S+)/.exec(m.text)?.[1]
      if (mode !== 'diagnostic' && name && routineTools.has(harnessMethod({ name }))) continue
      const key = m.autoPermissionToolId ? 'id:' + m.autoPermissionToolId : 'name:' + name
      if (approvals.has(scope(m) + ':' + key)) continue
    }
    if (noticesById.size && m.tool && !m.tool.autoApproved && isGroupable(m) && noticesById.has(scope(m) + ':id:' + m.tool.id)) {
      list.push({ ...m, tool: { ...m.tool, autoApproved: true } })
      continue
    }
    if ((mode !== 'normal' || !routineNote(m)) &&
      (m.kind !== 'assistant' || m.text.trim() || m.options?.length || m.link || m.action)) list.push(m)
  }
  const out: Item[] = []
  const edits = new Map<string, Message[]>()
  const questionTurns = new Map<string, number>()
  const continuations = new Set<string>()
  // Match by source turn before supplementing a saved summary with newer socket edits.
  const destinations = new Map<string, string>()
  if (recorded) for (const [key, rows] of recorded) {
    for (const row of rows) destinations.set(turnFilesKey(row.sessionId, row.sourceTurn), key)
  }
  for (const message of list) {
    const turn = turnFilesKey(message.sessionId, message.turn)
    const questionKey = (id: string) => JSON.stringify([message.sessionId, id])
    // A native question can resume the same request as a new CLI turn.
    // Move the existing edit list only once the continuation has edits.
    if (mode !== 'diagnostic' && message.kind === 'question') questionTurns.set(questionKey(message.id), message.turn)
    if (message.kind === 'user' && message.from === 'user' && !message.imported) {
      if (message.answerTo && questionTurns.get(questionKey(message.answerTo)) === message.turn - 1) continuations.add(turn)
      else if (!message.answerTo) continuations.delete(turn)
    }
    if (!confirmedEdit(message)) continue
    const destination = destinations.get(turn) ?? turn
    let rows = edits.get(destination)
    if (!rows && continuations.has(turn)) {
      const previous = turnFilesKey(message.sessionId, message.turn - 1)
      if (!recorded?.has(previous)) {
        rows = edits.get(previous)
        edits.delete(previous)
      }
    }
    if (!rows) rows = []
    rows.push(message)
    edits.set(destination, rows)
  }
  const footers = new Map<string, number>()
  if (recorded) list.forEach((m, i) => footers.set(turnFilesKey(m.sessionId, m.turn), i))
  const addFooter = (i: number) => {
    const m = list[i]
    if (!m) return
    const turn = turnFilesKey(m.sessionId, m.turn)
    const next = list[i + 1]
    if (recorded && footers.get(turn) !== i) return
    const rows = recorded?.get(turn)
    if (rows?.length) {
      const local = edits.get(turn)
      out.push({ kind: 'recorded-files', key: `files-${turn}`, turn: m.turn, rows: local ? supplementEdits(rows, local) : rows })
    } else if (next?.turn !== m.turn || next?.sessionId !== m.sessionId) {
      const msgs = edits.get(turn)
      if (msgs) out.push({ kind: 'files', key: `files-${turn}`, turn: m.turn, msgs })
    }
  }
  let newDone = newSince === null
  const warnings = new Map<string, Extract<Item, { kind: 'msg' }>>() // the same ⚠ again: one line with ×N
  for (let i = 0; i < list.length; i++) {
    addFooter(i - 1)
    const m = list[i]
    if (m.kind === 'system' && m.recoveryInfo?.status === 'completed') {
      if (!newDone && m.at > newSince!) { out.push({ kind: 'new', key: `new-${m.id}` }); newDone = true }
      out.push({ kind: 'recovery', key: m.id, m })
      continue
    }
    const compact = mode === 'diagnostic' ? undefined : quiet.get(m.turn)
    if (compact && mode === 'normal' && m.turn !== runningTurn) {
      const state = compression?.turn === m.turn ? compression.state : undefined
      const delivery = compact.request.deliveryState
      const completed = state === 'completed' || delivery === 'completed'
      const result = compact.result ?? (!compact.hasOutcome && completed ? 'completed' : null)
      if (result && (!delivery || delivery === 'completed') && (!state || state === 'completed')) {
        if (m.id === compact.request.id) out.push({ kind: 'compacted', key: `compacted-${m.id}`, id: m.id, result })
        continue
      }
    }
    if (compact?.repeats.has(m.id)) continue
    if (m.kind === 'system' && compact && compactionModelNote(m)) continue
    if (m.kind === 'user' && m.answerTo) continue
    if (!m.outgoingMessage && m.kind === 'system' && m.text.trim().startsWith('⚠')) {
      const seen = warnings.get(`${m.turn}|${m.text.trim()}`)
      if (seen) { seen.count = (seen.count ?? 1) + 1; continue }
    }
    const prev = list[i - 1]
    if (!compact && !newDone && m.at > newSince! && m.kind !== 'user') { out.push({ kind: 'new', key: `new-${m.id}` }); newDone = true }
    // Turn header right after the turn's user message(s), when the turn's start is on this page.
    if (mode === 'diagnostic' && !compact && m.kind !== 'user' && prev?.kind === 'user' && prev.deliveryVia !== 'mcp' && prev.turn === m.turn) {
      out.push(...head(list, i - 1, runningTurn, lastActivity))
    }
    const notice = notices.get(m)
    const target = mode === 'normal' && noteTarget(m)
    if (target) {
      const start = i
      while (i + 1 < list.length && list[i + 1].sessionId === m.sessionId && list[i + 1].turn === m.turn &&
        (newDone || list[i + 1].at <= newSince!) && noteTarget(list[i + 1]) === target) i++
      out.push(start === i ? { kind: 'msg', key: m.id, m }
        : { kind: 'mail', key: 'mail-' + m.id, target, msgs: list.slice(start, i + 1) })
    } else if (notice) {
      out.push({ kind: 'compacted', key: `compacted-${m.id}`, id: m.id, result: notice })
    } else if (routineNote(m)) {
      const first = i
      while (i + 1 < list.length && list[i + 1].sessionId === m.sessionId && list[i + 1].turn === m.turn && !notices.has(list[i + 1]) && routineNote(list[i + 1])) i++
      out.push({ kind: 'technical', key: m.id, msgs: list.slice(first, i + 1) })
    } else if (inRun(m) || autoNote(m)) {
      // Only consecutive tool calls share a row. Provider thought events keep their place in the transcript.
      const start = i
      while (i + 1 < list.length && list[i + 1].sessionId === m.sessionId && list[i + 1].turn === m.turn &&
        (inRun(list[i + 1]) || autoNote(list[i + 1]))) i++
      const run = list.slice(start, i + 1)
      // A late approval or poll can disappear without taking the group's key and scroll anchor with it.
      const call = (mode === 'normal' && run.find(row => isGroupable(row) && !routinePoll(row, true))) || run.find(isGroupable)
      if (!call) {
        for (const note of run) out.push({ kind: 'msg', key: note.id, m: note })
      } else out.push(run.length > 1 || toolKind(call.tool!.name) !== 'edit'
        ? { kind: 'tools', key: `tools-${call.id}`, anchor: call.id, msgs: run,
          growing: mode === 'normal' && m.turn === runningTurn && i === list.length - 1 }
        : { kind: 'msg', key: m.id, m })
    } else if (m.kind === 'thought') {
      const first = i
      while (list[i + 1]?.kind === 'thought' && list[i + 1].sessionId === m.sessionId && list[i + 1].turn === m.turn) i++
      out.push({ kind: 'thoughts', key: m.id, msgs: list.slice(first, i + 1),
        until: list[i + 1]?.at ?? (m.turn === runningTurn ? null : list[i].at) })
    } else {
      const item: Extract<Item, { kind: 'msg' }> = { kind: 'msg', key: m.id, m }
      if (m.kind === 'system' && (m.systemInfo === 'tool-stop' || !m.systemInfo && (
        m.text === 'После ошибки инструмента нет итогового ответа. Проверьте последние действия перед продолжением.' ||
        m.text === 'Нет итогового ответа. Инструмент чтения файла отклонил параметры. Проверьте обязательный path и лишние поля.'
      ))) {
        // Include diagnostic-only failures, with the same safe summary as the tool row.
        item.stopDetails = stoppedToolDetails(steps, m, stepDiagnostic)
      }
      if (!m.outgoingMessage && m.kind === 'system' && m.text.trim().startsWith('⚠')) warnings.set(`${m.turn}|${m.text.trim()}`, item)
      out.push(item)
    }
  }
  addFooter(list.length - 1)
  return out
}

/**
 * Messages keep their creation time while they stream, so a finished turn's end is its last message's time, or for the
 * latest turn the session's last activity. A finished turn under a second says nothing: no header then.
 */
function head(list: Message[], userIdx: number, runningTurn: number | null, lastActivity: number): Item[] {
  const u = list[userIdx]
  let first = userIdx
  while (first > 0 && list[first - 1].kind === 'user' && list[first - 1].turn === u.turn) first--
  let end = userIdx
  while (end + 1 < list.length && list[end + 1].turn === u.turn) end++
  const start = list[first].at
  if (u.imported) return [] // a recorded CLI chat: its timing is not this harness's
  if (u.turn === runningTurn) return []
  const stop = end === list.length - 1 ? Math.max(list[end].at, lastActivity) : list[end].at
  return stop - start >= 1000 ? [{ kind: 'head', key: `head-${u.id}`, start, end: stop }] : []
}
