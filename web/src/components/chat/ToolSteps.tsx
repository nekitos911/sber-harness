import { StopCommand } from './StopActivity'
import { ChatMail } from './ChatMail'
import { createContext, memo, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { Bot, Brain, Check, CircleHelp, CircleX, Eye, LoaderCircle, Pencil, Plug, Search, ShieldCheck, Sparkles, Square, SquareTerminal, Wrench } from 'lucide-react'
import { api, apiBlobUrl, errorText, qs } from '../../api'
import { openSession, openTab, useFeature, useStore, wtKey } from '../../store'
import { backgroundActivityRunning, shellActivityDetail } from '../../lib/overview'
import { basename, fullTime } from '../../lib/format'
import { mcpFailure, mcpParts, missingToolResult, obj, pathOf, runImages, safeToolInput, safeToolText, shellCommand, shellDetails, shellPreview, toolKind } from '../../lib/toolRun'
import { emptyInput, fileEdit, summarizeInput } from '../../lib/toolcall'
import { useElapsed } from '../../lib/live'
import type { DiffLine } from '../../lib/diff'
import type { Message, ToolCall } from '../../types'
import { DiffLines } from '../DiffLines'
import { openFile } from '../WorktreeMenu'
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

function stepLine(t: ToolCall): { icon: ReactNode; text: ReactNode } {
  const input = obj(t.input)
  if (isSubagentTool(t) || toolKind(t.name) === 'agent') {
    const type = [input.subagent_type, input.profile].find((x) => typeof x === 'string' && x) as string | undefined
    const what = [input.description, input.title].find((x) => typeof x === 'string' && x.trim()) as string | undefined
    return { icon: <Bot />, text: <>Субагент{type ? ` ${type}` : ''}{what && <span className="muted">: {what.split('\n')[0].slice(0, 160)}</span>}</> }
  }
  if (/^(skill|activate_skill|use_skill)$/i.test(t.name)) return { icon: <Sparkles />, text: <>Навык {String(input.skill ?? input.name ?? '')}</> }
  const file = pathOf(t.input)
  const now = t.status === 'running' // «Читает» while it runs, «Прочитано» once done
  switch (toolKind(t.name)) {
    case 'read': return { icon: <Eye />, text: <>{now ? 'Читает' : t.status === 'error' ? 'Чтение' : 'Прочитано'} <span className="mono">{file ? safeToolText(basename(file)) : safeToolText(summarizeInput(t.input))}</span></> }
    case 'edit': {
      const e = fileEdit(t.input)
      return { icon: <Pencil />, text: <>{now ? 'Изменяет' : t.status === 'error' ? 'Правка' : 'Изменено'} <span className="mono">{file ? safeToolText(basename(file)) : safeToolText(summarizeInput(t.input))}</span>{e && <span className="diff-stat num"> <span className="add">+{e.added}</span> <span className="del">−{e.removed}</span></span>}</> }
    }
    case 'shell': return { icon: <SquareTerminal />, text: <span className="mono">{shellPreview(t.input) || 'Команда'}</span> }
    case 'search': {
      const query = safeToolText(String(input.pattern ?? input.query ?? input.path ?? ''))
      return { icon: <Search />, text: <>Поиск{query && <> <span className="mono">{query}</span></>}</> }
    }
    case 'mcp': {
      const [server, tool] = mcpParts(t.name)
      if (server === 'Harness' && tool === 'ask') return { icon: <CircleHelp />, text: 'Вопрос пользователю' }
      if (server === 'onework' && tool === 'sbertrack_getIssue') return { icon: <Plug />, text: 'OneWork · Получение задачи' }
      const target = [input.key, input.path, input.file_path].find((v) => typeof v === 'string') as string | undefined
      return { icon: <Plug />, text: <>{server && `${server} / `}{tool}{target && <span className="muted"> · {safeToolText(target)}</span>}</> }
    }
    default: return { icon: <Wrench />, text: <><span className="mono">{t.name === 'tool' ? 'Вызов инструмента' : t.name}</span> <span className="muted">{emptyInput(t.input) ? '' : safeToolText(summarizeInput(t.input))}</span></> }
  }
}

/** A sub-agent's chat: the built-in one's virtual chat, or a harness worker's (worker_run / agent answer `{ sessionId }`). */
const subChat = (t: ToolCall) => t.subSessionId
  ?? (/(^|__)(worker_run|worker_start|agent)$/.test(t.name) && t.output ? /"sessionId"\s*:\s*"([^"]+)"/.exec(t.output)?.[1] ?? null : null)

