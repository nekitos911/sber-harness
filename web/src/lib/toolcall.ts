// Helpers to present agent tool calls compactly. Tool names differ per CLI
// (Edit/MultiEdit/Write, gemini-family: replace/write_file), so we look at input shape.

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown) => (typeof v === 'string' ? v : undefined)

const SUMMARY_KEYS = ['command', 'cmd', 'file_path', 'path', 'absolute_path', 'pattern', 'query', 'url', 'description', 'prompt', 'body', 'title']

/** One line describing what the tool was asked to do. */
export function summarizeInput(input: unknown): string {
  if (typeof input === 'string') return input.split('\n')[0]
  if (!isObj(input)) return ''
  for (const k of SUMMARY_KEYS) {
    const v = str(input[k])
    if (v) return v.split('\n')[0]
  }
  const first = Object.values(input).find((v) => typeof v === 'string') as string | undefined
  if (first) return first.split('\n')[0]
  return Object.keys(input).length ? JSON.stringify(input).slice(0, 160) : '' // {}: the arguments have not come yet
}

/** No arguments to show: null or {} (over ACP a call is announced before its arguments are written). */
export const emptyInput = (v: unknown) => v == null || (isObj(v) && !Object.keys(v).length)

export interface EditLine { kind: ' ' | '+' | '-'; text: string }
export interface FileEdit { file: string; created: boolean; lines: EditLine[]; added: number; removed: number }

function hunk(oldText: string, newText: string): EditLine[] {
  const a = oldText.split('\n')
  const b = newText.split('\n')
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }
  const ctx = 2
  return [
    ...a.slice(Math.max(0, start - ctx), start).map((text) => ({ kind: ' ' as const, text })),
    ...a.slice(start, endA).map((text) => ({ kind: '-' as const, text })),
    ...b.slice(start, endB).map((text) => ({ kind: '+' as const, text })),
    ...a.slice(endA, endA + ctx).map((text) => ({ kind: ' ' as const, text })),
  ]
}

/** Index edit inputs without calculating their diffs. */
export function fileEditPath(input: unknown): string | undefined {
  if (!isObj(input)) return undefined
  if (!(typeof input.old_string === 'string' && typeof input.new_string === 'string') &&
    !Array.isArray(input.edits) && typeof input.content !== 'string') return undefined
  return str(input.file_path) ?? str(input.path) ?? str(input.absolute_path)
}

/** If the tool call edits or writes a file, return a small line diff of it. */
export function fileEdit(input: unknown): FileEdit | null {
  if (!isObj(input)) return null
  const file = fileEditPath(input)
  if (!file) return null
  let lines: EditLine[] | null = null
  let created = false
  if (typeof input.old_string === 'string' && typeof input.new_string === 'string') {
    lines = hunk(input.old_string, input.new_string)
  } else if (Array.isArray(input.edits)) {
    lines = input.edits.flatMap((e) => (isObj(e) && typeof e.old_string === 'string' && typeof e.new_string === 'string' ? hunk(e.old_string, e.new_string) : []))
  } else if (typeof input.content === 'string') {
    created = true
    lines = input.content.split('\n').map((text) => ({ kind: '+' as const, text }))
  }
  if (!lines) return null
  return {
    file, created, lines,
    added: lines.filter((l) => l.kind === '+').length,
    removed: lines.filter((l) => l.kind === '-').length,
  }
}

/** A top-level coordinator's parent is the user. Prefer the actual delivery receipt. */
export function mailDestination(to: string, output?: string | null): { target: string; receiptId?: string; problem?: 'rejected' | 'unknown' } {
  if (!output) return { target: to }
  if (output.length > 65536) return { target: to, problem: 'unknown' }
  try {
    const receipt = JSON.parse(output)
    const reported = receipt?.target
    const matched = receipt?.accepted === true && typeof reported === 'string' && reported && (to === 'parent' || to === reported)
    const target = matched ? reported : to
    const state = receipt?.receipt?.state ?? receipt?.state
    const user = to === 'user' || to === 'parent' && reported === 'user'
    // A failure may omit the target. An accepted peer message can still need reconciliation.
    let problem: 'rejected' | 'unknown' | undefined
    if (state === 'unknown_delivery' || receipt?.execution === 'unknown' || receipt?.code === 'UNKNOWN_OUTCOME') problem = 'unknown'
    else if (receipt?.accepted === false || receipt?.error || receipt?.isError || receipt?.ok === false ||
        ['rejected', 'failed', 'cancelled', 'not_received'].includes(state)) problem = 'rejected'
    else if (user && (reported != null && reported !== 'user' ||
        state != null && !['published', 'completed', 'delivered'].includes(state))) problem = 'unknown'
    const id = matched && receipt.receipt?.clientMessageId
    return { target: problem && user ? 'user' : target, ...(problem && { problem }),
      ...(typeof id === 'string' && /^agent-[a-f0-9]{40}$/.test(id) && /^s_[\w-]+$/.test(target) && { receiptId: id }) }
  } catch {
    // Older calls can have plain-text output. A partial JSON receipt is inconclusive.
    if (output.trimStart().startsWith('{')) return { target: to, problem: 'unknown' }
  }
  return { target: to }
}

export function toPerson(tool: { name: string; input?: unknown; status?: string; output?: string | null; outputTruncated?: boolean; unconfirmed?: boolean }): string | null {
  if (!/^(?:mcp__harness__|harness\.)?send_message$/i.test(tool.name) || tool.status !== 'ok' || tool.outputTruncated || tool.unconfirmed) return null
  const input = tool.input
  if (!isObj(input) || typeof input.to !== 'string' || typeof input.body !== 'string') return null
  const { target, problem } = mailDestination(input.to, tool.output)
  return target === 'user' && !problem ? input.body.trim() || null : null
}
