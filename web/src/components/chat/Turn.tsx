import { admissionLabel } from '../../lib/admission'
import { memo, useContext, useMemo, useRef, useState } from 'react'
import { ChevronRight, CircleHelp, ClipboardCopy, Ellipsis, ExternalLink, FileText, FolderOpen, GitCompare, LoaderCircle, ShieldAlert, SquareTerminal, TriangleAlert, Wrench } from 'lucide-react'
import { StopSessionButton } from '../../lib/sessionActions'
import { openChatFile, openChatFileDiff, openRecordedFileDiff } from '../../lib/git'
import { toast, useFeature, useStore } from '../../store'
import { openFile, REVEAL } from '../WorktreeMenu'
import { basename, fullTime, normPath, plural } from '../../lib/format'
import { fileEdit, toPerson } from '../../lib/toolcall'
import { useElapsed } from '../../lib/live'
import { backgroundActivity, backgroundActivityRunning } from '../../lib/overview'
import { dur } from '../../lib/sessionState'
import type { DiffLine } from '../../lib/diff'
import type { Message, Session } from '../../types'
import { DiffLines } from '../DiffLines'
import { Disclosure, IconButton, Menu, type MenuItem } from '../ui'
import { isSubagentTool } from './SubagentCard'
import { BackgroundShellStep, ChatModeContext, type ChatMode, longDur, OperationStatus, RunImages, StepList, ToolStep } from './ToolSteps'
import { isChatTechnicalNote, missingToolResult, safeToolText, shellOnly, shellPreview, toolFileKey, toolKind, toolRunSummary, toolStatus } from '../../lib/toolRun'
import { compactionModelNote, isContextCompacting, type quietCompactionTurns } from './contextCompaction'

/** What the transcript renders: messages, runs of tool calls folded into one line, turn headers and footers, «НОВОЕ». */
export type Item =
  | { kind: 'msg'; key: string; m: Message; until?: number | null; count?: number } // until: when a thought ended; count: a repeated ⚠
  | { kind: 'technical'; key: string; msgs: Message[] }
  | { kind: 'thoughts'; key: string; msgs: Message[]; until: number | null }
  | { kind: 'tools'; key: string; msgs: Message[] }
  | { kind: 'head'; key: string; start: number; end: number | null }
  | { kind: 'files'; key: string; msgs: Message[] }
  | { kind: 'new'; key: string }
  | { kind: 'compacted'; key: string }

const isGroupable = (m: Message) => m.kind === 'tool' && !!m.tool && !isSubagentTool(m.tool) && !toPerson(m.tool)
  && !/^(?:mcp__harness__|harness\.)?send_message$/i.test(m.tool.name)

// Keep actionable notices visible even when the provider tagged them as routine metadata.
const routineNote = (m: Message) => !m.outgoingMessage && isChatTechnicalNote(m) && !m.action && !m.link && !m.options?.length &&
  m.deliveryState !== 'unknown_delivery' && !/[⚠✗×]|ошибк|не подтвержд|неизвест|недоступ|fail(?:ed|ure)?|unknown|unavailable|timeout/i.test(m.text)

/**
 * Turns a page of the transcript into items. `runningTurn` is the turn still in progress (or null);
 * `newSince` puts «НОВОЕ» before the first agent message newer than the last time the chat was read.
 */