const editLines = (e: NonNullable<ReturnType<typeof fileEdit>>): DiffLine[] =>
  e.lines.map((l) => ({ kind: l.kind === '+' ? 'add' : l.kind === '-' ? 'del' : 'ctx', text: safeToolText(l.text), old: null, new: null }))

const STATUS = { running: 'Выполняется', error: 'Ошибка', ok: 'Готово', unknown: 'Итог неизвестен', stopped: 'Остановлено' } as const

export function OperationStatus({ state, label }: { state: keyof typeof STATUS; label?: string }) {
  const Icon = { running: LoaderCircle, error: CircleX, ok: Check, unknown: CircleHelp, stopped: Square }[state]
  return <span className="step-status" data-status={state}>
    <Icon className={state === 'running' ? 'spinner' : undefined} aria-hidden />{label || STATUS[state]}
  </span>
}

function ToolOutput({ message, output, failed }: { message: Message; output: string; failed: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const [loaded, setLoaded] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const tool = message.tool!
  const text = loaded ?? output
  const preview = text.slice(0, 6000).split('\n', 30).join('\n')
  const long = text.length > preview.length || !!tool.outputTruncated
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
      setLoaded(toolKind(tool.name) === 'shell' ? shellDetails({ ...tool, output: raw }).output : safeToolText(raw))
      setExpanded(true)
    } catch (e) { setError(errorText(e)) }
    finally { pending.current = false; setLoading(false) }
  }
  return <>
    <div className="tool-output">
    <pre tabIndex={0} aria-label="Вывод" data-error={failed}>{expanded ? text : preview}</pre>
    <CopyTextButton text={expanded ? text : preview} what={long && !expanded ? 'видимая часть вывода' : 'вывод команды'}
      label={long && !expanded ? 'Скопировать видимую часть вывода' : 'Скопировать вывод'} />
    </div>
    {long && <button type="button" className="step-link" aria-expanded={expanded} disabled={loading}
      onClick={() => expanded ? setExpanded(false) : void showAll()}>
      {loading ? 'Загрузка…' : expanded ? 'Свернуть вывод' : 'Показать весь вывод'}
    </button>}
    {error && <span className="field-error" role="status">{error}</span>}
  </>
}

function StepDetails({ message, output, status, streams }: { message: Message; output: string; status: ToolCall['status']; streams?: Pick<ReturnType<typeof shellDetails>, 'directory' | 'stdout' | 'stderr'> }) {
  const t = message.tool!
  const diagnostic = useContext(ChatModeContext) === 'diagnostic'
  const e = toolKind(t.name) === 'edit' ? fileEdit(t.input) : null
  const input = obj(t.input)
  const command = toolKind(t.name) === 'shell' ? shellCommand(t.input) : ''
  const directory = streams?.directory ?? input.cwd ?? input.directory ?? input.workdir ?? input.work_dir
  const args = command
    ? Object.fromEntries(Object.entries(input).filter(([key]) => !['command', 'cmd', 'cwd', 'directory', 'workdir', 'work_dir'].includes(key)))
    : t.input
  return (
    <div className="step-details">
      {e && <DiffLines lines={editLines(e)} numbers={false} limit={400} label={`Изменения ${safeToolText(basename(e.file))}`} />}
      {streams?.stderr && !t.outputTruncated && output.length <= 6000 && output.split('\n', 31).length <= 30
        ? <>
          {streams.stdout && <pre tabIndex={0} aria-label="Стандартный вывод">{streams.stdout}</pre>}
          <pre tabIndex={0} aria-label="Поток ошибок">{streams.stderr}</pre>
          <CopyTextButton text={output} what="вывод команды" label="Скопировать вывод" />
        </> : output || t.outputTruncated
        ? <ToolOutput message={message} output={output} failed={status === 'error'} />
        : status !== 'running' && <p className="muted tool-noinput">Нет вывода</p>}
      {diagnostic && <>
        <div className="step-detail-meta">{safeToolText(t.name)} · {fullTime(message.at)}
          {typeof directory === 'string' && <div className="mono">{safeToolText(directory)}</div>}
        </div>
        {command && <><pre tabIndex={0} aria-label="Команда">{command}</pre>
          <CopyTextButton text={command} what="команда" label="Скопировать команду" /></>}
        {!e && !emptyInput(args) && <pre tabIndex={0} aria-label="Аргументы">{safeToolInput(args, true)}</pre>}
      </>}
    </div>
  )
}

