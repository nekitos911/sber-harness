// What a tool call is, in people's words (pure: also run by node --test, so no runtime imports).
import type { BackgroundShell, Message, ToolCall } from '../types'
import { EDIT_TOOL, obj, pathOf, safeToolText } from '../../../server/chat-diff.js'
import { commandName, commandTool, harnessDisplayMethod, shellResultNotice } from '../../../server/command-tools.js'

export { obj, pathOf, safeToolText }

const plural = (n: number, [one, few, many]: [string, string, string]) =>
  n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? few : many

export type ToolKind = 'edit' | 'shell' | 'agent' | 'mcp' | 'read' | 'search' | 'web' | 'other'
type RunKind = ToolKind | 'harness'

const KIND: [ToolKind, RegExp][] = [
  ['edit', EDIT_TOOL],
  ['read', /^(read_file|readfile|read|read_many_files|readmanyfiles|readfolder|view)$/i],
  ['web', /^(web_?search|web_search_preview|google_web_search|googlesearch|search_web|web\.search_query|mcp__web__search_query)$/i],
  ['search', /^(glob|grep_search|grep|search|searchtext|findfiles|search_file_content|list_directory|ls)$/i],
  ['agent', /^(mcp__harness__|harness\.)(agent|worker_run|worker_start)$/], // the harness's own helpers: sub-agents
  ['mcp', /^mcp__|^[\w-]+\.[\w-]+$/], // mcp__server__tool or server.tool (GigaCode / harness)
]
export function toolKind(tool: string | ToolCall): ToolKind {
  const name = typeof tool === 'string' ? tool : tool.name
  if (typeof tool === 'string' ? commandName(name) : commandTool(tool)) return 'shell'
  const kind = KIND.find(([, re]) => re.test(name))?.[0]
  if (typeof tool !== 'string' && (tool.mcpCall || tool.mcpIdentityConflict) && kind !== 'web' && kind !== 'agent') return 'mcp'
  return kind ?? 'other'
}

const WORDS: Record<RunKind, { now: string; past: string; noun: [string, string, string] }> = {
  harness: { now: 'выполняет', past: 'выполнил', noun: ['действие', 'действия', 'действий'] },
  edit: { now: 'редактирует', past: 'отредактировал', noun: ['файл', 'файла', 'файлов'] },
  shell: { now: 'выполняет', past: 'выполнил', noun: ['команду', 'команды', 'команд'] },
  agent: { now: 'запускает', past: 'запустил', noun: ['субагента', 'субагента', 'субагентов'] },
  mcp: { now: 'делает', past: 'сделал', noun: ['вызов MCP', 'вызова MCP', 'вызовов MCP'] },
  read: { now: 'читает', past: 'прочитал', noun: ['файл', 'файла', 'файлов'] },
  search: { now: 'делает', past: 'сделал', noun: ['поиск', 'поиска', 'поисков'] },
  web: { now: 'выполняет', past: 'выполнил', noun: ['поиск в интернете', 'поиска в интернете', 'поисков в интернете'] },
  other: { now: 'использует', past: 'использовал', noun: ['инструмент', 'инструмента', 'инструментов'] },
}


export const shellOnly = (msgs: Message[]) => msgs.length > 0 && msgs.every((m) => m.tool && commandTool(m.tool))

const PRIVATE = /(?:password|passwd|passphrase|token|secret|credential|authorization|cookie|api[-_]?key|private[-_]?key|session[-_]?key)/i


export function safeToolInput(input: unknown, pretty = false): string {
  return typeof input === 'string' ? safeToolText(input) : JSON.stringify(input ?? {}, (key, value: unknown) =>
    PRIVATE.test(key) ? '[скрыто]' : typeof value === 'string' ? safeToolText(value) : value, pretty ? 2 : undefined) ?? ''
}

export function webQuery(input: unknown) {
  const data = obj(input)
  const parts = typeof input === 'string' ? input : data.query ?? data.q ?? data.search_query ?? data.queries
  return (Array.isArray(parts) ? parts.slice(0, 3) : [parts])
    .map(item => typeof item === 'string' ? item : obj(item).q ?? obj(item).query)
    .filter((text): text is string => typeof text === 'string' && !!text.trim())
    .map(text => safeToolText(text).trim()).join(' · ').slice(0, 260)
}

export function shellCommand(input: unknown): string {
  const { command, cmd } = obj(input)
  const raw = command ?? cmd ?? input
  return typeof raw === 'string' ? safeToolText(raw) : ''
}

