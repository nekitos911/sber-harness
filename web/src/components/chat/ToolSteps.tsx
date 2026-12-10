import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Bot, Brain, Check, Eye, LoaderCircle, Pencil, Plug, Search, ShieldCheck, Sparkles, SquareTerminal, Wrench } from 'lucide-react'
import { api, apiBlobUrl, errorText, qs } from '../../api'
import { openSession, useFeature } from '../../store'
import { basename } from '../../lib/format'
import { mcpParts, obj, pathOf, runImages, safeToolInput, safeToolText, shellCommand, shellDetails, toolKind } from '../../lib/toolRun'
import { emptyInput, fileEdit, summarizeInput } from '../../lib/toolcall'
import { useElapsed } from '../../lib/live'
import type { DiffLine } from '../../lib/diff'
import type { Message, ToolCall } from '../../types'
import { DiffLines } from '../DiffLines'
import { openFile } from '../WorktreeMenu'
import { Disclosure } from '../ui'
import { isSubagentTool } from './SubagentCard'

/** 14 с · 1 мин 20 с · 2 ч 5 мин */
export function longDur(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} с`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m} мин ${s % 60} с` : `${m} мин`
  return m % 60 ? `${Math.floor(m / 60)} ч ${m % 60} мин` : `${Math.floor(m / 60)} ч`
}

/** A thought, folded: «Размышлял 11 с» (live while thinking); the text is one click away. */
export function ThoughtBlock({ m, until }: { m: Message; until: number | null }) {
  const sec = useElapsed(m.at, until === null)
  const ms = until === null ? sec * 1000 : until - m.at
  return (
    <Disclosure className="msg msg-thought" summary={<><Brain className="thought-icon" aria-hidden />{until === null ? 'Размышляет' : 'Размышлял'}{(until === null || ms >= 1000) && <span className="num">{longDur(ms)}</span>}</>}>
      <div className="thought-text">{m.text}</div>
    </Disclosure>
  )
}

function stepLine(t: ToolCall): { icon: ReactNode; text: ReactNode } {
  const input = obj(t.input)
  if (isSubagentTool(t) || toolKind(t.name) === 'agent') {
    const type = [input.subagent_type, input.profile].find((x) => typeof x === 'string' && x) as string | undefined
    const what = [input.description, input.title, input.prompt, input.spec].find((x) => typeof x === 'string' && x.trim()) as string | undefined
    return { icon: <Bot />, text: <>Субагент{type ? ` ${type}` : ''}{what && <span className="muted">: {what.split('\n')[0].slice(0, 160)}</span>}</> }
  }
  if (/^(skill|activate_skill|use_skill)$/i.test(t.name)) return { icon: <Sparkles />, text: <>Навык {String(input.skill ?? input.name ?? '')}</> }
  const file = pathOf(t.input)
  const now = t.status === 'running' // «Читает» while it runs, «Прочитано» once done
  switch (toolKind(t.name)) {
    case 'read': return { icon: <Eye />, text: <>{now ? 'Читает' : 'Прочитано'} <span className="mono">{file ? safeToolText(basename(file)) : safeToolText(summarizeInput(t.input))}</span></> }
    case 'edit': {
      const e = fileEdit(t.input)
      return { icon: <Pencil />, text: <>{now ? 'Изменяет' : 'Изменено'} <span className="mono">{file ? safeToolText(basename(file)) : safeToolText(summarizeInput(t.input))}</span>{e && <span className="diff-stat num"> <span className="add">+{e.added}</span> <span className="del">−{e.removed}</span></span>}</> }
    }
    case 'shell': return { icon: <SquareTerminal />, text: <span className="mono">{shellCommand(t.input) || 'Команда'}</span> }
    case 'search': {
      const query = safeToolText(String(input.pattern ?? input.query ?? input.path ?? ''))
      return { icon: <Search />, text: <>Поиск{query && <> <span className="mono">{query}</span></>}</> }
    }
    case 'mcp': {
      const [server, tool] = mcpParts(t.name)
      const args = safeToolInput(t.input)
      return { icon: <Plug />, text: <>{server && `${server} / `}{tool} {args !== '{}' && <span className="mono muted">{args.slice(0, 160)}</span>}</> }
    }
    default: return { icon: <Wrench />, text: <><span className="mono">{t.name === 'tool' ? 'Вызов инструмента' : t.name}</span> <span className="muted">{emptyInput(t.input) ? '' : safeToolText(summarizeInput(t.input))}</span></> }
  }
}

