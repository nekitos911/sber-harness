import { admissionLabel } from '../../lib/admission'
import { api, qs } from '../../api'
import type { TurnEditRow, TurnEditsPage } from '../../../../server/turn-edits.js'
import { SERVICE_FILE } from '../../../../server/turn-edit-paths.js'
import { memo, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { ChevronRight, CircleHelp, ClipboardCopy, ExternalLink, FileCode, FileText, FolderOpen, GitCompare, LoaderCircle, ShieldAlert, SquareTerminal, TriangleAlert, Wrench } from 'lucide-react'
import { StopSessionButton } from '../../lib/sessionActions'
import { openChatFile, openChatFileDiff, openRecordedFileDiff } from '../../lib/git'
import { hasFeature, toast, useFeature, useStore } from '../../store'
import { copyFile } from './ChatAttachment'
import { copy, openFile, REVEAL } from '../WorktreeMenu'
import { basename, fullTime, normPath, plural } from '../../lib/format'
import { chatDiff, chatEditSummary } from '../../lib/chatDiff'
import { useElapsed } from '../../lib/live'
import { turnStartLabel } from '../../lib/turnStart'
import { backgroundActivity, backgroundActivityRunning } from '../../lib/overview'
import { dur } from '../../lib/sessionState'
import type { DiffLine } from '../../lib/diff'
import type { Message, Session } from '../../types'
import { ChatDiff } from './ChatDiff'
import { Disclosure, isMenuKey, PointMenu, type MenuItem } from '../ui'
import { CopyTextButton } from './MessageActions'
import { groupRecordedTurnFiles } from './turnItems'
export { buildItems, type Item } from './turnItems'
import { AutoApproval, BackgroundShellStep, ChatModeContext, longDur, OperationStatus, RunImages, StepList, ToolStep } from './ToolSteps'
import { backgroundDifference, missingToolResult, pathOf, safeToolText, shellOnly, shellPreview, toolFileKey, toolKind, toolRunSummary, toolStatus } from '../../lib/toolRun'
import { compressionActivity, isContextCompacting } from './contextCompaction'

export function TechnicalEvents({ msgs, diagnostic, reveal }: { msgs: Message[]; diagnostic: boolean; reveal?: string }) {
  const [open, setOpen] = useState(!!reveal)
  const [previous, setPrevious] = useState(reveal)
  if (previous !== reveal) { setPrevious(reveal); if (reveal) setOpen(true) }
  return <div data-mid={msgs[0].id}><Disclosure className="msg tool tool-run" open={open} onToggle={setOpen}
    chevron="end" summary={<><Wrench className="tool-st" aria-hidden /><span>Служебные события · <span className="num muted">{msgs.length}</span></span></>}>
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
  const { tools, pendingShells, foregroundLive, failed, skipped, uncertain, cancelled, summary } = useMemo(() => {
    const tools = msgs.filter((m) => m.tool)
    const shells = tools.flatMap((m) => m.tool?.bgShell ? [m.tool.bgShell] : [])
    const foreground = tools.filter((m) => !m.tool!.bgShell)
    return {
      tools, pendingShells: shells.filter((s) => s.state === 'running'),
      foregroundLive: live ? foreground.filter((m) => m.tool!.status === 'running') : [],
      skipped: foreground.filter(m => m.tool!.status === 'skipped').length,
      failed: foreground.filter((m) => !missingToolResult(m.tool!, live) && toolStatus(m.tool!) === 'error').length +
        shells.filter((s) => !backgroundDifference(s) && (s.state === 'failed' || (s.exitCode != null && s.exitCode !== 0))).length,
      uncertain: foreground.filter((m) => missingToolResult(m.tool!, live)).length + shells.filter((s) => s.state === 'lost').length,
      cancelled: shells.some((s) => ['killed', 'cancelled', 'canceled'].includes(s.state)),
      summary: toolRunSummary(tools, live, cwd, true),
    }
  }, [msgs, live, cwd])
  const now = Date.now()
  const verified = connected ? pendingShells.filter((s) => !s.goneAt && backgroundActivityRunning({ verifiedAt: s.verifiedAt ?? null }, now)).length : 0
  useElapsed(now, verified > 0)
  const liveCalls = foregroundLive.length
  const doing = liveCalls ? toolRunSummary(foregroundLive, true, cwd) : verified ? 'Выполняется в фоне' : ''
  const active = verified + liveCalls
  const running = active > 0
  const unknown = uncertain + pendingShells.length - verified
  const commands = msgs.length > 1 && shellOnly(tools)
  const Icon = commands ? SquareTerminal : Wrench
  const previewInput = commands ? (foregroundLive[0] ?? tools.at(-1))?.tool?.input : undefined
  const preview = useMemo(() => previewInput == null ? '' : shellPreview(previewInput), [previewInput])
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
            <span className="tool-run-text" data-live={running || undefined} data-tip={summary} data-tip-trunc>
              {commands ? toolRunSummary(tools, running, cwd) : summary}
            </span>
            {preview ? <span className="tool-run-preview step-command">{preview}</span>
              : doing && <span className="tool-run-preview ellipsis">{doing}</span>}
          </span>
          <span className="step-meta">
            {!open && tools.every(m => m.tool?.autoApproved) && <AutoApproval />}
            {verified > 0 && <OperationStatus state="running" label={`${verified} в фоне`} />}
            {liveCalls > 0 && <OperationStatus state="running" label={`В работе: ${liveCalls}`} />}
            {unknown > 0 && <OperationStatus state="unknown" label={`Итог неизвестен: ${unknown}`} />}
            {failed > 0 && <OperationStatus state="error" label={`${failed} ${plural(failed, 'ошибка', 'ошибки', 'ошибок')}`} />}
            {skipped > 0 && <OperationStatus state="skipped" label={`Пропущено: ${skipped}`} />}
            {!running && !failed && !unknown && !skipped && <OperationStatus state={cancelled ? 'stopped' : 'ok'} />}
          </span>
        </>}
      >
        <StepList msgs={msgs} live={live} firstOpen={firstOpen.current} reveal={reveal?.id} />
      </Disclosure>}
      <RunImages msgs={tools} cwd={cwd} />
    </div>
  )
}

