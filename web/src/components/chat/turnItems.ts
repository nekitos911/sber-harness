import type { Message, Session } from '../../types'
import type { ChatMode } from './ToolSteps'
import { toPerson } from '../../lib/toolcall.ts'
import { isChatTechnicalNote, isSubagentTool, toolKind } from '../../lib/toolRun.ts'
import { compactionView, compactionModelNote, quietCompactionTurns, type ContextCommandResult } from './contextCompaction.ts'

/** What the transcript renders: messages, runs of tool calls folded into one line, turn headers and footers, «НОВОЕ». */
export type Item =
  | { kind: 'msg'; key: string; m: Message; until?: number | null; count?: number } // until: when a thought ended; count: a repeated ⚠
  | { kind: 'technical'; key: string; msgs: Message[] }
  | { kind: 'thoughts'; key: string; msgs: Message[]; until: number | null }
  | { kind: 'tools'; key: string; msgs: Message[] }
  | { kind: 'head'; key: string; start: number; end: number | null }
  | { kind: 'files'; key: string; msgs: Message[] }
  | { kind: 'new'; key: string }
  | { kind: 'compacted'; key: string; id: string; result: ContextCommandResult }

const isGroupable = (m: Message) => m.kind === 'tool' && !!m.tool && !isSubagentTool(m.tool) && !toPerson(m.tool)
  && !/^(?:mcp__harness__|harness\.)?send_message$/i.test(m.tool.name)

// Keep actionable notices visible even when the provider tagged them as routine metadata.
const routineNote = (m: Message) => !m.outgoingMessage && isChatTechnicalNote(m) && !m.action && !m.link && !m.options?.length &&
  m.deliveryState !== 'unknown_delivery' && !/[⚠✗×]|ошибк|не подтвержд|неизвест|недоступ|fail(?:ed|ure)?|unknown|unavailable|timeout/i.test(m.text)

/**
 * Turns a page of the transcript into items. `runningTurn` is the turn still in progress (or null);
 * `newSince` puts «НОВОЕ» before the first agent message newer than the last time the chat was read.
 */
export function buildItems(messages: Message[], runningTurn: number | null, newSince: number | null, lastActivity = 0, quiet = quietCompactionTurns(messages), compression?: Session['compression'], mode: ChatMode = 'normal'): Item[] {
  // ACP can announce permission before or after a call. Older transcripts only recorded its name.
  const approvals = new Set<string>()
  for (const m of messages) if (m.tool?.autoApproved && isGroupable(m)) {
    approvals.add(m.turn + ':id:' + m.tool.id)
    approvals.add(m.turn + ':name:' + m.tool.name)
  }
  const notices = new Map<Message, ContextCommandResult>()
  const seenNotices = new Set<string>()
  const list: Message[] = []
  for (const m of messages) {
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
    if (m.kind === 'system' && m.systemInfo === 'auto-permission' && !m.action && !m.link && !m.options?.length) {
      const key = m.autoPermissionToolId ? 'id:' + m.autoPermissionToolId : 'name:' + /^Разрешено автоматически: (\S+)/.exec(m.text)?.[1]
      if (approvals.has(m.turn + ':' + key)) continue
    }
    if ((mode !== 'normal' || !routineNote(m)) &&
      (m.kind !== 'assistant' || m.text.trim() || m.options?.length || m.link || m.action)) list.push(m)
  }
  const out: Item[] = []
  const edits = new Map<number, Message[]>()
  const questionTurns = new Map<string, number>()
  const continuations = new Set<number>()
  for (const message of list) {
    // A native question can resume the same request as a new CLI turn.
    // Move the existing edit list only once the continuation has edits.
    if (mode !== 'diagnostic' && message.kind === 'question') questionTurns.set(message.id, message.turn)
    if (message.kind === 'user' && message.from === 'user' && !message.imported) {
      if (message.answerTo && questionTurns.get(message.answerTo) === message.turn - 1) continuations.add(message.turn)
      else if (!message.answerTo) continuations.delete(message.turn)
    }
    if (message.kind !== 'tool' || message.tool?.status !== 'ok' || toolKind(message.tool.name) !== 'edit') continue
    let rows = edits.get(message.turn)
    if (!rows && continuations.has(message.turn)) {
      rows = edits.get(message.turn - 1)
      edits.delete(message.turn - 1)
    }
    if (!rows) rows = []
    rows.push(message)
    edits.set(message.turn, rows)
  }
  let newDone = newSince === null
  const warnings = new Map<string, Extract<Item, { kind: 'msg' }>>() // the same ⚠ again: one line with ×N
  for (let i = 0; i < list.length; i++) {
    const m = list[i]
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
    if (notice) {
      out.push({ kind: 'compacted', key: `compacted-${m.id}`, id: m.id, result: notice })
    } else if (routineNote(m)) {
      const first = i
      while (i + 1 < list.length && list[i + 1].turn === m.turn && !notices.has(list[i + 1]) && routineNote(list[i + 1])) i++
      out.push({ kind: 'technical', key: m.id, msgs: list.slice(first, i + 1) })
    } else if (isGroupable(m)) {
      // Only consecutive tool calls share a row. Provider thought events keep their place in the transcript.
      const start = i
      while (i + 1 < list.length && list[i + 1].turn === m.turn && isGroupable(list[i + 1])) i++
      const run = list.slice(start, i + 1)
      out.push(run.length > 1 || toolKind(m.tool!.name) !== 'edit'
        ? { kind: 'tools', key: `tools-${m.id}`, msgs: run } : { kind: 'msg', key: m.id, m })
    } else if (m.kind === 'thought') {
      const first = i
      while (list[i + 1]?.kind === 'thought' && list[i + 1].turn === m.turn) i++
      out.push({ kind: 'thoughts', key: m.id, msgs: list.slice(first, i + 1),
        until: list[i + 1]?.at ?? (m.turn === runningTurn ? null : list[i].at) })
    } else {
      const item: Extract<Item, { kind: 'msg' }> = { kind: 'msg', key: m.id, m }
      if (!m.outgoingMessage && m.kind === 'system' && m.text.trim().startsWith('⚠')) warnings.set(`${m.turn}|${m.text.trim()}`, item)
      out.push(item)
    }
    const after = list[i + 1]
    const turnEnds = !after || after.turn !== list[i].turn
    if (turnEnds) {
      const turn = edits.get(list[i].turn)
      if (turn) out.push({ kind: 'files', key: `files-${turn[0].turn}`, msgs: turn })
    }
  }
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