/** A sub-agent's chat: the built-in one's virtual chat, or a harness worker's (worker_run / agent answer `{ sessionId }`). */
const subChat = (t: ToolCall) => t.subSessionId
  ?? (/(^|__)(worker_run|worker_start|agent)$/.test(t.name) && t.output ? /"sessionId"\s*:\s*"([^"]+)"/.exec(t.output)?.[1] ?? null : null)

const editLines = (e: NonNullable<ReturnType<typeof fileEdit>>): DiffLine[] =>
  e.lines.map((l) => ({ kind: l.kind === '+' ? 'add' : l.kind === '-' ? 'del' : 'ctx', text: safeToolText(l.text), old: null, new: null }))

const STATUS = { running: 'Выполняется', error: 'Ошибка', ok: 'Готово' } as const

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
    <pre tabIndex={0} aria-label="Вывод" data-error={failed}>{expanded ? text : preview}</pre>
    {long && <button type="button" className="step-link" aria-expanded={expanded} disabled={loading}
      onClick={() => expanded ? setExpanded(false) : void showAll()}>
      {loading ? 'Загрузка…' : expanded ? 'Свернуть вывод' : 'Показать весь вывод'}
    </button>}
    {error && <span className="field-error" role="status">{error}</span>}
  </>
}

function StepDetails({ message, output, status }: { message: Message; output: string; status: ToolCall['status'] }) {
  const t = message.tool!
  const e = toolKind(t.name) === 'edit' ? fileEdit(t.input) : null
  const args = toolKind(t.name) === 'shell' && shellCommand(t.input)
    ? Object.fromEntries(Object.entries(obj(t.input)).filter(([key]) => key !== 'command' && key !== 'cmd'))
    : t.input
  return (
    <div className="step-details">
      {e ? <DiffLines lines={editLines(e)} numbers={false} limit={400} label={`Изменения ${safeToolText(basename(e.file))}`} />
        : !emptyInput(args) && <pre tabIndex={0} aria-label="Аргументы">{safeToolInput(args, true)}</pre>}
      {output || t.outputTruncated
        ? <ToolOutput message={message} output={output} failed={status === 'error'} />
        : status !== 'running' && <p className="muted tool-noinput">Нет вывода</p>}
    </div>
  )
}

export function ToolStep({ m, standalone = false }: { m: Message; standalone?: boolean }) {
  const t = m.tool!
  const shell = toolKind(t.name) === 'shell'
  const detail = shell ? shellDetails(t) : { status: t.status, exitCode: undefined, durationMs: t.durationMs, output: t.output ?? '' }
  const { status, exitCode, durationMs } = detail
  const { icon, text } = stepLine({ ...t, status })
  const sub = subChat(t)
  const running = status === 'running'
  const duration = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0
    ? durationMs < 1000 ? `${Math.round(durationMs)} мс` : longDur(durationMs)
    : null
  return (
    <div className={standalone ? 'msg step step-standalone' : 'step'} data-mid={standalone ? undefined : m.id}
      data-current={running || undefined} data-error={status === 'error' || undefined}>
      <Disclosure
        chevron="end"
        summary={<>
          <span className="step-icon" aria-hidden>{running ? <LoaderCircle className="spinner" /> : icon}</span>
          <span className={shell ? 'step-text step-command' : 'step-text ellipsis'}>{text}</span>
          <span className="step-meta">
            {t.autoApproved && <span className="step-approval" role="img" aria-label="Разрешено автоматически" title="Разрешено автоматически"><ShieldCheck size={12} aria-hidden /></span>}
            <span className={status === 'error' && exitCode === undefined ? 'step-status' : 'sr-only'} data-status={status}>{STATUS[status]}</span>
            {exitCode !== undefined && <span className="num step-exit" data-failed={status === 'error' || undefined}>код {exitCode}</span>}
            {exitCode !== undefined && duration && <span aria-hidden>·</span>}
            {duration && <span className="num">{duration}</span>}
            {status === 'ok' && exitCode === undefined && <Check className="step-check" aria-hidden />}
          </span>
        </>}
      >
        <StepDetails message={m} status={status} output={shell ? detail.output : safeToolText(detail.output)} />
      </Disclosure>
      {sub && <button type="button" className="step-link" onClick={() => openSession(sub)}>Открыть чат субагента</button>}
    </div>
  )
}

/** Expanded rows stay in transcript order, with independent disclosure for each result. */
export function StepList({ msgs, live }: { msgs: Message[]; live: boolean }) {
  return (
    <div className="tool-steps">
      {msgs.map((m, i) => m.kind === 'thought'
        ? <div key={m.id} className="step step-thought" data-mid={m.id}><ThoughtBlock m={m} until={msgs[i + 1]?.at ?? (live ? null : m.at)} /></div>
        : <ToolStep key={m.id} m={m} />)}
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
