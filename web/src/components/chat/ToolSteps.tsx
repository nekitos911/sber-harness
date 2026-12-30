import { StopCommand } from './StopActivity'
import { shellResultNotice } from '../../../../server/command-tools.js'
import { commandPreview } from '../../lib/commandPreview'
import { stepDiagnostic } from '../../lib/toolDiagnostics'
import { BackgroundOutput } from './BackgroundOutput'
import { ChatMail } from './ChatMail'
import { sentMail } from './mailView'
import { createContext, memo, useContext, useMemo, useRef, useState, type ReactNode } from 'react'
import { Bot, Brain, Check, CircleHelp, CircleMinus, CircleX, Clock, Eye, FileText, Globe, LoaderCircle, Pencil, Plug, Search, ShieldCheck, Sparkles, Square, SquareTerminal, Wrench } from 'lucide-react'
import { api, errorText } from '../../api'
import { openSession, openTab, useFeature, useStore, wtKey } from '../../store'
import { shellActivityDetail } from '../../lib/overview'
import { shellObservation } from '../../lib/backgroundProgress'
import { basename, fullTime } from '../../lib/format'
import { openChatFile } from '../../lib/git'
import { backgroundStatus, harnessActionLabel, harnessMethod, keepNotice, mcpFailure, mcpParts, missingEditTarget, missingToolResult, obj, pathOf, runImages, safeToolInput, safeToolText, shellCommand, shellDetails, shellPreview, skillKind, skillName, toolKind, toolResolution, toolStatus, webQuery, type ToolStepMessage } from '../../lib/toolRun'
import { emptyInput, summarizeInput } from '../../lib/toolcall'
import { chatDiff, chatEditSummary } from '../../lib/chatDiff'
import { useElapsed } from '../../lib/live'
import type { Message, ToolCall } from '../../types'
import { ChatDiff } from './ChatDiff'
import { ChatAttachment } from './ChatAttachment'
import { Disclosure } from '../ui'
import { CopyTextButton } from './MessageActions'
import { isSubagentTool } from './SubagentCard'

export const CHAT_MODES = { normal: 'Обычный', detailed: 'Подробный', diagnostic: 'Диагностический' } as const
export type ChatMode = keyof typeof CHAT_MODES
export const ChatModeContext = createContext<ChatMode>('normal')

/** 14 с · 1 мин 20 с · 2 ч 5 мин */
export function longDur(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} с`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m} мин ${s % 60} с` : `${m} мин`
  return m % 60 ? `${Math.floor(m / 60)} ч ${m % 60} мин` : `${Math.floor(m / 60)} ч`
}

/** A thought, folded: «Размышлял 11 с» (live while thinking); the text is one click away. */
export const ThoughtBlock = memo(function ThoughtBlock({ m, until, continuation, reveal }: {
  m: Message; until: number | null; continuation?: Message[]; reveal?: string
}) {
  const sec = useElapsed(m.at, until === null)
  const ms = until === null ? sec * 1000 : until - m.at
  const [open, setOpen] = useState(!!reveal)
  const [previous, setPrevious] = useState(reveal)
  if (previous !== reveal) { setPrevious(reveal); if (reveal) setOpen(true) }
  return (
    <Disclosure className="msg msg-thought" chevron="end" open={open} onToggle={setOpen} summary={<><Brain className="thought-icon" aria-hidden />
      <span className="thought-label">{until === null ? 'Размышления' : 'Размышлял'}{(until === null || ms >= 1000) && <> · <span className="num">{longDur(ms)}</span></>}</span></>}>
      <div className="thought-text">{m.text}</div>
      {continuation?.map((row) => <div key={row.id} className="thought-text" data-mid={row.id}>{row.text}</div>)}
    </Disclosure>
  )
})

