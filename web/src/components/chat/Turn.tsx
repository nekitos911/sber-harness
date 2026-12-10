import { memo, useMemo, useRef, useState, type MouseEvent } from 'react'
import { Check, ChevronRight, CircleHelp, ClipboardCopy, Ellipsis, ExternalLink, FileText, FolderOpen, GitCompare, LoaderCircle, ShieldAlert, SquareTerminal, TriangleAlert, Wrench } from 'lucide-react'
import { StopSessionButton } from '../../lib/sessionActions'
import { openChatFile, openChatFileDiff, openRecordedFileDiff } from '../../lib/git'
import { toast, useFeature } from '../../store'
import { openFile, REVEAL } from '../WorktreeMenu'
import { basename, normPath, plural } from '../../lib/format'
import { fileEdit, summarizeInput, toPerson } from '../../lib/toolcall'
import { useElapsed } from '../../lib/live'
import { dur } from '../../lib/sessionState'
import type { DiffLine } from '../../lib/diff'
import type { Message, Session } from '../../types'
import { DiffLines } from '../DiffLines'
import { Disclosure, IconButton, Menu, type MenuItem } from '../ui'
import { isSubagentTool } from './SubagentCard'
import { longDur, RunImages, StepList } from './ToolSteps'
import { isChatTechnicalNote, safeToolInput, safeToolText, shellCommand, shellOnly, toolFileKey, toolKind, toolRunSummary, toolStatus } from '../../lib/toolRun'
import { compactionModelNote, type quietCompactionTurns } from './contextCompaction'

/** What the transcript renders: messages, runs of tool calls folded into one line, turn headers and footers, «НОВОЕ». */
export type Item =
  | { kind: 'msg'; key: string; m: Message; until?: number | null; count?: number } // until: when a thought ended; count: a repeated ⚠
  | { kind: 'tools'; key: string; msgs: Message[] }
  | { kind: 'head'; key: string; start: number; end: number | null }
  | { kind: 'files'; key: string; msgs: Message[] }
  | { kind: 'new'; key: string }
  | { kind: 'compacted'; key: string }

const isGroupable = (m: Message) => m.kind === 'tool' && !!m.tool && !m.tool.bgShell && !isSubagentTool(m.tool) && !toPerson(m.tool)

/**
 * Turns a page of the transcript into items. `runningTurn` is the turn still in progress (or null);
 * `newSince` puts «НОВОЕ» before the first agent message newer than the last time the chat was read.
 */