// ---------- end of turn: changed files ----------

export const editLines = (lines: { kind: ' ' | '+' | '-'; text: string }[]): DiffLine[] =>
  lines.map((l) => ({ kind: l.kind === '+' ? 'add' : l.kind === '-' ? 'del' : 'ctx', text: safeToolText(l.text), old: null, new: null }))

const FILES_PER_PAGE = 20
interface TurnFile {
  file: string
  added: number
  removed: number
  unknown: boolean
  edits: Message[]
  recorded?: TurnEditRow[]
}

function collectEdit(map: Map<string, TurnFile>, message: Message, cwd: string) {
  const tool = message.tool
  if (!tool || tool.status !== 'ok' || tool.exitCode || tool.stillRunning) return
  const edit = chatEditSummary(tool)
  const path = edit?.file ?? pathOf(tool.input)
  if (!path || path.length > 2048 || /[\r\n\0]/.test(path) || SERVICE_FILE.test(path)) return
  const key = toolFileKey(path, cwd)
  const file: TurnFile = map.get(key) ?? { file: safeToolText(path), added: 0, removed: 0, unknown: false, edits: [] }
  file.edits.push(message)
  file.added += edit?.added ?? 0
  file.removed += edit?.removed ?? 0
  file.unknown ||= !edit
  map.set(key, file)
}