export function ToolStep({ m, standalone = false, live = false, open, onToggle, defaultOpen }: { m: Message; standalone?: boolean; live?: boolean; open?: boolean; onToggle?: (value: boolean) => void; defaultOpen?: boolean }) {
  const t = m.tool!
  const [localOpen, setLocalOpen] = useState(!!defaultOpen)
  const expanded = open ?? localOpen
  const shell = toolKind(t.name) === 'shell'
  const shellResult = shell ? shellDetails(t) : undefined
  const detail = shellResult ?? { status: t.status, exitCode: undefined, durationMs: t.durationMs, output: t.output ?? '' }
  const { status, exitCode, durationMs } = detail
  const { icon, text } = stepLine({ ...t, status })
  const mode = useContext(ChatModeContext)
  const mcp = toolKind(t.name) === 'mcp'
  const failure = mcp ? mcpFailure(t) : null
  const question = mcp && /^mcp__harness__ask$|^harness\.ask$/i.test(t.name) && obj(t.input).question
  const running = live && status === 'running'
  const unknown = missingToolResult(t, live)
  const elapsed = useElapsed(m.at, running)
  const sub = subChat(t)
  const input = obj(t.input)
  if (/^(?:mcp__harness__|harness\.)?send_message$/i.test(t.name) && typeof input.body === 'string' && typeof input.to === 'string' && mode !== 'diagnostic') {
    return <ChatMail text={input.body} targets={[input.to]} source={m.sessionId}
      label={unknown ? 'Отправка не подтверждена' : running ? 'Отправка' : status === 'ok' ? 'Исходящее сообщение' : 'Не отправлено'}
      receipt={detail.output} />
  }
  const duration = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0
    ? durationMs < 1000 ? `${Math.round(durationMs)} мс` : longDur(durationMs)
    : null
  return (
    <div className={standalone ? 'msg step step-standalone' : 'step'} data-mid={standalone ? undefined : m.id}
      data-current={running || undefined} data-error={(!unknown && status === 'error') || undefined}>
      <Disclosure
        chevron="end" open={expanded} onToggle={onToggle ?? setLocalOpen}
        summary={<>
          <span className="step-icon" aria-hidden>{icon}</span>
          <span className={shell ? 'step-text step-command' : 'step-text ellipsis'}>{unknown && !shell ? safeToolText(t.name) : text}</span>
          <span className="step-meta">
            {t.autoApproved && <span className="step-approval" role="img" aria-label="Разрешено автоматически" title="Разрешено автоматически"><ShieldCheck size={12} aria-hidden /></span>}
            {(!shell || exitCode === undefined || status === 'error' || unknown) &&
              <OperationStatus state={unknown ? 'unknown' : status} label={!unknown && failure?.status ? `Ошибка ${failure.status}` : undefined} />}
            {exitCode !== undefined && <span className="num step-exit" data-failed={status === 'error' || undefined}>код {exitCode}</span>}
            {exitCode !== undefined && duration && <span aria-hidden>·</span>}
            {duration && <span className="num">{duration}</span>}
            {running && !duration && elapsed > 0 && <span className="num">{longDur(elapsed * 1000)}</span>}
          </span>
        </>}
      >
        {mcp ? <div className="step-details">
          {typeof question === 'string' && <p className="step-question">{safeToolText(question)}</p>}
          {failure && <strong>{failure.reason}</strong>}
          {(detail.output || t.outputTruncated) && <ToolOutput message={m} output={safeToolText(detail.output)} failed={!!failure} />}
          {!detail.output && !t.outputTruncated && !failure && typeof question !== 'string' && mode !== 'diagnostic' &&
            <p className="muted">{running ? 'Ожидаем ответ инструмента…' : 'Нет вывода'}</p>}
          {mode === 'diagnostic' && <>
            <div className="step-detail-meta mono">{safeToolText(t.name)} · {safeToolText(t.id)} · {fullTime(m.at)}</div>
            {!emptyInput(t.input) && <div className="tool-output">
              <pre tabIndex={0} aria-label="Аргументы">{safeToolInput(t.input, true)}</pre>
              <CopyTextButton text={safeToolInput(t.input, true)} label="Скопировать аргументы" what="аргументы" />
            </div>}
          </>}
        </div> : <>
          {mode === 'diagnostic' && <p className="step-detail-meta mono">ID вызова · {safeToolText(t.id)}</p>}
          <StepDetails message={m} status={status} output={shell ? detail.output : safeToolText(detail.output)} streams={shellResult} />
        </>}
      </Disclosure>
      {sub && <button type="button" className="step-link" onClick={() => openSession(sub)}>Открыть чат субагента</button>}
    </div>
  )
}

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
  const running = connected && sh.state === 'running' && !sh.goneAt && backgroundActivityRunning({ verifiedAt: sh.verifiedAt ?? null }, Date.now())
  const observedDuration = sh.endedAt != null && sh.endedAt >= sh.startedAt ? longDur(sh.endedAt - sh.startedAt) : null
  const failed = sh.state === 'failed' || (sh.exitCode != null && sh.exitCode !== 0)
  const state = failed ? 'error' : running ? 'running' : ['cancelled', 'canceled', 'killed'].includes(sh.state) ? 'stopped'
    : sh.state === 'completed' || sh.state === 'exited' && sh.exitCode === 0 ? 'ok' : 'unknown'
  const detail = shellActivityDetail(message)!
  const invocation = safeToolText(detail.invocation)
  const input = obj(message.tool!.input)
  const directory = input.cwd ?? input.directory ?? input.workdir ?? input.work_dir
  const root = cwd && wtKey(cwd)
  const log = sh.outputFile?.replaceAll('\\', '/')
  const relative = root && log && !log.split('/').includes('..') && wtKey(log).startsWith(root.replace(/\/$/, '') + '/') ? log.slice(root === '/' ? 1 : root.length + 1) : null
  return <div className="step" data-background-shell data-current={running || undefined} data-error={failed || undefined}>
    <Disclosure open={open} onToggle={setOpen} chevron="end" summary={<>
      <span className="step-icon"><SquareTerminal aria-hidden /><span className="sr-only">Фоновая команда</span></span>
      <span className="step-text step-command">{invocation || 'Фоновая команда'}</span>
      <span className="step-meta"><OperationStatus state={state} label={running ? 'В фоне' : undefined} />
        {sh.exitCode != null && <span className="num step-exit" data-failed={failed || undefined}>код {sh.exitCode}</span>}
        {(running || observedDuration) && <span className="num">{running ? longDur(elapsed * 1000) : observedDuration}</span>}
      </span>
    </>}>
    <div className="step-details">
      <div className="shell-step-title"><strong>Фоновая команда</strong>
        <StopCommand owner={message.sessionId} id={message.id} /></div>
      {invocation && <pre tabIndex={0} aria-label="Команда">{invocation}</pre>}
      <div className="step-detail-meta">{typeof directory === 'string' ? `Папка команды · ${safeToolText(directory)}` : cwd ? `Папка команды не указана · папка чата ${cwd}` : 'Папка команды не указана'}</div>
      <span>Запуск · {fullTime(sh.startedAt)}{sh.endedAt != null && ` · результат получен ${fullTime(sh.endedAt)}`}</span>
      {sh.exitCode == null && sh.state !== 'running' && <span>Код выхода не получен</span>}
      {sh.tail ? <pre tabIndex={0} aria-label="Последний вывод">{safeToolText(sh.tail)}</pre> : <span>Вывод пока не получен</span>}
      {relative && cwd ? <button className="step-link" onClick={() => openTab({ kind: 'file', cwd, path: relative })}>Открыть файл лога</button>
        : sh.outputFile && <div className="mono">Файл лога · {safeToolText(sh.outputFile)}
          <CopyTextButton text={safeToolText(sh.outputFile)} label="Скопировать путь к логу" what="путь к логу" />
        </div>}
      {sh.state === 'running' && <span className="muted">CLI не предоставил отдельную остановку команды.</span>}
      {mode === 'diagnostic' && <div className="step-detail-meta mono">ID · {safeToolText(sh.id ?? message.tool!.id)}{sh.verifiedAt != null && ` · проверено ${fullTime(sh.verifiedAt)}`}</div>}
    </div>
  </Disclosure></div>
}