function stepLine(t: ToolCall, diagnostic: boolean): { icon: ReactNode; text: ReactNode } {
  const input = obj(t.input)
  if (isSubagentTool(t) || toolKind(t.name) === 'agent') {
    const type = [input.subagent_type, input.profile].find((x) => typeof x === 'string' && x) as string | undefined
    const what = [input.description, input.title].find((x) => typeof x === 'string' && x.trim()) as string | undefined
    return { icon: <Bot />, text: <>Субагент{type ? ` ${type}` : ''}{what && <span className="muted">: {what.split('\n')[0].slice(0, 160)}</span>}</> }
  }
  const skill = skillKind(t)
  if (skill) {
    const name = skillName(t)
    const offset = input.offset ?? input.nextOffset
    const label = diagnostic ? safeToolText(t.name) : skill === 'delivery' ? harnessActionLabel('workflow_skill') : 'Вызов навыка'
    return { icon: <Sparkles />, text: <>{label}{name && ' · ' + safeToolText(name)}
      {skill === 'delivery' && typeof offset === 'number' && offset > 0 && ' · продолжение'}</> }
  }
  const file = pathOf(t.input)
  const now = t.status === 'running' // «Читает» while it runs, «Прочитано» once done
  switch (toolKind(t)) {
    case 'web': {
      const query = webQuery(t.input)
      return { icon: <Globe />, text: <>{now ? 'Ищет в интернете' : 'Поиск в интернете'}{query && <span className="muted"> · {query}</span>}</> }
    }
    case 'read': return { icon: <Eye />, text: <>{now ? 'Читает' : t.status === 'error' ? 'Чтение' : 'Прочитано'} <span className="mono">{file ? safeToolText(basename(file)) : safeToolText(summarizeInput(t.input))}</span></> }
    case 'edit': {
      const e = chatEditSummary(t)
      const path = e?.file ?? file
      return { icon: <Pencil />, text: <>{now ? 'Изменяет' : t.status === 'ok' && path ? 'Изменено' : 'Правка'} <span className="mono">{path ? safeToolText(basename(path)) : safeToolText(summarizeInput(t.input))}</span>{e && <span className="diff-stat num"> <span className="add">+{e.added}</span> <span className="del">−{e.removed}</span></span>}</> }
    }
    case 'shell': return { icon: <SquareTerminal />, text: <span className="mono">{shellPreview(t.input ?? t.displayInput, true) || t.name}</span> }
    case 'search': {
      const query = safeToolText(String(input.pattern ?? input.query ?? input.path ?? ''))
      return { icon: <Search />, text: <>Поиск{query && <> <span className="mono">{query}</span></>}</> }
    }
    case 'mcp': {
      const [server, tool] = mcpParts(t.name)
      const method = harnessMethod(t)
      if (method === 'ask') return { icon: <CircleHelp />, text: 'Вопрос пользователю' }
      if (server === 'onework' && tool === 'sbertrack_getIssue') return { icon: <Plug />, text: 'OneWork · Получение задачи' }
      const target = [input.key, input.path, input.file_path].find((v) => typeof v === 'string') as string | undefined
      if (!diagnostic && method) {
        const label = harnessActionLabel(method, input)
        return { icon: <Wrench />, text: <>{label}{target && <span className="muted"> · {safeToolText(target)}</span>}</> }
      }
      return { icon: <Plug />, text: <>{server && `${server} / `}{tool}{target && <span className="muted"> · {safeToolText(target)}</span>}</> }
    }
    default: return { icon: <Wrench />, text: <><span className="mono">{t.name === 'tool' ? 'Вызов инструмента' : t.name}</span> <span className="muted">{emptyInput(t.input) ? '' : safeToolText(summarizeInput(t.input))}</span></> }
  }
}

/** A sub-agent's chat: the built-in one's virtual chat, or a harness worker's (worker_run / agent answer `{ sessionId }`). */
const subChat = (t: ToolCall) => t.subSessionId
  ?? (/(^|__)(worker_run|worker_start|agent)$/.test(t.name) && t.output ? /"sessionId"\s*:\s*"([^"]+)"/.exec(t.output)?.[1] ?? null : null)

const STATUS = { running: 'Выполняется', waiting: 'Уточняем статус', error: 'Ошибка', ok: 'Готово', skipped: 'Пропущено', unknown: 'Итог неизвестен', stopped: 'Остановлено' } as const

export function AutomaticPermission({ text }: { text: string }) {
  const details = safeToolText(text.trim().replace(/^Разрешено автоматически: /, ''))
  return <Disclosure className="perm-history" summary={<>
    <ShieldCheck className="ask-history-icon" aria-hidden /><span>Разрешено автоматически</span>
    <span className="ellipsis muted">{details.split(' ', 1)[0]}</span>
  </>}><div className="attention-history-body"><pre tabIndex={0}>{details}</pre><CopyTextButton text={details} /></div></Disclosure>
}