// A long turn can include hundreds of edits. Bound each slice of work and
// publish one complete summary. No previews or merged lines are built here.
function useTurnFiles(msgs: Message[], cwd: string) {
  const [ready, setReady] = useState<{ cwd: string; msgs: Message[]; files: TurnFile[] } | null>(null)
  const small = useMemo(() => {
    if (msgs.length > FILES_PER_PAGE) return null
    const map = new Map<string, TurnFile>()
    for (const msg of msgs) collectEdit(map, msg, cwd)
    return Array.from(map.values())
  }, [msgs, cwd])
  useEffect(() => {
    if (small || (ready?.cwd === cwd && sameMsgs(ready.msgs, msgs))) return
    const map = new Map<string, TurnFile>()
    let index = 0, frame = 0
    const collect = () => {
      const until = performance.now() + 5
      const end = Math.min(msgs.length, index + FILES_PER_PAGE)
      do { collectEdit(map, msgs[index++], cwd) } while (index < end && performance.now() < until)
      if (index < msgs.length) frame = requestAnimationFrame(collect)
      else setReady({ cwd, msgs, files: Array.from(map.values()) })
    }
    frame = requestAnimationFrame(collect)
    return () => cancelAnimationFrame(frame)
  }, [small, msgs, cwd, ready])
  if (small) return small
  // Keep the last complete list visible only for append-only updates.
  return ready?.cwd === cwd && ready.msgs.every((m, i) => m === msgs[i]) ? ready.files : []
}

function TurnFilesView({ msgs, cwd, partial }: { msgs: Message[]; cwd: string; partial?: boolean }) {
  const files = useTurnFiles(msgs, cwd)
  return <TurnFilesPanel files={files} cwd={cwd} linked={msgs[0].turn !== msgs.at(-1)?.turn} partial={partial} />
}

// Most live turns fit in the socket tail. A page crossing, a linked answer or
// a multi-file tool needs the server's full per-turn projection. Text deltas
// and scrolling never request the same confirmed edit a second time.
export const LiveTurnFiles = memo(function LiveTurnFiles({ sessionId, turn, cwd, tail, clipped, diagnostic, connected }: {
  sessionId: string; turn: number; cwd: string; tail: Message[]; clipped: boolean; diagnostic: boolean; connected: boolean
}) {
  const { msgs, needsPage } = useMemo(() => {
    const msgs: Message[] = []
    let needsPage = clipped && !!tail.length && tail[0].turn === turn && tail[0].kind !== 'user'
    for (const m of tail) {
      if (m.turn !== turn || m.sessionId !== sessionId) continue
      if (!diagnostic && m.kind === 'user' && m.answerTo) needsPage = true
      if (m.kind !== 'tool' || !m.tool || toolKind(m.tool.name) !== 'edit' || toolStatus(m.tool) !== 'ok') continue
      if (!pathOf(m.tool.input) || /^(apply_patch|multiedit)$/i.test(m.tool.name)) needsPage = true
      msgs.push(m)
    }
    return { msgs, needsPage }
  }, [sessionId, turn, tail, clipped, diagnostic])
  const [snapshot, setSnapshot] = useState<{ cursor: string; rows: TurnEditRow[] }>()
  const cursor = needsPage ? JSON.stringify([msgs.length, msgs.at(-1)?.id]) : ''
  useEffect(() => {
    if (!cursor || !connected) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)])
    void (async () => {
      const rows: TurnEditRow[] = []
      let offset = 0
      do {
        const page = await api<TurnEditsPage>('GET', `/sessions/${encodeURIComponent(sessionId)}/turn-edits${qs({
          from: turn, to: turn, live: turn, diagnostic: diagnostic ? 1 : undefined, offset,
        })}`, undefined, { signal })
        if (!Array.isArray(page?.items) || page.next !== null && (!Number.isSafeInteger(page.next) || page.next <= offset)) return
        rows.push(...page.items.filter(row => row.sessionId === sessionId && row.turn === turn))
        offset = page.next ?? 0
      } while (offset)
      if (!signal.aborted) setSnapshot({ cursor, rows })
    })().catch(() => { /* Keep locally confirmed edits visible while the server is unavailable. */ })
    return () => controller.abort()
  }, [cursor, connected, sessionId, turn, diagnostic])
  const complete = needsPage && snapshot?.cursor === cursor && snapshot.rows.length > 0
  if (!complete && !msgs.length) return null
  return <div className="latest-turn-files live-turn-files">
    {complete ? <RecordedTurnFiles rows={snapshot.rows} cwd={cwd} sessionId={sessionId} /> :
      <TurnFiles msgs={msgs} cwd={cwd} partial={needsPage} />}
  </div>
})