export function buildItems(messages: Message[], runningTurn: number | null, newSince: number | null, lastActivity = 0, quiet: ReturnType<typeof quietCompactionTurns> = new Map(), compression?: Session['compression'], mode: ChatMode = 'normal'): Item[] {
  const list = messages.filter(m => (mode !== 'normal' || !routineNote(m)) &&
    (m.kind !== 'assistant' || m.text.trim() || m.options?.length || m.link || m.action))
  const out: Item[] = []
  const turns = new Map<number, Message[]>()
  for (const message of list) {
    const turn = turns.get(message.turn)
    if (turn) turn.push(message)
    else turns.set(message.turn, [message])
  }
  let newDone = newSince === null
  const warnings = new Map<string, Extract<Item, { kind: 'msg' }>>() // the same ⚠ again: one line with ×N
  for (let i = 0; i < list.length; i++) {
    const m = list[i]
    const compact = quiet.get(m.turn)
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
    if (routineNote(m)) {
      const first = i
      while (list[i + 1]?.turn === m.turn && routineNote(list[i + 1])) i++
      out.push({ kind: 'technical', key: m.id, msgs: list.slice(first, i + 1) })
    } else if (isGroupable(m)) {
      // Only consecutive tool calls share a row. Provider thought events keep their place in the transcript.
      const start = i
      while (list[i + 1]?.turn === m.turn && isGroupable(list[i + 1])) i++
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
      if (compact?.request === m && !compact.hasOutcome && m.turn !== runningTurn
        && (m.deliveryState === 'completed' || (compression?.turn === m.turn && compression.state === 'completed'))) {
        out.push({ kind: 'compacted', key: `compacted-${m.id}` })
      }
    }
    const after = list[i + 1]
    const turnEnds = !after || after.turn !== list[i].turn
    if (turnEnds) {
      const turn = turns.get(list[i].turn)!
      if (turn.some((x) => x.kind === 'tool' && x.tool?.status === 'ok' && fileEdit(x.tool.input))) out.push({ kind: 'files', key: `files-${list[i].turn}`, msgs: turn })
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

export function TechnicalEvents({ msgs, diagnostic, reveal }: { msgs: Message[]; diagnostic: boolean; reveal?: string }) {
  const [open, setOpen] = useState(!!reveal)
  const [previous, setPrevious] = useState(reveal)
  if (previous !== reveal) { setPrevious(reveal); if (reveal) setOpen(true) }
  return <div data-mid={msgs[0].id}><Disclosure className="msg tool tool-run" open={open} onToggle={setOpen}
    chevron="end" summary={<><Wrench aria-hidden />Служебные события <span className="num muted">{msgs.length}</span></>}>
    {msgs.map((m) => <div key={m.id} data-mid={m.id} className="step-details">
      <span className="step-detail-meta">{fullTime(m.at)}{diagnostic && ` · ${m.systemInfo ?? m.kind} · ${m.id}`}</span>
      <pre tabIndex={0}>{safeToolText(m.text)}</pre>
    </div>)}
  </Disclosure></div>
}

/** «Работает 14 с» while the turn runs, «Работал 1 мин 20 с» after. */
function TurnHeadView({ start, end }: { start: number; end: number | null }) {
  const sec = useElapsed(start, end === null)
  return <div className="turn-head num">{end === null ? `Работает ${longDur(sec * 1000)}` : `Работал ${longDur(end - start)}`}</div>
}

// ---------- tool runs ----------

/** A collapsed group keeps every consecutive tool call accessible in its original order. */
function ToolRunView({ msgs, cwd, live, fresh, reveal }: { msgs: Message[]; cwd: string; live: boolean; fresh?: boolean; reveal?: { id: string } | null }) {
  const mode = useContext(ChatModeContext)
  const [open, setOpen] = useState(!!reveal || (mode !== 'normal' && msgs.length > 1) || mode === 'diagnostic')
  const [previous, setPrevious] = useState(reveal)
  if (reveal !== previous) { setPrevious(reveal); if (reveal) setOpen(true) }
  const connected = useStore((s) => s.conn === 'open')
  const { tools, pendingShells, foregroundLive, failed, uncertain, cancelled, summary } = useMemo(() => {
    const tools = msgs.filter((m) => m.tool)
    const shells = tools.flatMap((m) => m.tool?.bgShell ? [m.tool.bgShell] : [])
    const foreground = tools.filter((m) => !m.tool!.bgShell)
    return {
      tools, pendingShells: shells.filter((s) => s.state === 'running'),
      foregroundLive: live ? foreground.filter((m) => m.tool!.status === 'running') : [],
      failed: foreground.filter((m) => !missingToolResult(m.tool!, live) && toolStatus(m.tool!) === 'error').length +
        shells.filter((s) => s.state === 'failed' || (s.exitCode != null && s.exitCode !== 0)).length,
      uncertain: foreground.filter((m) => missingToolResult(m.tool!, live)).length + shells.filter((s) => s.state === 'lost').length,
      cancelled: shells.some((s) => ['killed', 'cancelled', 'canceled'].includes(s.state)),
      summary: toolRunSummary(tools, live, cwd, true),
    }
  }, [msgs, live, cwd])
  const now = Date.now()
  const verified = connected ? pendingShells.filter((s) => !s.goneAt && backgroundActivityRunning({ verifiedAt: s.verifiedAt ?? null }, now)).length : 0
  useElapsed(now, verified > 0)
  const liveCalls = connected ? foregroundLive.length : 0
  const doing = liveCalls ? toolRunSummary(foregroundLive, true, cwd) : verified ? 'Выполняется в фоне' : ''
  const active = verified + liveCalls
  const running = active > 0
  const unknown = uncertain + pendingShells.length - verified
  const commands = shellOnly(tools)
  const Icon = commands ? SquareTerminal : Wrench
  const preview = commands && shellPreview((foregroundLive[0] ?? tools.at(-1))?.tool?.input)
  const firstOpen = useRef(false)
  if (msgs.length === 1) firstOpen.current = open
  return (
    <div className="tool-run-wrap" data-mid={msgs[0].id} data-enter={fresh || undefined}>
      {msgs.length === 1 && msgs[0].tool?.bgShell ? <BackgroundShellStep message={msgs[0]} reveal={reveal?.id} /> : msgs.length === 1 ? <ToolStep m={msgs[0]} standalone live={live} open={open} onToggle={setOpen} /> : <Disclosure
        className="msg tool tool-run"
        open={open}
        onToggle={setOpen}
        chevron="end"
        summary={<>
          <Icon className="tool-st" data-s={running ? 'running' : undefined} aria-hidden />
          <span className="tool-run-overview">
            <span className="tool-run-text" data-live={running || undefined} title={doing || undefined}>
              {commands ? toolRunSummary(tools, running, cwd) : doing || summary}
            </span>
            {preview && <span className="tool-run-preview step-command">{preview}</span>}
          </span>
          <span className="step-meta">
            {verified > 0 && <OperationStatus state="running" label={`${verified} в фоне`} />}
            {liveCalls > 0 && <OperationStatus state="running" label={`В работе: ${liveCalls}`} />}
            {unknown > 0 && <OperationStatus state="unknown" label={`Итог неизвестен: ${unknown}`} />}
            {failed > 0 && <OperationStatus state="error" label={`${failed} ${plural(failed, 'ошибка', 'ошибки', 'ошибок')}`} />}
            {!running && !failed && !unknown && <OperationStatus state={cancelled ? 'stopped' : 'ok'} />}
          </span>
        </>}
      >
        {!commands && doing && <small className="tool-run-breakdown muted">{summary}</small>}
        <StepList msgs={msgs} live={live} firstOpen={firstOpen.current} reveal={reveal?.id} />
      </Disclosure>}
      <RunImages msgs={tools} cwd={cwd} />
    </div>
  )
}

// ---------- end of turn: changed files ----------

export const editLines = (lines: { kind: ' ' | '+' | '-'; text: string }[]): DiffLine[] =>
  lines.map((l) => ({ kind: l.kind === '+' ? 'add' : l.kind === '-' ? 'del' : 'ctx', text: safeToolText(l.text), old: null, new: null }))

/** «Изменено 2 файла +12 −3»: every file the turn's edit tools touched; each expands to its diff. */
function TurnFilesView({ msgs, cwd }: { msgs: Message[]; cwd: string }) {
  const [open, setOpen] = useState(false)
  const [limit, setLimit] = useState(8)
  const [query, setQuery] = useState('')
  const files = useMemo(() => {
    const map = new Map<string, { file: string; added: number; removed: number; lines: DiffLine[]; refs: { sessionId: string; messageId: string }[] }>()
    for (const m of msgs) {
      const e = m.kind === 'tool' && m.tool?.status === 'ok' ? fileEdit(m.tool.input) : null
      if (!e || SERVICE_FILE.test(e.file)) continue
      const key = toolFileKey(e.file, cwd)
      const cur = map.get(key) ?? { file: e.file, added: 0, removed: 0, lines: [], refs: [] }
      cur.refs.push({ sessionId: m.sessionId, messageId: m.id })
      cur.added += e.added
      cur.removed += e.removed
      for (const line of editLines(e.lines)) cur.lines.push(line)
      map.set(key, cur)
    }
    return [...map.values()].map((item) => [item.file, item] as const)
  }, [cwd, msgs])
  if (!files.length) return null
  const rel = (f: string) => {
    const a = normPath(f)
    const root = normPath(cwd)
    return a.startsWith(`${root}/`) ? f.slice(cwd.replace(/[\\/]+$/, '').length + 1) : f
  }
  const added = files.reduce((a, [, c]) => a + c.added, 0)
  const removed = files.reduce((a, [, c]) => a + c.removed, 0)
  const matches = open && query.trim() ? files.filter(([file]) => file.toLowerCase().includes(query.trim().toLowerCase())) : files
  return (
    <section className="turn-files" aria-label="Изменённые файлы">
      <button type="button" className="turn-files-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <FileText className="chev-static" aria-hidden />
        Изменения за ход · {files.length} {plural(files.length, 'файл', 'файла', 'файлов')}
        <span className="diff-stat num">{added > 0 && <span className="add">+{added}</span>} {removed > 0 && <span className="del">−{removed}</span>}</span>
        <ChevronRight className="chev" aria-hidden />
      </button>
      {open && <>
        {files.length > 8 && <input className="input turn-file-search" type="search" aria-label="Найти изменённый файл" placeholder="Имя или путь файла" value={query} onChange={(e) => { setQuery(e.target.value); setLimit(8) }} />}
        {matches.slice(0, limit).map(([f, c]) => <TurnFileRow key={f} f={f} path={rel(f)} c={c} cwd={cwd} />)}
        {!matches.length && <p className="tree-note">Файлы не найдены.</p>}
        {matches.length > limit && <button className="btn btn-ghost btn-sm" type="button" onClick={() => setLimit(limit + 20)}>Показать ещё {Math.min(20, matches.length - limit)}</button>}
      </>}
    </section>
  )
}

/** The harness's and agents' own scratch files (a commit message draft, brainstorm notes): never shown as the work. */
export const SERVICE_FILE = /(^|[\\/])(\.gigacode[\\/]tmp|\.superpowers)[\\/]/

/** What a file of a chat offers (the «Изменено N файлов» rows, an edit step's card): open, reveal, copy, its diff. */
export function fileMenuItems(cwd: string, f: string, canOpen: boolean): MenuItem[] {
  const abs = /^([a-zA-Z]:)?[\\/]/.test(f) ? f : `${cwd.replace(/[\\/]+$/, '')}${cwd.includes('\\') ? '\\' : '/'}${f}`
  return [
    { label: 'Открыть файл', icon: <FileText />, onSelect: () => void openChatFile(cwd, f) },
    ...(canOpen ? [
      { label: 'Открыть приложением по умолчанию', icon: <ExternalLink />, onSelect: () => openFile(abs, 'file') },
      { label: REVEAL, icon: <FolderOpen />, onSelect: () => openFile(abs, 'reveal') },
    ] : []),
    { label: 'Копировать путь', icon: <ClipboardCopy />, onSelect: () => void navigator.clipboard.writeText(abs).then(() => toast(`Скопировано: ${abs}`, 'ok'), () => toast('Буфер обмена недоступен', 'error')) },
    { label: 'Текущие изменения Git', icon: <GitCompare />, divider: true, onSelect: () => void openChatFileDiff(cwd, f) },
  ]
}

/** One file of «Изменено N файлов»: the name opens it, the row folds its lines out, «…» / right click — the rest (as in Orca). */
function TurnFileRow({ f, path, c, cwd }: { f: string; path: string; c: { added: number; removed: number; lines: DiffLine[]; refs: { sessionId: string; messageId: string }[] }; cwd: string }) {
  const [menu, setMenu] = useState(false)
  const more = useRef<HTMLButtonElement>(null)
  const canOpen = useFeature('open-file')
  const dir = path.includes('/') || path.includes('\\') ? path.slice(0, path.length - basename(path).length) : ''
  const items: MenuItem[] = !menu ? [] : fileMenuItems(cwd, f, canOpen)
  return (
    <div onContextMenu={(e) => { e.preventDefault(); setMenu(true) }}>
      <Disclosure
        className="turn-file"
        summary={<>
          {/* a click on the name opens the file; elsewhere on the row it folds the lines out (keyboard: «…») */}
          <span className="turn-file-name ellipsis" title={f} data-tip={`Открыть ${f}`} onClick={(e) => { e.stopPropagation(); void openChatFile(cwd, f) }}>{basename(f)}</span>
          {dir && <span className="muted ellipsis turn-file-dir" title={dir}>{dir}</span>}
          <span className="diff-stat num">{c.added > 0 && <span className="add">+{c.added}</span>} {c.removed > 0 && <span className="del">−{c.removed}</span>}</span>
        </>}
        actions={<>
          <IconButton size="sm" label="Дифф на момент правки" icon={<GitCompare />} onClick={() => void openRecordedFileDiff(cwd, f, c.refs)} />
          <IconButton ref={more} size="sm" label="Действия с файлом" icon={<Ellipsis />} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)} />
          <Menu anchor={more} open={menu} onClose={() => setMenu(false)} items={items} label={`Действия с ${basename(f)}`} placement="bottom-end" />
        </>}
      >
        <DiffLines lines={c.lines} numbers={false} limit={400} label={`Изменения ${basename(f)}`} />
      </Disclosure>
    </div>
  )
}

// ---------- live activity of a running turn ----------

/** What the agent is doing right now, from the latest messages of the running turn. */
/**
 * What the agent is doing right now, from the latest messages of the running turn and the last event: a running tool;
 * text that arrived in the last 3 s («Пишет ответ»); a finished answer while the CLI lingers («Завершает ход…»).
 */
export function activityOf(list: Message[], lastEventKind?: string | null, quietMs = 0): { text: string; closing?: boolean; tool?: boolean } {
  const turn = list.length ? list[list.length - 1].turn : -1
  for (let i = list.length - 1; i >= 0 && list[i].turn === turn; i--) {
    const t = list[i].tool
    if (list[i].kind === 'tool' && t?.status === 'running') {
      const kind = toolKind(t.name)
      const labels = { shell: 'Выполняет команду', mcp: 'Ожидает результат MCP', read: 'Читает', search: 'Ищет', edit: 'Редактирует', agent: 'Ожидает исполнителя', other: 'Выполняет вызов' }
      return { text: labels[kind], tool: true }
    }
  }
  const last = list[list.length - 1]
  // a thought, or a tool just done: the next step is being worked out
  if (lastEventKind === 'thought' || lastEventKind === 'tool_done') return { text: 'Думает' }
  if (!last || last.kind === 'user' || last.kind === 'thought' || last.kind === 'system') return { text: 'Думает' }
  if (last.kind === 'assistant') {
    // older servers do not say which event came last: a pause after text reads as the end of the turn
    const final = lastEventKind ? lastEventKind === 'assistant_final' || lastEventKind === 'result' : quietMs > 3000
    return final ? { text: 'Завершает ход…', closing: true } : { text: 'Пишет ответ' }
  }
  return { text: 'Работает…' }
}

export function ActivityLine({ session, list, waitingTeam }: { session: Session; list: Message[]; waitingTeam?: string }) {
  const connected = useStore((s) => s.conn === 'open')
  const refs = useStore(st => st.transcripts[session.id]?.refs)
  const watched = useMemo(() => session.bgShells?.length ? backgroundActivity(list, refs ?? [], session.bgShells, false) : [],
    [list, refs, session.bgShells])
  const lastEvent = session.lastEventAt ?? list.at(-1)?.at ?? session.lastActivityAt
  const running = session.status === 'running'
  const turn = session.turnCount ?? list.at(-1)?.turn
  const started = session.turnStartedAt ?? list.find((m) => m.turn === turn && m.kind === 'user' && m.deliveryVia !== 'mcp')?.at
  const elapsed = useElapsed(started ?? lastEvent, running || watched.length > 0)
  const verified = connected ? watched.filter(command => backgroundActivityRunning(command, Date.now())).length : 0
  const passive = !running && !session.waitingFor && !session.executionQueued && !session.startWait && !session.stopping
  const plan = session.orchestrationPlan
  const collectingResults = running && plan?.nodes.length && plan.nodes.every(node => node.state === 'accepted') &&
    list.some(m => m.turn === turn && m.from === 'harness' && m.clientMessageId === `plan-summary-${plan.id}-${plan.revision}`)
  const idleLabel = verified ? `Ход завершён · в фоне ${verified} ${plural(verified, 'команда', 'команды', 'команд')}`
    : session.bgShells?.length ? 'Ход завершён · состояние фоновых команд уточняется' : waitingTeam
  const quiet = Math.max(0, Math.round((Date.now() - lastEvent) / 1000))
  const waiting = session.waitingFor === 'answer' || session.waitingFor === 'permission'
  const unverified = !connected || session.workerLiveness?.state === 'unverifiable' || session.workerLiveness?.state === 'lost'
  const starting = session.phase === 'starting'
  const reason = useStore(st => st.executionBudget?.waitReasons?.[session.id])
  const queued = session.executionQueued || session.startWait
  const pastText = quiet > 3
  const activity = useMemo(() => activityOf(list, session.lastEventKind, pastText ? 4000 : 0), [list, session.lastEventKind, pastText])
  const text = passive && idleLabel ? idleLabel : session.stopping ? 'Останавливается'
    : session.executionQueued ? admissionLabel(reason, session.acpConnection?.waitReason)
      : queued ? 'Ждёт запуска'
      : session.waitingFor === 'auth' || session.phase === 'auth' ? 'Ждёт входа в CLI'
        : waiting ? session.waitingFor === 'answer' ? session.waitingForCoordinator ? 'Ждёт координатора' : 'Ждёт ответа' : 'Ждёт разрешения'
          : isContextCompacting(session) ? 'Сжимает контекст'
            : unverified ? 'Состояние процесса не подтверждено'
              : starting ? 'Запуск агента'
                : session.turnClosing ? 'Завершает ход' : session.stalled && !activity.tool ? 'Нет нового вывода'
                  : collectingResults && !activity.tool ? 'Координатор обрабатывает принятые результаты' : activity.text
  const Icon = waiting ? session.waitingFor === 'answer' ? CircleHelp : ShieldAlert : unverified ? TriangleAlert : passive ? SquareTerminal : LoaderCircle
  const showQuiet = running && !waiting && !session.waitingFor && !starting && quiet > 20
  return <div className="chat-working chat-current-activity">
    <Icon className={Icon === LoaderCircle && !queued ? 'spinner' : undefined} aria-hidden />
    <span className="ellipsis" role="status">{text}</span>
    {showQuiet && <span className="chat-quiet muted ellipsis">Последнее событие {dur(quiet * 1000)} назад</span>}
    {running && started !== undefined && <span className="chat-turn-elapsed num" title="Время текущего хода">{longDur(elapsed * 1000)}</span>}
  </div>
}

/** The server marked the run stalled: say so plainly, offer to wait or stop. */
export function StallBanner({ session }: { session: Session }) {
  const [dismissed, setDismissed] = useState<number | null>(null)
  const since = session.lastEventAt ?? session.lastActivityAt
  const sec = useElapsed(since, true)
  if (dismissed === since) return null
  return (
    <div className="chat-alert chat-stall" role="alert">
      <TriangleAlert aria-hidden />
      <span>Нет вывода {dur(sec * 1000)}. {session.workerLiveness?.state === 'verified_running' ? 'Процесс работает.' : 'Состояние процесса не подтверждено.'}</span>
      <span className="grow" />
      <button type="button" className="btn btn-sm" onClick={() => setDismissed(since)}>Подождать</button>
      <StopSessionButton sessionId={session.id} danger />
    </div>
  )
}

// memo: a chat re-renders on every event of every agent; a block of finished steps has nothing new to draw.
// Its `msgs` is a new array on every buildItems: compared by its messages (a changed message is a new object), else
// every block of the chat re-rendered ~12 times a second while one agent streamed
const sameMsgs = (a: Message[], b: Message[]) => a === b || (a.length === b.length && a.every((m, i) => m === b[i]))
export const TurnHead = memo(TurnHeadView)
export const ToolRun = memo(ToolRunView, (p, n) => p.cwd === n.cwd && p.live === n.live && p.fresh === n.fresh && p.reveal === n.reveal && sameMsgs(p.msgs, n.msgs))
export const TurnFiles = memo(TurnFilesView, (p, n) => p.cwd === n.cwd && sameMsgs(p.msgs, n.msgs))