export function AutoApproval() {
  return <span className="step-approval" role="img" aria-label="Разрешено автоматически" title="Разрешено автоматически"><ShieldCheck size={12} aria-hidden /></span>
}

export function OperationStatus({ state, label }: { state: keyof typeof STATUS; label?: string }) {
  const Icon = { running: LoaderCircle, waiting: Clock, error: CircleX, ok: Check, skipped: CircleMinus, unknown: CircleHelp, stopped: Square }[state]
  return <span className="step-status" data-status={state}>
    <Icon className={state === 'running' ? 'spinner' : undefined} aria-hidden />{label || STATUS[state]}
  </span>
}

export function ToolOutput({ message, output, failed }: { message: Message; output: string; failed: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const [loaded, setLoaded] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const tool = message.tool!
  const text = loaded ?? output
  const excerpt = tool.status !== 'running' && toolKind(tool) === 'shell' ? commandPreview(text, failed) : null
  const preview = excerpt ?? (tool.status === 'running' ? text.slice(-6000).split('\n').slice(-30).join('\n')
    : text.slice(0, 6000).split('\n', 30).join('\n'))
  const long = excerpt !== null || text.length > preview.length || !!tool.outputTruncated
  const showAll = async () => {
    if (pending.current) return
    if (!tool.outputTruncated || loaded != null) { setExpanded(true); return }
    pending.current = true
    setLoading(true)
    setError('')
    try {
      const { output: raw } = await api<{ output: string | null }>('GET',
        `/sessions/${encodeURIComponent(message.sessionId)}/messages/${encodeURIComponent(message.id)}/output`)
      if (typeof raw !== 'string') throw new Error('Полный вывод недоступен')
      setLoaded(toolKind(tool) === 'shell' ? shellDetails({ ...tool, output: raw }).output : safeToolText(raw))
      setExpanded(true)
    } catch (e) { setError(errorText(e)) }
    finally { pending.current = false; setLoading(false) }
  }
  return <>
    {excerpt !== null && <small className="muted">GigaCode сократил вывод. В чате доступна только его часть.</small>}
    <div className="tool-output">
    <pre tabIndex={0} aria-label="Вывод" data-error={failed}>{expanded ? text : preview}</pre>
    <CopyTextButton text={expanded ? text : preview} what={long && !expanded ? 'видимая часть вывода' : 'вывод команды'}
      label={long && !expanded ? 'Скопировать видимую часть вывода' : 'Скопировать вывод'} />
    </div>
    {long && <button type="button" className="step-link" aria-expanded={expanded} disabled={loading}
      onClick={() => expanded ? setExpanded(false) : void showAll()}>
      {loading ? 'Загрузка…' : expanded ? 'Свернуть вывод' : excerpt !== null ? 'Показать полученный фрагмент' : 'Показать весь вывод'}
    </button>}
    {error && <span className="field-error" role="status">{error}</span>}
  </>
}

function CommandBlock({ command }: { command: string }) {
  return <div className="tool-output step-invocation">
    <pre tabIndex={0} aria-label="Команда">{command}</pre>
    <CopyTextButton text={command} what="команда" label="Скопировать команду" />
  </div>
}

const McpOutput = memo(function McpOutput({ message, failed }: { message: Message; failed: boolean }) {
  return <ToolOutput message={message} output={safeToolText(message.tool?.output ?? '')} failed={failed} />
})

function McpArguments({ message }: { message: Message }) {
  const tool = message.tool!
  const [loaded, setLoaded] = useState<string>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function load() {
    if (pending) return
    setPending(true)
    setError('')
    try {
      const path = `/sessions/${encodeURIComponent(message.sessionId)}/messages/${encodeURIComponent(message.id)}/input`
      const { input } = await api<{ input: unknown }>('GET', path)
      if (input == null) throw new Error('Аргументы недоступны')
      setLoaded(safeToolInput(input, true))
    } catch (e) { setError(errorText(e)) }
    finally { setPending(false) }
  }
  if (tool.inputDeferred && loaded == null) return <>
    <button className="step-link" type="button" disabled={pending} onClick={() => void load()}>
      {pending ? 'Загрузка…' : 'Показать аргументы'}
    </button>
    {error && <span className="field-error" role="status">{error}</span>}
  </>
  if (!tool.inputDeferred && emptyInput(tool.input)) return null
  const value = tool.inputDeferred ? loaded! : safeToolInput(tool.input, true)
  return <div className="tool-output">
    <pre tabIndex={0} aria-label="Аргументы">{value}</pre>
    <CopyTextButton text={value} label="Скопировать аргументы" what="аргументы" />
  </div>
}

const StepDetails = memo(function StepDetails({ message, status }: { message: Message; status: ToolCall['status'] }) {
  const t = message.tool!
  const file = status === 'ok' && !t.unconfirmed && !t.inputDeferred && toolKind(t) === 'read' &&
    !/^(?:readfolder|read_?many_?files)$/i.test(t.name) ? pathOf(t.input) : null
  const cwd = useStore(st => file ? st.sessions.find(s => s.id === message.sessionId)?.cwd : null, !!file)
  const streams = toolKind(t) === 'shell' ? shellDetails(t) : undefined
  const output = streams?.output ?? t.output ?? ''
  const diagnostic = useContext(ChatModeContext) === 'diagnostic'
  const e = chatDiff(t)
  const input = obj(t.input)
  const command = streams ? shellCommand(t.input ?? t.displayInput) : ''
  const directory = streams?.directory ?? input.cwd ?? input.directory ?? input.workdir ?? input.work_dir
  const args = command
    ? Object.fromEntries(Object.entries(input).filter(([key]) => !['command', 'cmd', 'cwd', 'directory', 'workdir', 'work_dir'].includes(key)))
    : t.input
  return (
    <div className="step-details">
      {file && cwd && safeToolText(file) === file && !/^(?:[\\/]{2}|\w+:\/\/)|[\r\n\0]/.test(file) &&
        <button type="button" className="step-read-file link" data-tip={'Открыть текущую версию в редакторе\n' + file}
          aria-label={'Открыть файл ' + basename(file)} onClick={() => void openChatFile(cwd, file)}>
          <FileText aria-hidden />Открыть файл<span className="mono ellipsis">{basename(file)}</span>
        </button>}
      {command && <CommandBlock command={command} />}
      {streams && !command && status === 'error' && !t.inputDeferred &&
        <p className="muted tool-noinput">Агент не передал текст команды. Инструмент — {t.name}.</p>}
      {e && <ChatDiff file={e.file} lines={e.lines} />}
      {e?.replacesOutput ? null : streams?.stderr && !t.outputTruncated && output.length <= 6000 && output.split('\n', 31).length <= 30
        ? <>
          {streams.stdout && <pre tabIndex={0} aria-label="Стандартный вывод">{streams.stdout}</pre>}
          <pre tabIndex={0} aria-label="Поток ошибок" data-error={status === 'error'}>{streams.stderr}</pre>
          <CopyTextButton text={output} what="вывод команды" label="Скопировать вывод" />
        </> : output.trim() || t.outputTruncated
        ? <ToolOutput message={message} output={streams ? output : safeToolText(output)} failed={status === 'error'} />
        : !command && !e && status !== 'running' && <p className="muted tool-noinput">Нет вывода</p>}
      {diagnostic && <>
        <div className="step-detail-meta">{safeToolText(t.name)} · {fullTime(message.at)}
          {typeof directory === 'string' && <div className="mono">{safeToolText(directory)}</div>}
        </div>
        {!e && !emptyInput(args) && <pre tabIndex={0} aria-label="Аргументы">{safeToolInput(args, true)}</pre>}
      </>}
    </div>
  )
})

export const ActiveToolTurnContext = createContext<{ sessionId: string; turn: number } | null>(null)

export const ToolStep = memo(function ToolStep({ m, standalone = false, live: runLive, open, onToggle, defaultOpen }: { m: ToolStepMessage; standalone?: boolean; live?: boolean; open?: boolean; onToggle?: (value: boolean) => void; defaultOpen?: boolean }) {
  const t = m.tool!
  const activeTurn = useContext(ActiveToolTurnContext)
  const live = runLive ?? (activeTurn?.sessionId === m.sessionId && activeTurn.turn === m.turn)
  const [localOpen, setLocalOpen] = useState(!!defaultOpen)
  const expanded = open ?? localOpen
  const shell = toolKind(t) === 'shell'
  const shellResult = useMemo(() => shell ? shellDetails(t, 'summary') : undefined, [shell, t])
  const detail = shellResult ?? { status: toolStatus(t), exitCode: undefined, durationMs: t.durationMs, output: t.output ?? '' }
  const { exitCode, durationMs } = detail
  const status = detail.status === 'unknown' ? t.status : detail.status
  const mode = useContext(ChatModeContext)
  const { icon, text } = useMemo(() => stepLine(t.status === status ? t : { ...t, status }, mode === 'diagnostic'), [t, status, mode])
  const mcp = toolKind(t) === 'mcp'
  const diagnostic = useMemo(() => stepDiagnostic(m), [m])
  const failure = mcp && !diagnostic ? mcpFailure(t) : null
  const notice = mcp ? keepNotice(t) : null
  const question = mcp && /^mcp__harness__ask$|^harness\.ask$/i.test(t.name) && obj(t.input).question
  const running = live && status === 'running'
  const unknown = missingToolResult(t, live) || !!shellResult?.notice
  const pendingFile = unknown ? missingEditTarget(t, live) : null
  const grouped = mode === 'normal' && !standalone
  const editedFile = grouped && !unknown && status === 'ok' && toolKind(t) === 'edit'
    ? chatEditSummary(t)?.file ?? pathOf(t.input) : null
  const elapsed = useElapsed(m.at, running)
  const sub = subChat(t)
  const input = obj(t.input)
  if (!t.execution && !t.mcpIdentityConflict && (harnessMethod(t) === 'send_message' ||
      !t.mcpCall && /^(?:mcp__harness__|harness\.)?send_message$/i.test(t.name))) {
    const mail = sentMail(t, typeof input.to === 'string' ? input.to : '', unknown, m.deliveryState)
    return <ChatMail text={typeof input.body === 'string' ? input.body : ''} targets={[mail.target]} source={m.sessionId} at={m.at}
      subtype={typeof input.subtype === 'string' ? input.subtype : undefined}
      label={input.expect_reply === true ? 'Вопрос' : input.reply_to ? 'Ответ' : undefined}
      status={mail.status} receipt={mail.response} receiptId={mail.receiptId} />
  }
  const duration = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0
    ? durationMs < 1000 ? `${Math.round(durationMs)} мс` : longDur(durationMs)
    : null
  return (
    <div className={standalone ? 'msg step step-standalone' : 'step'} data-mid={standalone ? undefined : m.id}
      data-inline={standalone && !shell && !diagnostic && !unknown && !failure && !notice || undefined}
      data-current={running || undefined} data-error={(!unknown && status === 'error' && !m[toolResolution]) || undefined}>
      <Disclosure
        chevron="end" open={expanded} onToggle={onToggle ?? setLocalOpen}
        actions={editedFile && <CopyTextButton text={editedFile} label="Скопировать путь к файлу" what="путь к файлу" />}
        summary={<>
          <span className="step-icon" aria-hidden>{diagnostic?.question ? <CircleHelp /> : icon}</span>
          <span className={shell ? 'step-text step-command' : 'step-text ellipsis'}>{diagnostic ? diagnostic.title : pendingFile ? <>Правка <span className="mono">{basename(pendingFile)}</span></> : unknown && !shell && (mode === 'diagnostic' || !harnessMethod(t)) ? safeToolText(t.name) : text}</span>
          <span className="step-meta">
            {t.autoApproved && <AutoApproval />}
            {diagnostic && !unknown
              ? <OperationStatus state={diagnostic.waiting || m[toolResolution] === 'open' ? 'unknown' : m[toolResolution] ? 'ok' : status} label={diagnostic.label} />
              : grouped && shell && status === 'error' && !unknown && exitCode != null && exitCode !== 0
              ? <span className="sr-only">Ошибка команды</span>
              : shellResult?.noMatches ? <span className="muted">Совпадений нет</span>
              : !unknown && harnessMethod(t) === 'worker_done' && t.status === 'ok'
                ? failure ? <OperationStatus state="error" label="Не принят" /> : <span className="muted">Отправлен</span>
              : shellResult?.logPending ? <span className="muted">Итог в логе не найден</span> : notice ? <OperationStatus state="skipped" label="Не требуется" /> : (!shell || exitCode === undefined || status === 'error' || unknown || shellResult?.difference) &&
              <OperationStatus state={unknown ? 'unknown' : status} label={unknown ? undefined : shellResult?.difference ? 'Есть различия' : failure?.status ? `Ошибка ${failure.status}` : undefined} />}
            {exitCode !== undefined && <span className="num step-exit" data-failed={status === 'error' || undefined}>{shellResult?.notice ? 'код оболочки' : 'код'} {exitCode}</span>}
            {exitCode !== undefined && duration && <span aria-hidden>·</span>}
            {duration && <span className="num">{duration}</span>}
            {running && !duration && elapsed > 0 && <span className="num">{longDur(elapsed * 1000)}</span>}
          </span>
        </>}
      >
        {diagnostic ? <div className="step-details">
          <p>{diagnostic.description}</p>
          {diagnostic.details && <Disclosure className="mcp-receipt" chevron="end" summary={m[toolResolution] ? 'Отклонённая попытка' : 'Подробности'}>
            <p>{safeToolText(diagnostic.details)}</p>
          </Disclosure>}
          {diagnostic.receipt && !!detail.output && <Disclosure className="mcp-receipt" chevron="end" summary="Ответ инструмента">
            <McpOutput message={m} failed={false} />
          </Disclosure>}
          {mode === 'diagnostic' && <div className="step-detail-meta">{fullTime(m.at)}</div>}
        </div> : mcp ? <div className="step-details">
          {typeof question === 'string' && <p className="step-question">{safeToolText(question)}</p>}
          {failure && <strong>{failure.reason}</strong>}
          {failure?.hint && <p>{failure.hint}</p>}
          {notice && <p>{notice}</p>}
          {failure?.code && mode !== 'diagnostic'
            ? <Disclosure className="mcp-receipt" chevron="end" summary={<>Подробности <span className="mono">{failure.code}</span></>}>
              <McpOutput message={m} failed />
            </Disclosure>
            : (!notice || mode === 'diagnostic') && (detail.output || t.outputTruncated) && <McpOutput message={m} failed={!!failure} />}
          {!detail.output && !t.outputTruncated && !failure && typeof question !== 'string' && mode !== 'diagnostic' &&
            <p className="muted">{running ? 'Ожидаем ответ инструмента…' : 'Нет вывода'}</p>}
          {mode === 'diagnostic' && <>
            <div className="step-detail-meta mono">{safeToolText(t.name)} · {safeToolText(t.id)} · {fullTime(m.at)}</div>
            <McpArguments key={m.sessionId + '/' + m.id} message={m} />
          </>}
        </div> : <>
          {mode === 'diagnostic' && <p className="step-detail-meta mono">ID вызова · {safeToolText(t.id)}</p>}
          {pendingFile && <div className="step-details">
            <p>Подтверждения записи нет. Перед повтором сверьте файл с ожидаемым результатом.</p>
            <code className="step-target">{pendingFile}</code>
          </div>}
          {shellResult?.notice && <p className="chat-command-note">{shellResult.notice}</p>}
          <StepDetails message={m} status={status} />
        </>}
      </Disclosure>
      {sub && <button type="button" className="step-link" onClick={() => openSession(sub)}>Открыть чат субагента</button>}
    </div>
  )
})

/** The tool receipt ends the launch call. Only the watcher can confirm the detached process. */
export function BackgroundShellStep({ message, reveal }: { message: Message; reveal?: string }) {
  const sh = message.tool!.bgShell!
  const [open, setOpen] = useState(!!reveal)
  const [previous, setPrevious] = useState(reveal)
  if (previous !== reveal) { setPrevious(reveal); if (reveal) setOpen(true) }
  const cwd = useStore((s) => s.sessions.find((session) => session.id === message.sessionId)?.cwd)
  const connected = useStore((s) => s.conn === 'open')
  const mode = useContext(ChatModeContext)
  const elapsed = useElapsed(sh.startedAt, sh.state === 'running')
  const observation = shellObservation(sh, connected, Date.now())
  const running = observation?.live
  const lost = sh.state === 'lost'
  const observedDuration = !lost && sh.endedAt != null && sh.endedAt >= sh.startedAt ? longDur(sh.endedAt - sh.startedAt) : null
  const result = backgroundStatus(sh)
  const notice = shellResultNotice(sh)
  const difference = result === 'difference'
  const failed = result === 'error'
  const state = result === 'difference' ? 'ok' : result === 'running' && !running ? 'waiting' : result
  const detail = shellActivityDetail(message)!
  const invocation = safeToolText(detail.invocation)
  const input = obj(message.tool!.input)
  const directory = input.cwd ?? input.directory ?? input.dir_path ?? input.working_directory ?? input.workdir ?? input.work_dir
  const root = cwd && wtKey(cwd)
  const log = sh.outputFile?.replaceAll('\\', '/')
  const relative = root && log && !log.split('/').includes('..') && wtKey(log).startsWith(root.replace(/\/$/, '') + '/') ? log.slice(root === '/' ? 1 : root.length + 1) : null
  return <div className="step" data-background-shell data-current={running || undefined} data-error={failed || undefined}>
    <Disclosure open={open} onToggle={setOpen} chevron="end" summary={<>
      <span className="step-icon"><SquareTerminal aria-hidden /><span className="sr-only">Фоновая команда</span></span>
      <span className="step-text step-command">{invocation || 'Фоновая команда'}</span>
      <span className="step-meta">{message.tool?.autoApproved && <AutoApproval />}<OperationStatus state={state} label={difference ? 'Есть различия' : observation?.label} />
        {sh.exitCode != null && <span className="num step-exit" data-failed={failed || undefined}>{notice ? 'код оболочки' : 'код'} {sh.exitCode}</span>}
        {(running || observedDuration) && <span className="num">{running ? longDur(elapsed * 1000) : observedDuration}</span>}
      </span>
    </>}>
    <div className="step-details">
      <div className="shell-step-title"><strong>Фоновая команда</strong>
        <StopCommand owner={message.sessionId} id={message.id} /></div>
      {invocation && <CommandBlock command={invocation} />}
      <div className="step-detail-meta">{typeof directory === 'string' ? `Папка команды · ${safeToolText(directory)}` : cwd ? `Папка команды не указана · папка чата ${cwd}` : 'Папка команды не указана'}</div>
      <span>Запуск · {fullTime(sh.startedAt)}{sh.endedAt != null && ` · ${lost ? 'наблюдение завершено' : 'результат получен'} ${fullTime(sh.endedAt)}`}</span>
      {lost ? <span>Процесс не найден. Итог команды не получен.</span>
        : sh.exitCode == null && sh.state !== 'running' && <span>Код выхода не получен</span>}
      {notice && <span className="chat-command-note">{notice.text}</span>}
      <BackgroundOutput shell={sh} />
      {relative && cwd ? <button className="step-link" onClick={() => openTab({ kind: 'file', cwd, path: relative })}>Открыть файл лога</button>
        : sh.outputFile && <div className="mono">Файл лога · {safeToolText(sh.outputFile)}
          <CopyTextButton text={safeToolText(sh.outputFile)} label="Скопировать путь к логу" what="путь к логу" />
        </div>}
      {mode === 'diagnostic' && <div className="step-detail-meta mono">ID · {safeToolText(sh.id ?? message.tool!.id)}{sh.verifiedAt != null && ` · проверено ${fullTime(sh.verifiedAt)}`}</div>}
    </div>
  </Disclosure></div>
}

/** Expanded rows stay in transcript order, with independent disclosure for each result. */
export function StepList({ msgs, live, firstOpen, reveal }: { msgs: Message[]; live: boolean; firstOpen?: boolean; reveal?: string }) {
  const normal = useContext(ChatModeContext) === 'normal'
  return (
    <ol className="tool-steps" data-normal={normal || undefined}>
      {msgs.map((m, i) => <li key={m.id} data-note={!m.tool || undefined}>
        {!m.tool ? <div className="step" data-mid={m.id}><AutomaticPermission text={m.text} /></div>
          : m.tool.bgShell ? <div data-mid={m.id}><BackgroundShellStep message={m} reveal={m.id === reveal ? reveal : undefined} /></div>
            : <ToolStep m={m} live={live} defaultOpen={i === 0 && firstOpen} />}
      </li>)}
    </ol>
  )
}

/** Thumbnails under a run's header; only when the server can serve files (fs-raw). */
export function RunImages({ msgs, cwd }: { msgs: Message[]; cwd: string }) {
  const on = useFeature('fs-raw')
  const paths = useMemo(() => on ? runImages(msgs) : [], [on, msgs])
  if (!paths.length) return null
  return <div className="run-images">{paths.map((p) => <ChatAttachment key={p} cwd={cwd} path={p} previewOnly />)}</div>
}