export const RecordedTurnFiles = memo(function RecordedTurnFiles({ rows, cwd, sessionId }: { rows: TurnEditRow[]; cwd: string; sessionId: string }) {
  const files = useMemo(() => groupRecordedTurnFiles(rows, cwd).map((recorded): TurnFile => ({
    file: recorded[0].file,
    added: recorded.reduce((total, row) => total + (row.added ?? 0), 0),
    removed: recorded.reduce((total, row) => total + (row.removed ?? 0), 0),
    unknown: recorded.some(row => row.added == null || row.removed == null),
    edits: [],
    recorded,
  })), [rows, cwd])
  return <TurnFilesPanel files={files} cwd={cwd} linked={rows.some(row => row.sourceTurn !== rows[0].sourceTurn)} sessionId={sessionId} />
})

function TurnLineCounts({ added, removed }: { added: number; removed: number }) {
  const zero = added === 0 && removed === 0
  return <span className="diff-stat num">
    {(added > 0 || zero) && <span className="add">+{added}</span>} {(removed > 0 || zero) && <span className="del">−{removed}</span>}
  </span>
}

function TurnFilesPanel({ files, cwd, linked, partial, sessionId }: { files: TurnFile[]; cwd: string; linked: boolean; partial?: boolean; sessionId?: string }) {
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [visibleCount, setVisibleCount] = useState(FILES_PER_PAGE)
  const [query, setQuery] = useState('')
  const coverageId = useId()
  const counts = useMemo(() => {
    let complete = 0, added = 0, removed = 0
    for (const file of files) {
      if (file.unknown) continue
      complete++
      added += file.added
      removed += file.removed
    }
    return { complete, added, removed }
  }, [files])
  const paged = files.length > FILES_PER_PAGE
  const needle = paged ? query.trim().toLowerCase().replaceAll('\\', '/') : ''
  const filtered = useMemo(() => needle
    ? files.filter(row => row.file.toLowerCase().replaceAll('\\', '/').includes(needle)) : files, [files, needle])
  if (!files.length) return null
  const end = Math.min(filtered.length, visibleCount)
  const remaining = filtered.length - end
  const reset = (input: string) => { setQuery(input); setSelected(null); setVisibleCount(FILES_PER_PAGE) }
  const rel = (f: string) => {
    const a = normPath(f)
    const root = normPath(cwd)
    return a.startsWith(`${root}/`) ? f.slice(cwd.replace(/[\\/]+$/, '').length + 1) : f
  }
  const limited = counts.complete > 0 && counts.complete < files.length
  const coverageHelp = 'В сумму входят только файлы, для которых полностью подсчитаны добавленные и удалённые строки.'
  return (
    <section className="turn-files" aria-label="Изменённые файлы">
      <button type="button" className="turn-files-head" aria-expanded={open} aria-describedby={limited ? coverageId : undefined}
        data-tip="По журналу инструментов записи"
        onClick={() => { if (open) reset(''); setOpen(!open) }}>
        <FileCode className="turn-file-icon" aria-hidden />
        <span className="turn-files-summary">
          <span>Изменения за {linked ? 'запрос' : 'ход'} · {files.length} {plural(files.length, 'файл', 'файла', 'файлов')}</span>
          {counts.complete > 0 && <>{' '}<span className="turn-files-counts">
            <TurnLineCounts added={counts.added} removed={counts.removed} />
            {limited && <> <span className="muted" data-tip={coverageHelp}>по {counts.complete} из {files.length}</span></>}
          </span></>}
          {partial && <> <span className="muted turn-files-scope">Загружена часть списка файлов</span></>}
        </span>
        <ChevronRight className="chev" aria-hidden />
      </button>
      {limited && <span id={coverageId} hidden>{coverageHelp}</span>}
      {open && <>
        {counts.complete === 0 && <div className="muted">В журнале записи нет полного набора данных о строках до и после правок.</div>}
        {paged && <div className="turn-files-nav">
          <input type="search" className="input" value={query} aria-label="Найти изменённый файл" placeholder="Имя или путь"
            onChange={event => reset(event.target.value)} />
          <span className="num" role="status">{filtered.length ? `${end} из ${filtered.length}` : 'Нет совпадений'}</span>
        </div>}
        {filtered.slice(0, end).map(file => <TurnFileRow key={file.file} path={rel(file.file)} file={file} cwd={cwd} sessionId={sessionId}
          open={selected === file.file} onSelect={setSelected} />)}
        {remaining > 0 && <button type="button" className="turn-files-more link-btn"
          onClick={() => setVisibleCount(n => n + FILES_PER_PAGE)}>
          Показать ещё {Math.min(remaining, FILES_PER_PAGE)} {plural(Math.min(remaining, FILES_PER_PAGE), 'файл', 'файла', 'файлов')}
        </button>}
      </>}
    </section>
  )
}