/** Expanded rows stay in transcript order, with independent disclosure for each result. */
export function StepList({ msgs, live, firstOpen, reveal }: { msgs: Message[]; live: boolean; firstOpen?: boolean; reveal?: string }) {
  return (
    <div className="tool-steps">
      {msgs.map((m, i) => {
        if (m.tool?.bgShell) return <div key={m.id} data-mid={m.id}><BackgroundShellStep message={m} reveal={m.id === reveal ? reveal : undefined} /></div>
        return <ToolStep key={m.id} m={m} live={live} defaultOpen={i === 0 && firstOpen} />
      })}
    </div>
  )
}

export function Thumb({ cwd, path, number }: { cwd: string; path: string; number?: number }) {
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const box = useRef<HTMLDialogElement>(null)
  const canReveal = useFeature('open-file')
  useEffect(() => {
    let live = true
    let made: string | null = null
    apiBlobUrl(`/fs/raw${qs({ cwd, path })}`).then((u) => { made = u; if (live) setUrl(u); else URL.revokeObjectURL(u) }, () => { if (live) setFailed(true) })
    return () => { live = false; if (made) URL.revokeObjectURL(made) }
  }, [cwd, path])
  if (failed) return number ? <span className="chip" data-tip={path}>#{number} {basename(path)}</span> : null
  return (
    <>
      <button type="button" className="thumb" data-tip={path} onClick={() => box.current?.showModal()} disabled={!url}>
        {url ? <img src={url} alt={basename(path)} /> : <span className="thumb-wait" aria-hidden />}
        {number && <span className="att-num">#{number}</span>}
      </button>
      {url && (
        <dialog ref={box} className="lightbox" aria-label={basename(path)} onClick={() => box.current?.close()}>
          <img src={url} alt={basename(path)} />
          <span className="lightbox-name mono">{path}</span>
          {canReveal && (
            <span className="lightbox-actions">
              <button type="button" className="btn btn-sm" onClick={(e) => { e.stopPropagation(); openFile(path, 'file', cwd) }}>Открыть</button>
              <button type="button" className="btn btn-sm" onClick={(e) => { e.stopPropagation(); openFile(path, 'reveal', cwd) }}>Показать в папке</button>
            </span>
          )}
        </dialog>
      )}
    </>
  )
}

/** Thumbnails under a run's header; only when the server can serve files (fs-raw). */
export function RunImages({ msgs, cwd }: { msgs: Message[]; cwd: string }) {
  const on = useFeature('fs-raw')
  const paths = on ? runImages(msgs) : []
  if (!paths.length) return null
  return <div className="run-images">{paths.map((p) => <Thumb key={p} cwd={cwd} path={p} />)}</div>
}