export function buildItems(messages: Message[], runningTurn: number | null, newSince: number | null, lastActivity = 0, quiet: ReturnType<typeof quietCompactionTurns> = new Map(), compression?: Session['compression']): Item[] {
  const list = messages.filter(m => !isChatTechnicalNote(m) &&
    (m.kind !== 'assistant' || m.text.trim() || m.options?.length || m.link || m.action))
  const out: Item[] = []
  let newDone = newSince === null
  const warnings = new Map<string, Extract<Item, { kind: 'msg' }>>() // the same ⚠ again: one line with ×N
  for (let i = 0; i < list.length; i++) {
    const m = list[i]
    const compact = quiet.get(m.turn)
    if (compact?.repeats.has(m.id)) continue
    if (m.kind === 'system' && compact && compactionModelNote(m)) continue
    if (m.kind === 'user' && m.answerTo) continue
    if (m.kind === 'system' && m.text.trim().startsWith('⚠')) {
      const seen = warnings.get(m.text.trim())
      if (seen) { seen.count = (seen.count ?? 1) + 1; continue }
    }
    const prev = list[i - 1]
    const next = list[i + 1]
    if (!compact && !newDone && m.at > newSince! && m.kind !== 'user') { out.push({ kind: 'new', key: `new-${m.id}` }); newDone = true }
    // Turn header right after the turn's user message(s), when the turn's start is on this page.
    if (!compact && m.kind !== 'user' && prev?.kind === 'user' && prev.deliveryVia !== 'mcp' && prev.turn === m.turn) {
      out.push(...head(list, i - 1, runningTurn, lastActivity))
    }
    if (isGroupable(m)) {
      // A run: tool calls of one turn in a row, with the thoughts between them (not a thought that ends it).
      const run = [m]
      let j = i + 1
      for (;;) {
        let k = j
        while (k < list.length && list[k].kind === 'thought' && list[k].turn === m.turn) k++
        if (k >= list.length || !isGroupable(list[k]) || list[k].turn !== m.turn) break
        run.push(...list.slice(j, k + 1))
        j = k + 1
      }
      i = j - 1
      out.push(run.length > 1 ? { kind: 'tools', key: `tools-${m.id}`, msgs: run } : { kind: 'msg', key: m.id, m })
    } else {
      const item: Extract<Item, { kind: 'msg' }> = { kind: 'msg', key: m.id, m, until: m.kind === 'thought' ? (next ? next.at : m.turn === runningTurn ? null : m.at) : undefined }
      if (m.kind === 'system' && m.text.trim().startsWith('⚠')) warnings.set(m.text.trim(), item)
      out.push(item)
      if (compact?.request === m && !compact.hasOutcome && m.turn !== runningTurn
        && (m.deliveryState === 'completed' || (compression?.turn === m.turn && compression.state === 'completed'))) {
        out.push({ kind: 'compacted', key: `compacted-${m.id}` })
      }
    }
    const after = list[i + 1]
    const turnEnds = !after || after.turn !== list[i].turn
    if (turnEnds && list[i].turn !== runningTurn) {
      const turn = list.filter((x) => x.turn === list[i].turn)
      if (turn.some((x) => x.kind === 'tool' && x.tool?.status !== 'error' && fileEdit(x.tool?.input))) out.push({ kind: 'files', key: `files-${list[i].id}`, msgs: turn })
    }
  }
  // A running turn with only the user's message so far still shows its clock.
  const last = list[list.length - 1]
  if (last?.kind === 'user' && last.deliveryVia !== 'mcp' && last.turn === runningTurn && !quiet.has(last.turn)) {
    out.push(...head(list, list.length - 1, runningTurn, lastActivity))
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
  if (u.turn === runningTurn) return [{ kind: 'head', key: `head-${u.id}`, start, end: null }]
  const stop = end === list.length - 1 ? Math.max(list[end].at, lastActivity) : list[end].at
  return stop - start >= 1000 ? [{ kind: 'head', key: `head-${u.id}`, start, end: stop }] : []
}

/** «Работает 14 с» while the turn runs, «Работал 1 мин 20 с» after. */
function TurnHeadView({ start, end }: { start: number; end: number | null }) {
  const sec = useElapsed(start, end === null)
  return <div className="turn-head num">{end === null ? `Работает ${longDur(sec * 1000)}` : `Работал ${longDur(end - start)}`}</div>
}

// ---------- tool runs ----------

/** Consecutive tool calls (and the thoughts between them) as one line; expanding lists every step in order. */
function ToolRunView({ msgs, cwd, live, fresh, reveal }: { msgs: Message[]; cwd: string; live: boolean; fresh?: boolean; reveal?: { id: string } | null }) {
  const [open, setOpen] = useState(!!reveal)
  const [previous, setPrevious] = useState(reveal)
  if (reveal !== previous) { setPrevious(reveal); if (reveal) setOpen(true) }
  const tools = msgs.filter((m) => m.tool)
  const running = tools.some((m) => m.tool!.status === 'running')
  const failed = tools.filter((m) => toolStatus(m.tool!) === 'error').length
  const Icon = shellOnly(tools) ? SquareTerminal : Wrench
  const last = running ? tools.findLast((m) => m.tool!.status === 'running' && toolKind(m.tool!.name) === 'shell')?.tool : null
  const preview = last && !open ? shellCommand(last.input) : ''
  return (
    <div className="tool-run-wrap" data-mid={msgs[0].id} data-enter={fresh || undefined}>
      <Disclosure
        className="msg tool tool-run"
        open={open}
        onToggle={setOpen}
        chevron="end"
        summary={<>
          <Icon className="tool-st" data-s={running ? 'running' : undefined} aria-hidden />
          <span className="tool-run-overview">
            <span className="tool-run-text">{toolRunSummary(tools, running, cwd)}</span>
            {failed > 0 && <span className="tool-run-fail">С ошибками: {failed}</span>}
          </span>
          {preview && <span className="tool-run-preview step-command">{preview}</span>}
          {!running && !failed && <Check className="step-check" aria-label="Вызовы завершены" />}
        </>}
      >
        <StepList msgs={msgs} live={live} />
      </Disclosure>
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
      const e = m.kind === 'tool' && m.tool?.status !== 'error' ? fileEdit(m.tool?.input) : null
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
        <ChevronRight className="chev" aria-hidden />
        Изменено {files.length} {plural(files.length, 'файл', 'файла', 'файлов')}
        <span className="diff-stat num">{added > 0 && <span className="add">+{added}</span>} {removed > 0 && <span className="del">−{removed}</span>}</span>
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
      const args = toolKind(t.name) === 'mcp' ? safeToolInput(t.input) : safeToolText(summarizeInput(t.input))
      return { text: `Выполняет: ${t.name} ${args}`.slice(0, 140), tool: true }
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

/** The running turn's latest thought with text (null when the CLI sent none). */
function lastThought(list: Message[]): Message | null {
  const turn = list.length ? list[list.length - 1].turn : -1
  for (let i = list.length - 1; i >= 0 && list[i].turn === turn; i--) if (list[i].kind === 'thought' && list[i].text.trim()) return list[i]
  return null
}

/** Bottom line while the agent works: spinner, activity, and «последнее событие 40 с назад» once it goes quiet. */
export function ActivityLine({ session, list, starting, onCurrentPage }: { session: Session; list: Message[]; starting: string; onCurrentPage: boolean }) {
  const lastEvent = session.lastEventAt ?? (list.length ? Math.max(list[list.length - 1].at, session.lastActivityAt) : session.lastActivityAt)
  const quiet = useElapsed(lastEvent, true)
  const [open, setOpen] = useState(false) // «Думает» unfolded
  if (session.waitingFor === 'answer' && session.openQuestionCount) return null
  if (session.waitingFor === 'answer' || session.waitingFor === 'permission') {
    const Icon = session.waitingFor === 'answer' ? CircleHelp : ShieldAlert
    // the card may have scrolled far up while the agent kept writing: this line takes you to it
    const jump = (e: MouseEvent) => {
      const cards = e.currentTarget.closest('.chat')?.querySelectorAll<HTMLElement>('section.perm-card, .ask-dock')
      const card = cards?.[cards.length - 1]
      if (!card) return
      card.scrollIntoView({ block: 'center', behavior: 'smooth' })
      card.dataset.flash = ''
      window.setTimeout(() => { delete card.dataset.flash }, 1200)
      card.querySelector<HTMLElement>('button, input')?.focus({ preventScroll: true })
    }
    return (
      <div className="chat-working chat-waiting" role="status">
        <button type="button" className="working-toggle" onClick={jump}>
          <Icon aria-hidden />{session.waitingFor === 'answer' ? 'Ждёт вашего ответа: показать вопрос' : 'Ждёт вашего разрешения: показать запрос'}
        </button>
      </div>
    )
  }
  const act = starting ? { text: starting } : activityOf(list, session.lastEventKind, quiet * 1000)
  // A finished answer is not news for half a minute; after that silence is worth saying.
  const showQuiet = !starting && quiet > (act.closing ? 30 : 20)
  if (act.tool && onCurrentPage) return showQuiet
    ? <div className="muted num" role="status">Последнее событие {dur(quiet * 1000)} назад</div>
    : null
  // «Думает» opens the turn's latest thought, live, when the CLI sends its reasoning at all
  const thinking = act.text === 'Думает'
  const thought = thinking ? lastThought(list) : null
  return (
    <>
      <div className="chat-working" data-closing={act.closing || undefined} role="status">
        <LoaderCircle className="spinner" aria-hidden />
        {thought
          ? <button type="button" className="working-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>{act.text}<ChevronRight className="chev" aria-hidden /></button>
          : <span className="ellipsis">{act.text}</span>}
        {showQuiet && <span className="muted num nowrap">· последнее событие {dur(quiet * 1000)} назад</span>}
        {thinking && !thought && quiet > 10 && <span className="muted nowrap">· агент не присылает ход мыслей</span>}
      </div>
      {thought && open && <div className="thought-text working-thought">{thought.text}</div>}
    </>
  )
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
      <span>Нет вывода {dur(sec * 1000)}. Процесс жив, но молчит.</span>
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