export { SERVICE_FILE }

/** What a file of a chat offers (the «Изменено N файлов» rows, an edit step's card): open, reveal, copy, its diff. */
export function fileMenuItems(cwd: string, f: string, canOpen: boolean): MenuItem[] {
  const abs = /^([a-zA-Z]:)?[\\/]/.test(f) ? f : `${cwd.replace(/[\\/]+$/, '')}${cwd.includes('\\') ? '\\' : '/'}${f}`
  return [
    { label: 'Открыть файл', icon: <FileText />, onSelect: () => void openChatFile(cwd, f) },
    ...(hasFeature('copy-file') ? [{ label: 'Копировать файл', icon: <ClipboardCopy />, onSelect: () => void copyFile(cwd, f) }] : []),
    ...(canOpen ? [
      { label: 'Открыть приложением по умолчанию', icon: <ExternalLink />, onSelect: () => openFile(abs, 'file') },
      { label: REVEAL, icon: <FolderOpen />, onSelect: () => openFile(abs, 'reveal') },
    ] : []),
    { label: 'Копировать путь', icon: <ClipboardCopy />, onSelect: () => void navigator.clipboard.writeText(abs).then(() => toast(`Скопировано: ${abs}`, 'ok'), () => toast('Буфер обмена недоступен', 'error')) },
    { label: 'Текущие изменения Git', icon: <GitCompare />, divider: true, onSelect: () => void openChatFileDiff(cwd, f) },
  ]
}

/** The name opens the current file. Only the trailing button expands the recorded edits. */
const TurnFileRow = memo(function TurnFileRow({ path, file: c, cwd, open, onSelect, sessionId }: {
  path: string; file: TurnFile; cwd: string; open: boolean; onSelect: (file: string | null) => void; sessionId?: string
}) {
  const f = c.file
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  const canOpen = useFeature('open-file')
  const previewId = useId()
  const name = basename(path)
  const dir = path.slice(0, -name.length)
  const extension = name.match(/.\.([a-z0-9]{1,8})$/i)?.[1]?.toUpperCase()
  const items = at ? fileMenuItems(cwd, f, canOpen) : []
  if (at && (!sessionId || c.recorded?.some(row => row.added !== null))) {
    items.push({ label: 'Дифф на момент правки', icon: <GitCompare />, onSelect: () => void openRecordedFileDiff(cwd, f, c.recorded
      ? c.recorded.map(row => ({ sessionId: row.sessionId, messageId: row.id, file: row.file }))
      : c.edits.map(m => ({ sessionId: m.sessionId, messageId: m.id }))) })
    if ((c.recorded?.length ?? c.edits.length) === 1) items.push({ label: 'Копировать дифф', icon: <ClipboardCopy />,
      onSelect: () => void copyOperation(c, sessionId) })
  }
  return <div className="turn-file" data-open={open}>
    <PointMenu at={at} onClose={() => setAt(null)} items={items} label={`Действия с ${name}`} />
    <div className="turn-file-header"
      onContextMenu={e => { e.preventDefault(); setAt({ x: e.clientX, y: e.clientY }) }}
      onKeyDown={e => {
        if (!isMenuKey(e)) return
        e.preventDefault()
        e.stopPropagation()
        const bounds = e.currentTarget.getBoundingClientRect()
        setAt({ x: bounds.left + 20, y: bounds.bottom })
      }}>
      <button type="button" className="turn-file-target" aria-label={`Открыть файл ${path}`} data-tip={f}
        onClick={() => void openChatFile(cwd, f)}>
        <FileCode className="turn-file-icon" aria-hidden />
        <span className="turn-file-name ellipsis">{name}</span>
        {dir && <span className="muted ellipsis turn-file-dir">{dir}</span>}
        {c.unknown ? <span className="muted">Статистика недоступна</span> : <TurnLineCounts added={c.added} removed={c.removed} />}
        {extension && <span className="turn-file-ext" aria-hidden>· {extension}</span>}
      </button>
      <button type="button" className="disclosure-toggle turn-file-toggle" aria-expanded={open} aria-controls={previewId}
        aria-label={`Изменения в ${path}, ${c.unknown ? 'статистика недоступна' : `+${c.added} −${c.removed}`}`}
        data-tip={open ? 'Свернуть правки' : 'Показать правки'} onClick={() => onSelect(open ? null : f)}>
        <ChevronRight className="chev" aria-hidden />
      </button>
    </div>
    <div id={previewId} hidden={!open}>{open && <TurnFilePreview file={c} sessionId={sessionId} />}</div>
  </div>
}, (a, b) => a.open === b.open && a.cwd === b.cwd && a.path === b.path && a.onSelect === b.onSelect &&
  a.sessionId === b.sessionId && a.file.recorded === b.file.recorded && sameMsgs(a.file.edits, b.file.edits))