export function shellPreview(input: unknown, compactPaths = false): string {
  let first = shellCommand(input).trim().split(/\r?\n/, 1)[0].replace(/\s+/g, ' ')
  // Mask before clipping. The preview needs the executable and filenames, not machine-specific directories.
  if (compactPaths) first = first.replace(/(["'])(?:[a-z]:[\\/]|\/|\\\\).*?\1|(?:[a-z]:[\\/]|\\\\|(?<![\w:/])\/)[^\s"'|;&]+/gi,
    path => path.replace(/["']/g, '').split(/[\\/]/).at(-1) || '…')
  return first.length > 100 ? first.slice(0, 99) + '…' : first
}

const SHELL_FRAME = /^Command: ([^\r\n]+)\r?\nDirectory: ([^\r\n]+)\r?\nOutput: ?([\s\S]*?)\r?\nError: ?([\s\S]*?)\r?\nExit Code: (-?\d+|\(none\))\r?\nSignal: ([^\r\n]+)\r?\nProcess Group PGID: [^\r\n]+\s*$/

// Only git diff with explicit difference reporting gives exit 1 this
// meaning. Keep the actual process code, including on historical calls.
function gitDifference(command: unknown, output: string, stderr?: unknown): boolean {
  if (typeof command !== 'string' || command.length > 16384 || /[\r\n\x60^]|\$\(/.test(command)) return false
  if (typeof stderr === 'string' && stderr.split(/\r?\n/).some(line =>
    line.trim() && !/^(?:\(none\)|warning:)/i.test(line))) return false
  if (/^[ \t]*(?:fatal:|error:|usage:\s*git|git:\s|ошибка:|permission denied|access denied|no such file or directory)/im.test(output)) return false
  const flat = command.replace(/"[^"]*"|'[^']*'/g, quoted => quoted.slice(1, -1).replace(/[\s&;|<>]/g, '_'))
  const parts = flat.split('&&').map(part => part.trim())
  if (parts.some(part => !part || /[&;|<>"']/.test(part))) return false
  const diff = /^(?:\S*[\\/])?git(?:\.exe)?\s+(?:(?:-C\s+\S+|--no-pager|--(?:git-dir|work-tree)=\S+)\s+)*diff(?:\s+|$)/i
  // An unrelated failing command, pipeline or trailing action owns its own
  // exit code. Accept only simple diff listings and their separators.
  for (const [index, part] of parts.entries()) {
    const last = index === parts.length - 1
    if (!last && /^echo(?:\s|$)/i.test(part)) continue
    if (!diff.test(part)) return false
    const args = part.replace(diff, '').split(/\s+/)
    const separator = args.indexOf('--')
    const flags = separator < 0 ? args : args.slice(0, separator)
    if (flags.some(arg => ['--check', '--no-exit-code', '--no-quiet', '--ext-diff'].includes(arg))) return false
    if (last) return flags.some(arg => ['--no-index', '--exit-code', '--quiet'].includes(arg))
  }
  return false
}

export function backgroundDifference(shell: BackgroundShell) {
  return shell.exitCode === 1 && ['completed', 'exited', 'failed'].includes(shell.state) &&
    gitDifference(shell.command, shell.tail ?? '')
}

export function backgroundStatus(shell: BackgroundShell) {
  if (['cancelled', 'canceled', 'killed'].includes(shell.state)) return 'stopped'
  if (shell.state === 'lost') return 'unknown'
  if (backgroundDifference(shell)) return 'difference'
  if (shell.state === 'failed' || shell.exitCode != null && shell.exitCode !== 0) return 'error'
  if (shell.state === 'running') return 'running'
  const notice = shellResultNotice(shell)
  if (notice) return notice.status
  return shell.state === 'completed' || shell.state === 'exited' && shell.exitCode === 0 ? 'ok' : 'unknown'
}

// A literal, read-only log probe. Its exit code describes findstr, not the command writing that log.
const LOG_PROBE = /^(?:ping(?:\.exe)? -n \d{1,4} 127\.0\.0\.1 *> *nul *& *)?findstr(?:\.exe)? +\/c:"BUILD SUCCESS" +\/c:"BUILD FAILURE" +(?:"[a-z]:[\\/][\p{L}\d_ .()\\/-]+\.(?:log|txt)"|[a-z]:[\\/][\p{L}\d_.\\/-]+\.(?:log|txt))$/iu

// A leading dir prints bare names even when the subsequent filter finds nothing.
function emptyDirectorySearch(command: string, stdout: string) {
  const parts = command.trim().split(/\s+&&\s+/)
  const search = /^dir +\/s +\/b +\/a +("[a-z]:\\[\p{L}\d_.() \\/-]+") *\| *findstr(?:\.exe)? +\/i +"[\w -]+"$/iu.exec(parts.at(-1)!)
  if (!search) return false
  const output = stdout.trim()
  if (parts.length === 1) return !output || output === '(empty)'
  return parts.length === 2 && /^dir +\/b +\/a +/i.test(parts[0]) &&
    parts[0].replace(/^dir +\/b +\/a +/i, '') === search[1] && /^[\w.-]+(?:\r?\n[\w.-]+)*$/.test(output)
}

/** Use provider metadata or the confirmed shell wrapper, never a line in ordinary stdout. */
export function shellDetails(tool: ToolCall, view: 'summary' | 'full' = 'full'): { output: string; status: ToolCall['status']; notice?: string; difference?: boolean; logPending?: boolean; noMatches?: boolean; exitCode?: number; durationMs?: number; directory?: string; stdout?: string; stderr?: string } {
  // Closed groups only show the result code. Format the body once its row opens.
  const full = view === 'full'
  if (tool.status === 'running' && tool.liveOutput) return { output: full ? safeToolText(tool.liveOutput) : '', status: 'running' }
  const raw = tool.output ?? ''
  const frame = raw.startsWith('Command: ') ? SHELL_FRAME.exec(raw) : null
  const input = obj(tool.input)
  const command = input.command ?? input.cmd ?? tool.input
  const confirmed = frame && typeof command === 'string' && frame[1].trim() === command.trim() ? frame : null
let structured: Record<string, unknown> = {}
  if (!confirmed && raw.startsWith('{') && raw.includes('shell_result')) {
    try {
      const data = obj(JSON.parse(raw))
      if (data.type === 'shell_result' && data.version === 1) structured = data
    } catch { /* ordinary tool output */ }
  }
  const code = tool.exitCode ?? (confirmed && confirmed[5] !== '(none)' ? Number(confirmed[5]) : structured.exitCode)
  const duration = typeof structured.durationMs === 'number' && Number.isFinite(structured.durationMs) && structured.durationMs >= 0
    ? structured.durationMs : tool.durationMs
  const exitCode = typeof code === 'number' && Number.isSafeInteger(code) ? code : undefined
  const durationMs = typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? duration : undefined
  const directory = confirmed?.[2] ?? structured.directory
  const stdout = confirmed?.[3] === '(none)' ? '' : confirmed?.[3] ?? structured.output
  const stderr = confirmed?.[4] ?? structured.error
  const separate = typeof stdout === 'string' && typeof stderr === 'string' && stderr !== '(none)' && !!stderr
  const result = confirmed ? [stdout, separate ? stderr : ''].filter(Boolean).join('\n')
    : typeof structured.output === 'string' ? [structured.output, separate ? stderr : ''].filter(Boolean).join('\n')
      : typeof structured.text === 'string' ? structured.text : raw
  const signal = confirmed?.[6] ?? structured.signal
  const searchExit = exitCode === 1 && tool.status === 'ok' && tool.name === 'run_shell_command' &&
    typeof command === 'string' && !tool.outputTruncated && !tool.unconfirmed &&
    confirmed?.[5] === '1' && signal === '(none)' && stderr === '(none)'
  const logPending = searchExit && LOG_PROBE.test(command.trim()) && !stdout
  const noMatches = searchExit && typeof stdout === 'string' && emptyDirectorySearch(command, stdout)
  const difference = exitCode === 1 && (tool.status === 'ok' || tool.status === 'error') &&
    (!signal || signal === '(none)') && !structured.timedOut && (!frame || !!confirmed) &&
    gitDifference(command, result, stderr)
  const notice = tool.status === 'ok' && typeof command === 'string'
    ? shellResultNotice({ command, state: 'completed', exitCode }) : null
  return {
    ...(notice && { notice: notice.text }),
    output: full ? safeToolText(result) : '', status: difference || logPending || noMatches ? 'ok' : tool.status === 'ok' && exitCode !== undefined && exitCode !== 0 ? 'error' : tool.status,
    ...(noMatches && { noMatches: true }),
    ...(logPending && { logPending: true }),
    ...(difference && { difference }),
    ...(exitCode !== undefined ? { exitCode } : {}), ...(durationMs !== undefined ? { durationMs } : {}),
    ...(full && typeof directory === 'string' && directory !== '(root)' ? { directory: safeToolText(directory) } : {}),
    ...(full && separate ? { stdout: safeToolText(stdout), stderr: safeToolText(stderr) } : {}),
  }
}

// A reservation conflict is a valid MCP response. Keep incomplete or
// unfamiliar replies visible, without guessing from a substring of stdout.
export function reservationOutcome(tool: ToolCall) {
  if (tool.status !== 'ok' || !tool.output || tool.outputTruncated ||
      !/^(?:mcp__harness__|harness\.)worktree_(?:claim|peers)$/i.test(tool.name)) return null
  try {
    const data = obj(JSON.parse(tool.output))
    if (/worktree_peers$/i.test(tool.name)) {
      return !data.error && data.ok !== false && (Array.isArray(data.peers) || Array.isArray(data.members)) ? 'quiet' : null
    }
    if (data.ok === false && data.kind === 'physical_collision' && typeof data.file === 'string') {
      return { reason: 'Файл уже занят · ' + safeToolText(data.file).slice(0, 360), code: 'PHYSICAL_COLLISION',
        hint: 'Дождитесь освобождения файла или продолжите в отдельном рабочем дереве. Список соседей показывает только вашу команду.' }
    }
    return data.ok === true && !data.error && (data.warnings == null ||
      Array.isArray(data.warnings) && !data.warnings.length) ? 'quiet' : null
  } catch { return null }
}

/** GigaCode may echo the whole request before the MCP error, including a large plan. */
export function mcpFailure(tool: ToolCall): { reason: string; status?: number; code?: string; hint?: string } | null {
  if (tool.status === 'ok' && harnessMethod(tool) === 'worker_done' && tool.output && !tool.outputTruncated && !tool.unconfirmed) {
    try {
      const result = obj(JSON.parse(tool.output))
      if (result.accepted === false && result.status === 'failed') {
        return { reason: typeof result.reason === 'string' && result.reason.trim()
          ? safeToolText(result.reason).slice(0, 900) : 'Ревью завершилось с ошибкой.' }
      }
    } catch { return null }
  }
  const reservation = reservationOutcome(tool)
  if (reservation && reservation !== 'quiet') return reservation
  if (tool.status !== 'error' || !tool.output) return null
  const harness = /^(?:mcp__harness__|harness\.)([\w-]+)$/i.exec(tool.name)?.[1]
  if (!harness && mcpParts(tool.name).join('.') !== 'onework.sbertrack_getIssue') return null
  const name = harness || 'sbertrack_getIssue'
  const prefix = "MCP tool '" + name + "' reported tool error for function call: "
  if (!tool.output.startsWith(prefix)) return null
  const separator = ' with response: '
  const split = tool.output.lastIndexOf(separator + '[')
  if (split < prefix.length) return null
  try {
    const call = JSON.parse(tool.output.slice(prefix.length, split))
    const result = JSON.parse(tool.output.slice(split + separator.length))
    const response = Array.isArray(result) && result.length === 1 ? result[0]?.functionResponse : null
    if (response?.name !== name || call?.name !== name) return null
    const reason = response.response?.error
    if (harness) {
      if (reason?.isError !== true || reason.content?.[0]?.type !== 'text') return null
      const error = JSON.parse(reason.content[0].text)
      if (typeof error?.error !== 'string' || !error.error.trim() || typeof error.code !== 'string' ||
          !/^[A-Z][A-Z_]{1,60}$/.test(error.code) || error.tool && error.tool !== name) return null
      return { reason: safeToolText(error.error).slice(0, 900), code: error.code,
        ...(typeof error.hint === 'string' && error.hint.trim() && { hint: safeToolText(error.hint).slice(0, 650) }) }
    }
    if (call.args?.key !== obj(tool.input).key) return null
    if (typeof reason !== 'string' || !reason.trim()) return null
    const missing = /^Issue ([\w.-]+) not found \(404\)$/.exec(reason)
    return missing && missing[1] === call.args?.key
      ? { reason: `Задача ${missing[1]} не найдена`, status: 404 } : { reason: safeToolText(reason) }
  } catch { return null }
}

export function stoppedToolDetails(messages: Message[], notice: Pick<Message, 'sessionId' | 'turn' | 'stoppedToolMessageId'>,
  describe?: (m: Message) => { title: string; description: string } | undefined) {
  const { sessionId, turn, stoppedToolMessageId: messageId } = notice
  const errors = messages.filter(m => m.sessionId === sessionId && m.turn === turn && m.kind === 'tool' && m.tool?.status === 'error')
  // Old sessions did not record which parallel call completed last.
  const message = messageId === undefined && errors.length === 1 ? errors[0] : errors.find(m => m.id === messageId)
  if (!message?.tool) return !messageId && errors.length > 1
    ? 'В этом ходе было несколько ошибок. Какая из них остановила работу, не записано.'
    : 'В истории нет подробностей этой ошибки.'
  const diagnostic = describe?.(message)
  if (diagnostic) return diagnostic.title + '\n' + diagnostic.description
  const tool = message.tool
  const failure = mcpFailure(tool)
  const shell = commandTool(tool) ? shellDetails(tool) : null
  const code = shell?.exitCode ?? tool.exitCode
  const label = [safeToolText(harnessMethod(tool) || tool.name), failure?.code, code != null && 'код ' + code].filter(Boolean).join(' · ')
  const output = tool.output?.includes('reported tool error for function call:') ? '' : tool.output
  const reason = failure?.reason || shell?.stderr || shell?.output || safeToolText(output || '').trim()
  return [label, reason || 'Инструмент не сообщил причину ошибки.', failure?.hint].filter(Boolean).join('\n')
}

/** Older transcripts use the harness's synthetic end-of-turn result for unacknowledged calls. */
export const missingToolResult = (tool: ToolCall, live: boolean) =>
  !!tool.unconfirmed || (!live && tool.status === 'running') || (tool.status === 'error' && tool.output === 'Ход закончился без результата этого вызова.')

/** The requested destination is useful for reconciliation, never proof that the file changed. */
export function missingEditTarget(tool: ToolCall, live: boolean) {
  if (toolKind(tool.name) !== 'edit' || !missingToolResult(tool, live)) return null
  const input = obj(tool.input)
  const paths = [input.absolute_path, input.file_path, input.path, input.notebook_path].filter(p => p != null)
  const first = paths[0]
  if (typeof first !== 'string' || !first.trim() || first.length > 2048 || paths.some(p => p !== first) ||
      /[\r\n\u0000\u202a-\u202e\u2066-\u2069]/u.test(first)) return null
  return safeToolText(first)
}

// A growing run revisits previous receipts. Cache only the resulting state, never parsed logs.
const commandStatus = new WeakMap<ToolCall, Pick<ToolCall, 'name' | 'status' | 'input' | 'output' | 'exitCode' | 'outputTruncated' | 'unconfirmed'> & {
  result: ToolCall['status'] | 'unknown'
}>()
export function toolStatus(tool: ToolCall): ToolCall['status'] | 'unknown' {
  const kind = toolKind(tool)
  if (kind === 'shell') {
    const { name, status, input, output, exitCode, outputTruncated, unconfirmed } = tool
    if (status === 'running' || status === 'skipped') return status
    const hit = commandStatus.get(tool)
    if (hit && hit.name === name && hit.status === status && hit.input === input && hit.output === output &&
        hit.exitCode === exitCode && hit.outputTruncated === outputTruncated && hit.unconfirmed === unconfirmed) return hit.result
    const detail = shellDetails(tool, 'summary')
    const result = detail.notice ? 'unknown' : detail.status
    commandStatus.set(tool, { name, status, input, output, exitCode, outputTruncated, unconfirmed, result })
    return result
  }
  if (tool.status === 'ok' && skillKind(tool) && skillIssue(tool) === 'error') return 'error'
  if (kind === 'mcp' && (/worktree_claim$/i.test(tool.name) || harnessMethod(tool) === 'worker_done') && mcpFailure(tool)) return 'error'
  if (kind === 'edit' && tool.status === 'ok' && tool.exitCode != null && tool.exitCode !== 0) return 'error'
  return tool.status
}

// Only an explicit no-op from Harness can explain this operation. Historical
// access denials and other MCP failures retain their original status.
export function keepNotice(tool: ToolCall): string | null {
  if (tool.status !== 'ok' || !tool.output || tool.outputTruncated ||
      !/^(?:mcp__harness__|harness\.)workspace_ops$/i.test(tool.name)) return null
  const input = obj(tool.input)
  if (input.action !== 'keep' || (input.zone ?? 'workspace') !== 'workspace') return null
  try {
    const data = obj(JSON.parse(tool.output))
    return data.kept === false && data.reason === 'not_temporary' && typeof data.hint === 'string' ? safeToolText(data.hint) : null
  } catch { return null }
}

export function toolFileKey(path: string, cwd: string) {
  const absolute = (p: string) => /^(?:[a-z]:)?[\\/]/i.test(p)
  const full = cwd && !absolute(path) ? `${cwd}/${path}` : path
  const parts: string[] = []
  for (const part of full.replaceAll('\\', '/').split('/')) {
    if (part === '..' && parts.length > 1 && parts.at(-1) !== '..') parts.pop()
    else if (part !== '.') parts.push(part)
  }
  const value = parts.join('/')
  return /^[a-z]:|^\/\//i.test(value) ? value.toLowerCase() : value
}

function toolFiles(input: unknown) {
  const data = obj(input)
  const list = data.paths ?? data.file_paths ?? data.absolute_paths ?? data.files
  return [pathOf(input), ...(Array.isArray(list) ? list.map((file) => typeof file === 'string' ? file : pathOf(file)) : [])]
    .filter((file): file is string => !!file)
}

// Group explicit workspace writes by file without qualifying them as native editor events.
function summaryKind(t: ToolCall, normal: boolean): RunKind {
  const kind = toolKind(t)
  if (kind !== 'mcp') return kind
  const method = harnessMethod(t)
  if (method === 'workspace_ops' && pathOf(t.input)) {
    const action = obj(t.input).action
    if (action === 'write' || action === 'replace') return 'edit'
  }
  // The detailed view counts MCP calls, including the local orchestration server.
  return normal && method && method !== 'mcp_call' && method !== 'mcp_enable' ? 'harness' : kind
}

function toolGroups(msgs: Message[], cwd: string, normal = false) {
  const count = new Map<RunKind, Set<string>>()
  for (const m of msgs) {
    if (!m.tool) continue
    const k = summaryKind(m.tool, normal)
    const files = k === 'edit' || k === 'read' ? toolFiles(m.tool.input) : []
    const group = !files.length && (k === 'edit' || k === 'read') ? 'other' : k
    const bucket = count.get(group) ?? new Set<string>()
    if (files.length) for (const file of files) bucket.add(toolFileKey(file, cwd))
    else bucket.add(m.id)
    count.set(group, bucket)
  }
  return count
}

function joinSummary(parts: string[], countsOnly = false) {
  const text = countsOnly ? parts.join(' · ') : parts.length > 1 ? `${parts.slice(0, -1).join(', ')} и ${parts[parts.length - 1]}` : parts[0] ?? ''
  return text.charAt(0).toUpperCase() + text.slice(1)
}

export function toolRunSummary(msgs: Message[], running: boolean, cwd = '', countsOnly = false): string {
  const count = toolGroups(msgs, cwd)
  const order: RunKind[] = countsOnly ? ['web', 'shell', 'read', 'edit', 'mcp', 'search', 'agent', 'other'] : Object.keys(WORDS) as RunKind[]
  const parts = order.filter((k) => count.has(k)).map((k) => {
    const n = count.get(k)!.size
    if (countsOnly) return k === 'mcp' ? `${n} ${plural(n, WORDS[k].noun)}` : runPhrase(k, n, false, true)
    return `${running ? WORDS[k].now : WORDS[k].past} ${n} ${plural(n, WORDS[k].noun)}`
  })
  return joinSummary(parts, countsOnly)
}

const SERVER_NAMES: Record<string, string> = { onework: 'onework', github: 'GitHub', gitlab: 'GitLab', context7: 'Context7' }
const serverName = (s: string) => Object.hasOwn(SERVER_NAMES, s.toLowerCase()) ? SERVER_NAMES[s.toLowerCase()] : s.charAt(0).toUpperCase() + s.slice(1)

/** mcp__playwright__browser_click → Playwright / browser_click; harness.worker_start → Harness / worker_start */
export function mcpParts(name: string): [string, string] {
  const m = /^mcp__(.+?)__(.+)$/.exec(name) ?? /^([\w-]+)\.([\w-]+)$/.exec(name)
  return m ? [serverName(m[1]), m[2]] : ['', name]
}

// Old transcripts carry only the name. Never hide a call on conflicting identities.
export function harnessMethod(tool: Pick<ToolCall, 'name' | 'mcpCall' | 'mcpIdentityConflict'>): string {
  if (tool.mcpIdentityConflict) return ''
  const method = harnessDisplayMethod(tool.mcpCall || tool.name)
  return tool.mcpCall && tool.name !== 'tool' && harnessDisplayMethod(tool.name) !== method ? '' : method
}

// workflow_skill delivers instructions or proposes a native call. A receipt on
// the user turn cannot identify a particular call or prove the method was used.
export function skillKind(t: ToolCall) {
  if (t.execution || t.mcpIdentityConflict || t.bgShell || t.subSessionId) return
  if (harnessMethod(t) === 'workflow_skill' ||
      t.name === 'workflow_skill' && (!t.mcpCall || harnessDisplayMethod(t.mcpCall) === 'workflow_skill')) return 'delivery'
  if (!t.mcpCall && /^(skill|activate_skill|use_skill)$/i.test(t.name)) return 'native'
}

export function skillName(t: ToolCall) {
  if (t.inputDeferred) return ''
  const input = obj(t.input)
  const name = input.skill ?? input.name
  return typeof name === 'string' && /^[a-z0-9][\w.-]{0,79}(?::[a-z0-9][\w.-]{0,79})?$/i.test(name) ? name : ''
}

// Avoid re-parsing pages of instructions on every streaming update.
const quietSkillOutput = new WeakMap<ToolCall, string>()

// A completed transport can still carry an explicit refusal.
export function skillIssue(t: ToolCall) {
  if (t.exitCode != null && t.exitCode !== 0) return 'error'
  if (!t.output?.trimStart().startsWith('{') || quietSkillOutput.get(t) === t.output) return
  try {
    const result = obj(JSON.parse(t.output))
    if (result.available === false || result.ok === false || result.success === false || result.isError || result.error) return 'error'
    if (result.warning || result.warnings && (!Array.isArray(result.warnings) || result.warnings.length)) return 'warning'
    quietSkillOutput.set(t, t.output)
  } catch { return 'unknown' }
}

const workspaceActions = new Map([
  ['write', 'Запись файла'], ['replace', 'Правка файла'], ['mkdir', 'Создание папки'], ['remove', 'Удаление файла'],
  ['copy', 'Копирование файла'], ['artifact_copy', 'Копирование результата'], ['export', 'Экспорт файла'],
  ['zip_extract', 'Распаковка архива'], ['keep', 'Сохранение файла'], ['save_result', 'Сохранение результата'],
  ['check_start', 'Запуск проверки'], ['check_wait', 'Результат проверки'], ['check_status', 'Состояние проверки'],
  ['verify_files', 'Проверка файлов'], ['request_output', 'Выбор папки результатов'],
])
const harnessActions = new Map([
  ['worker_inspect', 'Проверка состояния исполнителя'], ['worker_done', 'Отчёт исполнителя'],
  ['worker_retry', 'Повторный запуск исполнителя'], ['worker_stop', 'Остановка исполнителя'],
  ['submit_plan', 'Передача плана'], ['revise_plan', 'Уточнение плана'], ['retry_plan_nodes', 'Повтор шагов плана'],
  ['task_create', 'Создание задачи'], ['task_update', 'Обновление задачи'], ['set_test_policy', 'Настройка проверок'],
  ['assess_work', 'Оценка задачи'], ['worktree_claim', 'Резервирование файлов'], ['worktree_peers', 'Проверка резервов'],
  ['mcp_call', 'Обращение к интеграции'], ['mcp_enable', 'Подключение интеграции'], ['workflow_skill', 'Загрузка навыка'],
  ['workflow_procedure', 'Выбор процедуры'], ['workflow_read_source', 'Чтение источника'], ['workflow_prepare', 'Подготовка работы'],
  ['workflow_begin_verify', 'Начало проверки'], ['workflow_verify', 'Проверка результата'], ['workflow_verify_report', 'Отчёт о проверке'],
])

export function harnessActionLabel(method: string, input?: unknown) {
  if (method === 'workspace_ops') return workspaceActions.get(String(obj(input).action)) ?? 'Работа с файлами'
  return harnessActions.get(method) ?? 'Действие агента'
}

const finished: Record<RunKind, [string, string]> = {
  harness: ['выполнено', 'выполнено'],
  edit: ['изменён', 'изменено'], read: ['прочитан', 'прочитано'],
  shell: ['выполнена', 'выполнено'], mcp: ['использована', 'использовано'],
  agent: ['запущен', 'запущено'], search: ['выполнен', 'выполнено'],
  web: ['выполнен', 'выполнено'], other: ['использован', 'использовано'],
}

function runPhrase(kind: RunKind, n: number, active: boolean, neutral: boolean) {
  const [one, many] = finished[kind]
  const verb = active ? kind === 'mcp' ? 'использует' : WORDS[kind].now : plural(n, [one, many, many])
  const action = active && !neutral
  const noun = kind === 'shell' ? plural(n, [action ? 'команду' : 'команда', 'команды', 'команд'])
    : kind === 'mcp' ? plural(n, [action ? 'интеграцию' : 'интеграция', 'интеграции', 'интеграций'])
      : kind === 'agent' && !action ? plural(n, ['субагент', 'субагента', 'субагентов'])
        : plural(n, WORDS[kind].noun)
  if (neutral && (kind === 'edit' || kind === 'read')) {
    return `${kind === 'edit' ? 'правка' : 'чтение'} ${n} ${plural(n, ['файла', 'файлов', 'файлов'])}`
  }
  return (neutral ? '' : verb + ' ') + n + ' ' + noun
}

function runPreview(tool: ToolCall | undefined) {
  if (!tool || tool.mcpIdentityConflict) return ''
  const kind = toolKind(tool)
  if (kind === 'shell') return shellPreview(tool.bgShell?.command ?? tool.input ?? tool.displayInput, true)
  if (kind !== 'mcp') return ''
  const [server, method] = mcpParts(tool.mcpCall || tool.name)
  if (!server || server.toLowerCase() === 'harness' || ![server, method].every(part => /^[\w.-]+$/.test(part))) return ''
  return safeToolText(server + ' / ' + method).slice(0, 100)
}

// Display evidence belongs to this transcript projection only. Never alter the stored receipt.
export const toolResolution = Symbol('toolResolution')
export type ToolStepMessage = Message & { [toolResolution]?: 'planAccepted' | 'planLater' | 'planChecked' | 'answered' | 'open' }

/** The last visible group stays in the present tense between calls. No output is used as a preview. */
export function toolRunHeader(msgs: ToolStepMessage[], live: boolean, growing: boolean, cwd = '') {
  const groups = toolGroups(msgs, cwd, true)
  const neutral = new Set<RunKind>()
  const pendingShells: BackgroundShell[] = []
  let liveCalls = 0, failed = 0, uncertain = 0, skipped = 0, cancelled = 0
  let current: ToolCall | undefined, last: ToolCall | undefined
  for (const { tool, [toolResolution]: resolution } of msgs) {
    if (!tool) continue
    last = tool
    const bg = tool.bgShell
    if (bg) {
      const state = backgroundStatus(bg)
      if (state === 'running') pendingShells.push(bg)
      else if (state === 'stopped') cancelled++
      else if (state === 'error') { failed++; continue }
      else if (state === 'unknown') uncertain++
      else continue
    } else if (missingToolResult(tool, live)) uncertain++
    else if (tool.status === 'skipped') skipped++
    else if (tool.status === 'running') { liveCalls++; current = tool; continue }
    else {
      const state = toolStatus(tool)
      if (state === 'unknown') uncertain++
      else if (state === 'error') {
        if (!resolution) failed++
        if (toolKind(tool) === 'shell') continue
      } else continue
    }
    neutral.add(summaryKind(tool, true))
  }
  const kind = groups.size === 1 ? groups.keys().next().value : undefined
  const active = growing || liveCalls > 0
  const summary = joinSummary([...groups].map(([key, ids]) => runPhrase(key, ids.size, active, neutral.has(key))))
  const counts = groups.size > 1 ? [...groups].map(([key, ids]) => ({ key, count: ids.size })) : []
  const compact = counts.map(({ key, count }) => runPhrase(key, count, false, true)).join(' · ')
  const preview = runPreview(current ?? (active || kind === 'shell' ? last : undefined))
  return { kind, summary, compact, counts, preview, liveCalls, failed, uncertain, skipped, cancelled, pendingShells }
}

/** Icon and one human line for a step: «Прочитано routes.js», «Изменено x.ts +3 −1», the command, «Поиск *.ts», «Playwright / click». */

// ---------- images a run read or produced ----------

const IMAGE = /(?:[A-Za-z]:)?[^\s"'`<>|*?]*\.(?:png|jpe?g|gif|webp|svg)\b/gi

/** Preview file arguments and screenshot results, not filenames mentioned in logs or search hits. */
export function runImages(msgs: Message[]): string[] {
  const found = new Set<string>()
  for (const m of msgs) {
    if (!m.tool) continue
    const { name, input, output, status } = m.tool
    if (status !== 'ok' || toolKind(name) === 'search') continue
    for (const [key, value] of Object.entries(obj(input))) {
      if (typeof value !== 'string' || !/^(?:file(?:_?path|name)?|path|image(?:_?path)?|output(?:_?path)?)$/i.test(key)) continue
      const file = value.trim()
      if (!file.includes('://') && !/[\r\n]/.test(file) && /\.(?:png|jpe?g|gif|webp|svg)$/i.test(file)) found.add(file)
    }
    if (output && /(?:shot|capture|image)/i.test(name)) {
      for (const file of safeToolText(output).match(IMAGE) ?? []) if (!file.includes('://')) found.add(file)
    }
  }
  return [...found].slice(0, 6)
}

/** «Model: … · MCP: harness ✓, java-lsp ✗ (timeout)» or «MCP: …»: the CLI's MCP status line. */
export const isMcpStatus = (text: string) => /(^|·\s*)MCP:\s*\S/.test(text.trim()) && !text.includes('\n')

/** Older transcripts have no systemInfo tag. Match only the original startup-note formats. */
export function isChatTechnicalNote(m: Pick<Message, 'kind' | 'text' | 'systemInfo'>) {
  if (m.kind !== 'system' || m.systemInfo === 'auto-permission') return false
  return !!m.systemInfo || isMcpStatus(m.text) || /^Модель: [\w./:-]+$/u.test(m.text) ||
    /^Коммит [a-f0-9]{12} подтверждён в [\w.-]+\/[\w./-]+\. Проверка после коммита вернула код \d+\.$/u.test(m.text) ||
    /^Git подтвердил локальный коммит [a-f0-9]{12}\. Рабочее дерево чистое\. Повторный запуск не потребовался\.$/u.test(m.text) ||
    /^План:\r?\n(?:✓ [^\r\n]+(?:\r?\n✓ [^\r\n]+)*)?$/u.test(m.text) ||
    /^WorkRun [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\. (?:Сначала нужна проверка цели и репозитория|Задание явно охватывает несколько зарегистрированных репозиториев)\.$/iu.test(m.text)
}

/** The MCP servers of a status line: name, ok, reason. */
export function mcpServers(text: string): { name: string; ok: boolean; reason: string | null }[] {
  const seg = text.split('·').map((x) => x.trim()).find((x) => x.startsWith('MCP:'))
  if (!seg) return []
  return seg.slice(4).split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const bad = /✗|×|fail/i.test(x)
    const reason = /\((.+)\)\s*$/.exec(x)?.[1] ?? null
    return { name: x.replace(/\s*\(.+\)\s*$/, '').replace(/\s*[✓✔✗×]\s*$/, '').trim(), ok: !bad, reason }
  })
}


// A chat in the projects folder works in several repositories at once and makes its worktrees itself (often only after
// the analysis): which of them it edits and which it only reads, from its tool calls — for the changes panel.
export interface Root { path: string; name: string; branch?: string | null }

// absolute paths in a shell command: `git -C C:\…\repo show …`, `cd /home/…/repo && …`
const SHELL_PATHS = /(?:^|[\s"'=])([A-Za-z]:[\\/][^\s"'`&|;<>]*|\/[^\s"'`&|;<>]+)/g

const normPath = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() // as lib/format (no imports here)

/** The projects among `roots` (worktrees and repositories; the deepest one wins) that the calls touched: edited and only seen. */
export function touchedRoots(msgs: Message[], roots: Root[], cwds?: Map<string, string>): { edited: Root[]; seen: Root[]; outside: number } {
  const sorted = roots.map((r) => ({ r, n: normPath(r.path) })).sort((a, b) => b.n.length - a.n.length)
  const rootOf = (p: string) => {
    const n = normPath(p)
    return sorted.find((x) => n === x.n || n.startsWith(`${x.n}/`))?.r
  }
  const edited = new Map<string, Root>()
  const seen = new Map<string, Root>()
  let outside = 0 // edits in no known project (a worktree made a moment ago)
  for (const m of msgs) {
    const t = m.tool
    if (m.kind !== 'tool' || !t) continue
    const kind = toolKind(t)
    const input = obj(t.input)
    const paths = kind === 'shell'
      ? [...String(input.command ?? '').matchAll(SHELL_PATHS)].map((x) => x[1])
      : [pathOf(t.input), typeof input.dir_path === 'string' ? input.dir_path : null].filter((p): p is string => !!p)
    const into = kind === 'edit' && t.status !== 'error' ? edited : seen // a refused edit changed nothing
    for (const p of paths) {
      const cwd = cwds?.get(m.sessionId)
      const r = rootOf(cwd && !/^(?:[A-Za-z]:|[\\/])/.test(p) ? `${cwd}/${p}` : p)
      if (r) into.set(r.path, r)
      else if (into === edited) outside++
    }
  }
  for (const k of edited.keys()) seen.delete(k)
  return { edited: [...edited.values()], seen: [...seen.values()], outside }
}

/**
 * GigaCode's built-in agent with run_in_background answers at once: «Background agent launched successfully. task_id: X
 * … output_file: <path>.jsonl …» — the run itself goes on outside this stream. → { taskId, outputFile } or null.
 */
export function backgroundRun(output: string | null | undefined): { taskId: string | null; outputFile: string | null } | null {
  const text = String(output ?? '')
  if (!/^\s*Background agent launched successfully/i.test(text)) return null
  return {
    taskId: /task_id:\s*([\w.-]+)/.exec(text)?.[1] ?? null,
    outputFile: /output_file:\s*(\S+?\.jsonl)/i.exec(text)?.[1] ?? null,
  }
}

/** GigaCode's built-in `agent`/`fork` tool (a Task-style tool in another CLI): a sub-agent run inside this call. Harness's own
 *  managed calls carry their child chat in the receipt. */
export function isSubagentTool(tool: ToolCall) {
  const input = (tool.input ?? {}) as Record<string, unknown>
  // by name first: ACP sends the arguments late (or never), and a call must not switch from a step line to a card midway
  return /^(agent|fork|task)$/i.test(tool.name) || /^(mcp__harness__|harness\.)(agent|worker_run)$/.test(tool.name) || typeof input.subagent_type === 'string'
}