const recordedLines = (sessionId: string, row: TurnEditRow, signal: AbortSignal) =>
  api<{ lines: DiffLine[] | null }>('GET',
    `/sessions/${encodeURIComponent(sessionId)}/turn-edits${qs({ message: row.id, file: row.file })}`, undefined, { signal })

const diffText = (lines: DiffLine[]) => lines.map(line =>
  (line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : line.kind === 'ctx' ? ' ' : '') + line.text).join('\n')

async function copyOperation(file: TurnFile, sessionId?: string) {
  const row = file.recorded?.[0]
  const tool = file.edits[0]?.tool
  const lines = row && sessionId ? (await recordedLines(sessionId, row, AbortSignal.timeout(10_000)).catch(() => null))?.lines
    : tool && chatDiff(tool)?.lines
  if (!lines?.length) return toast('Дифф недоступен', 'error')
  await copy(safeToolText(diffText(lines)), 'дифф')
}

function TurnFilePreview({ file, sessionId }: { file: TurnFile; sessionId?: string }) {
  const count = file.recorded?.length ?? file.edits.length
  const [limit, setLimit] = useState(FILES_PER_PAGE)
  return <div className="turn-file-preview">
    {Array.from({ length: Math.min(count, limit) }, (_, index) => {
      const row = file.recorded?.[index]
      const edit = file.edits[index]
      return <TurnOperation key={row?.id ?? edit.id} path={file.file} sessionId={sessionId} row={row}
        edit={edit} number={count > 1 ? index + 1 : undefined} />
    })}
    {count > limit && <button className="link-btn" type="button" onClick={() => setLimit(n => n + FILES_PER_PAGE)}>
      Показать ещё {Math.min(count - limit, FILES_PER_PAGE)} из {count - limit}
    </button>}
  </div>
}

// Keep all hunks of one tool call together. No preview requests for folded operations.
function TurnOperation({ path, sessionId, row, edit, number }: {
  path: string; sessionId?: string; row?: TurnEditRow; edit?: Message; number?: number
}) {
  const [expanded, setExpanded] = useState(false)
  const open = !number || expanded
  const [preview, setPreview] = useState<{ row: TurnEditRow; lines: DiffLine[] } | null>(null)
  useEffect(() => {
    if (!open || !sessionId || !row || row.added == null || preview?.row === row) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
    void Promise.resolve().then(() => signal.aborted ? null : recordedLines(sessionId, row, signal))
      .catch(() => null).then(result => {
        if (controller.signal.aborted) return
        const lines = result?.lines ?? []
        setPreview({ row, lines: lines.length > 1500 ? [...lines.slice(0, 1500),
          { kind: 'note', text: 'Показана часть изменений', old: null, new: null }] : lines })
      })
    return () => controller.abort()
  }, [open, sessionId, row, preview])
  const local = useMemo(() => open && edit?.tool ? chatDiff(edit.tool)?.lines : undefined, [open, edit])
  const lines = row && sessionId && row.added != null ? preview?.row === row ? preview.lines : null : local ?? []
  const content = lines === null ? <span role="status">Загрузка диффа…</span> :
    lines.length ? <ChatDiff file={path} lines={lines} /> : <span className="muted">Дифф недоступен</span>
  if (!number) return content
  const copyButton = !!lines?.length && <CopyTextButton label="Копировать дифф" what="дифф" text={() => diffText(lines)} />
  const stats = row ?? (edit?.tool && chatEditSummary(edit.tool))
  return <Disclosure open={open} onToggle={setExpanded} className="turn-operation" actions={copyButton} chevron="end"
    summary={<><span>Правка {number}</span>
      {stats?.added != null && stats.removed != null && <TurnLineCounts added={stats.added} removed={stats.removed} />}</>}>
    {open && content}
  </Disclosure>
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
      const labels = { shell: 'Выполняет команду', mcp: 'Ожидает результат MCP', read: 'Читает', search: 'Ищет в проекте', web: 'Ищет в интернете', edit: 'Редактирует', agent: 'Ожидает исполнителя', other: 'Выполняет вызов' }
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

export function ActivityLine({ session, list, runningTurn, waitingTeam }: { session: Session; list: Message[]; runningTurn: number | null; waitingTeam?: string }) {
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
  const activity = useMemo(() => activityOf(list.filter(m => m.sessionId === session.id && m.turn === runningTurn), session.lastEventKind, pastText ? 4000 : 0),
    [list, session.id, runningTurn, session.lastEventKind, pastText])
  const text = passive && idleLabel ? idleLabel : session.stopping ? 'Останавливается'
    : session.executionQueued ? admissionLabel(reason, session.acpConnection?.waitReason)
      : queued ? 'Ждёт запуска'
      : session.waitingFor === 'auth' || session.phase === 'auth' ? 'Ждёт входа в CLI'
        : waiting ? session.waitingFor === 'answer' ? session.waitingForCoordinator ? 'Ждёт координатора' : 'Ждёт ответа' : 'Ждёт разрешения'
          : isContextCompacting(session) ? compressionActivity(session.compression)
            : unverified ? 'Состояние процесса не подтверждено'
              : starting ? turnStartLabel(session, list.some(m => m.turn === turn && m.from === 'user' && !!m.answerTo))
                : session.turnClosing ? 'Завершает ход' : session.stalled && !activity.tool ? 'Нет нового вывода'
                  : collectingResults && !activity.tool ? 'Координатор обрабатывает принятые результаты' : activity.text
  const Icon = waiting ? session.waitingFor === 'answer' ? CircleHelp : ShieldAlert : unverified ? TriangleAlert : passive ? SquareTerminal : LoaderCircle
  const showQuiet = running && !isContextCompacting(session) && !waiting && !session.waitingFor && !starting && quiet > 20
  return <div className="chat-working chat-current-activity">
    <Icon className={Icon === LoaderCircle && !queued ? 'spinner' : undefined} aria-hidden />
    <span className={unverified ? 'activity-unverified' : 'ellipsis'} role="status" data-tip={text}>{text}</span>
    {showQuiet && <span className="chat-quiet muted ellipsis">Последнее событие {dur(quiet * 1000)} назад</span>}
    {running && started !== undefined && <span className="chat-turn-elapsed num" data-tip="Время текущего хода">{longDur(elapsed * 1000)}</span>}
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
export const TurnFiles = memo(TurnFilesView, (p, n) => p.cwd === n.cwd && p.partial === n.partial && sameMsgs(p.msgs, n.msgs))
