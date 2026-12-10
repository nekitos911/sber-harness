import { memo, useState, type MouseEvent } from 'react'
import { Bot, Check, Copy, ExternalLink, FileText, FolderOpen, GitCompare, LoaderCircle, PlugZap, TriangleAlert, X } from 'lucide-react'
import { tryApi } from '../../api'
import { openSession, useFeature, useStore } from '../../store'
import { openFile } from '../WorktreeMenu'
import { basename, fullTime } from '../../lib/format'
import { openChatFileDiff, openRecordedFileDiff } from '../../lib/git'
import { fileEdit, summarizeInput, type FileEdit } from '../../lib/toolcall'
import { parseDiff, type DiffFile, type DiffLine } from '../../lib/diff'
import type { Message, ToolCall } from '../../types'
import { Markdown } from '../Markdown'
import { showPastes } from '../../lib/pastedText'
import { PastedTextChip } from './PastedTextChip'
import { toPerson } from '../../lib/toolcall'
import { DiffLines } from '../DiffLines'
import { Button, Disclosure, IconButton, PointMenu } from '../ui'
import { fileMenuItems } from './Turn'
import { isSubagentTool, SubagentCard } from './SubagentCard'
import { ThoughtBlock, Thumb, ToolStep } from './ToolSteps'
import { isImagePath, splitAttachments } from '../../lib/attachments'
import { safeToolText, toolKind } from '../../lib/toolRun'
import { useActionJob } from '../../lib/jobs'
import { reconnectMcp } from '../../lib/sessionActions'
import { MessageQuestion, PermissionCard } from './Attention'
import { hookDiagnostic } from '../../lib/hookDiagnostic'
import { errorDiagnostic } from '../../lib/errorDiagnostic'
import { ErrorDetails } from './ErrorDetails'
import { HookFailure } from './HookFailure'

/** `until`: for a thought, when it ended (null = still thinking); the thought shows how long it took. */
export const MessageItem = memo(function MessageItem({ m, fresh = false, until, count }: { m: Message; fresh?: boolean; until?: number | null; count?: number }) {
  const launcher = useStore((s) => m.kind === 'error' || m.kind === 'system' ? s.sessions.find((session) => session.id === m.sessionId)?.launcherId : null)
  const hook = !m.action && !m.link ? hookDiagnostic(m, launcher) : null
  // An `ask` with options (from this agent or a worker) is a question card like the CLI's own question tool.
  const body = hook ? <HookFailure diagnostic={hook} /> : m.kind === 'thought' ? <ThoughtBlock m={m} until={until === undefined ? m.at : until} />
    : m.options?.length && m.kind !== 'permission' ? <MessageQuestion m={m} />
      : m.kind === 'system' ? <><SystemNote text={m.text} count={count} contextCompactions />{m.link && <LinkButton href={m.link} />}<ReconnectButton m={m} /></>
        : <MessageBody m={m} launcher={launcher} />
  // Messages that arrive while the chat is open fade in; the loaded history does not replay.
  return (
    <div className="msg-wrap" data-kind={m.kind} data-mid={m.id} data-enter={fresh || undefined}>
      {body}
    </div>
  )
})

function MessageBody({ m, launcher }: { m: Message; launcher?: string | null }) {
  switch (m.kind) {
    case 'user': return <UserMessage m={m} />
    case 'assistant': return <div className="msg msg-assistant"><Markdown text={m.text} contextCompactions /></div>
    case 'thought': return <ThoughtBlock m={m} until={m.at} />
    case 'tool': return m.tool ? <ToolCard tool={m.tool} sessionId={m.sessionId} m={m} /> : null
    case 'error': {
      if (m.action === 'pick-model') return <PickModelError m={m} />
      const { summary, details, metadata } = errorDiagnostic(m, launcher)
      return <div className="msg msg-error">
        <div role="alert">{summary}{m.link && <LinkButton href={m.link} />}</div>
        <ErrorDetails text={details} metadata={metadata} />
      </div>
    }
    case 'system': return <>{<SystemNote text={m.text} contextCompactions />}{m.link && <LinkButton href={m.link} />}<ReconnectButton m={m} /></>
    case 'question': return <MessageQuestion m={m} />
    case 'permission': return m.permission ? <PermissionCard m={m} /> : <SystemNote text={m.text} />
  }
}

/** Beside the harness's «MCP-серверы не подключились» note: the «Переподключить MCP» it tells about, one click away. */
function ReconnectButton({ m }: { m: Message }) {
  const on = useFeature('agent-reconnect')
  const job = useActionJob(`restart:${m.sessionId}`)
  if (!on || !m.text.includes('Переподключить MCP')) return null
  return (
    <Button size="sm" className="link-btn-out" icon={<PlugZap />} busy={!!job && !job.error} disabled={!!job?.error}
      onClick={() => void reconnectMcp({ id: m.sessionId })} tip="Перезапустить процесс агента: MCP-серверы подключатся заново, контекст чата сохранится">
      {job?.error ? 'Проверьте результат' : job ? 'Переподключаем…' : 'Переподключить MCP'}
    </Button>
  )
}

/** An attached file: a click opens it in its program; the folder button shows where it lies. */
function FileChip({ path, n }: { path: string; n: number }) {
  const can = useFeature('open-file')
  if (!can) return <span className="chip" data-tip={path}><FileText aria-hidden />#{n} {basename(path)}</span>
  return (
    <span className="chip file-chip">
      <button type="button" className="file-chip-open" data-tip={`Открыть: ${path}`} onClick={() => openFile(path)}><FileText aria-hidden /><span className="muted num">#{n}</span> {basename(path).replace(/^\d{8}-\d{6}-/, '')}</button>
      <button type="button" className="file-chip-dir" aria-label={`Показать ${basename(path)} в папке`} data-tip="Показать в папке" onClick={() => openFile(path, 'reveal')}><FolderOpen aria-hidden /></button>
    </span>
  )
}

function UserMessage({ m }: { m: Message }) {
  const sender = useStore((s) => (m.from && m.from !== 'user' ? s.sessions.find((x) => x.id === m.from) : undefined))
  const fromOther = m.from && m.from !== 'user'
  const session = useStore((s) => s.sessions.find((x) => x.id === m.sessionId))
  const cwd = session?.cwd ?? ''
  const pasted = showPastes(m.displayText ?? m.text)
  const { text: raw, paths } = splitAttachments(pasted.text)
  // the «[harness]» tag is for the agent (its rules look for it); the person sees «от харнесса» above instead
  const fromHarness = m.from === 'harness'
  const clipOnly = pasted.refs.length === 1 && raw.trim() === '«Вставленный текст»'
  const text = clipOnly ? '' : fromHarness ? raw.replace(/^\s*\[harness\]\s*/, '').replace(/(\r?\n)\s*\[harness\]\s*/g, '$1') : raw
  if (sender && !m.clientMessageId) {
    const intent = m.teamIntent ?? (session?.parentId === sender.id && m.turn === 1 ? 'assignment' : 'message')
    const label = { assignment: 'Поручение', message: 'Сообщение', report: 'Отчёт', question: 'Вопрос' }[intent]
    const preview = (text.match(/^## Задание\s*\n([^\n]+)/m)?.[1] || text.replace(/^\[harness\] Message from [^\n]*?:\s*/, '')).trim().split(/\r?\n/, 1)[0]
    return <Disclosure className="team-message" label={`${label} от ${sender.title || sender.id}`}
      summary={<><Bot aria-hidden /><strong>{label}</strong><span className="ellipsis">{preview}</span></>}
      actions={<button type="button" className="team-sender" title="Открыть чат отправителя" onClick={() => openSession(sender.id)}>
        {sender.title || sender.id}
      </button>}>
      <div className="team-message-body">
        <Markdown text={text} />
        {paths.map((path, i) => <FileChip key={path} path={path} n={i + 1} />)}
        {m.command && <Disclosure summary={`Команда /${m.command.name}`}><Markdown text={m.command.text} /></Disclosure>}
      </div>
    </Disclosure>
  }
  return (
    <div className="msg msg-user" data-tip={fullTime(m.at)}>
      {fromOther && (
        <div className="msg-from">
          {m.agentMessage?.priority === 'important' ? 'Важное сообщение от ' : 'от '}
          {sender
            ? <button type="button" className="chip" onClick={() => openSession(sender.id)}>{sender.title}</button>
            : fromHarness ? <span className="chip">харнесса</span> : <span className="chip chip-mono">{m.from}</span>}
        </div>
      )}
      {(paths.length > 0 || pasted.refs.length > 0) && (
        <div className="msg-atts" aria-label="Вложения">
          {pasted.refs.map((clip, i) => <PastedTextChip key={clip.owner + ':' + clip.id} clip={clip} number={pasted.refs.length > 1 ? i + 1 : undefined} />)}
          {paths.map((p, i) => (isImagePath(p) && cwd
            ? <Thumb key={p} cwd={cwd} path={p} number={i + 1} />
            : <FileChip key={p} path={p} n={i + 1} />))}
        </div>
      )}
      {text && (fromOther && text.split('\n').length > 12
        ? <Disclosure className="msg-command" summary={<span className="muted">{text.split('\n').find((l) => l.trim())?.slice(0, 140)} · задание, {text.split('\n').length} строк</span>}>
            <Markdown text={text} />
          </Disclosure>
        : <Markdown text={text} />)}
      {m.deliveryState && (m.deliveryState !== 'completed' || m.deliveryVia === 'mcp') && <div className="msg-delivery muted" role="status">{{
        queued: 'Ожидает отправки',
        dispatching: m.deliveryVia === 'mcp' ? 'Ждём подтверждения доставки через инструмент Harness' : 'Передаём сообщение агенту',
        cli_activity: 'Агент начал отвечать',
        completed: m.deliveryVia === 'mcp' ? 'Доставлено в текущем ходе' : 'Ход с сообщением завершён',
        cancelled: 'Сообщение отменено до передачи',
        unknown_delivery: 'Результат доставки неизвестен',
      }[m.deliveryState]}</div>}
      {m.deliveryState === 'dispatching' && m.clientMessageId && m.deliveryVia !== 'mcp' && (
        <button type="button" className="link-btn" onClick={() => void tryApi('DELETE', `/sessions/${encodeURIComponent(m.sessionId)}/delivery/${encodeURIComponent(m.clientMessageId!)}`, undefined, { timeoutMs: 5000, allowDisconnected: true })}>Отменить до передачи</button>
      )}
      {m.command && (
        // what the agent got for «/name …»: the command's own text with the arguments in it, as the CLI sends it
        <Disclosure className="msg-command" summary={<span className="muted" data-tip={m.command.file}>Текст команды /{m.command.name} · {m.command.text.split('\n').length} строк</span>}>
          <div className="md-preview"><Markdown text={m.command.text} /></div>
        </Disclosure>
      )}
    </div>
  )
}

/** System lines: "⚠ …" is a warning (amber, not an error); "MCP: a ✓, b ✗" is a compact status line. */
function SystemNote({ text, count, contextCompactions = false }: { text: string; count?: number; contextCompactions?: boolean }) {
  const t = text.trim()
  if (t.startsWith('⚠')) {
    return (
      <div className="msg msg-warn" role="note">
        <TriangleAlert aria-hidden />
        <span>{t.replace(/^⚠️?\s*/, '')}{count && count > 1 && <span className="warn-count num"> ×{count}</span>}</span>
      </div>
    )
  }
  const mcp = /^MCP:\s*(.+)$/.exec(t)
  if (mcp && !t.includes('\n')) {
    const items = mcp[1].split(',').map((x) => x.trim()).filter(Boolean)
    return (
      <div className="msg msg-mcp" aria-label="Состояние MCP-серверов">
        <span className="muted">MCP</span>
        {items.map((x) => {
          const bad = /✗|×|fail/i.test(x)
          return (
            <span key={x} className="mcp-item" data-bad={bad || undefined} data-tip={bad ? 'не запустился' : 'работает'}>
              {bad ? <X aria-hidden /> : <Check aria-hidden />}
              {x.replace(/\s*[✓✔✗×]\s*$/, '')}
            </span>
          )
        })}
      </div>
    )
  }
  return <div className="msg msg-system"><Markdown text={text} contextCompactions={contextCompactions} /></div>
}

const OUTPUT_LIMIT = 20_000

/**
 * A unified diff printed by an edit tool itself (e.g. an apply_patch result). Never a command's output: `git show` /
 * `git diff` of an old commit (the agent reading history) drawn as «Создан …» looked like the agent changing files.
 */
function outputDiff(tool: ToolCall): DiffFile | null {
  const out = tool.output
  if (toolKind(tool.name) !== 'edit') return null
  if (!out || !/^@@ -\d/m.test(out) || !/^(\+\+\+|---) /m.test(out)) return null
  const [f] = parseDiff(out)
  return f && f.lines.length ? f : null
}

const editLines = (e: FileEdit): DiffLine[] =>
  e.lines.map((l) => ({ kind: l.kind === '+' ? 'add' : l.kind === '-' ? 'del' : 'ctx', text: safeToolText(l.text), old: null, new: null }))

function ToolCard({ tool, sessionId, m }: { tool: ToolCall; sessionId: string; m: Message }) {
  if (isSubagentTool(tool)) return <SubagentCard tool={tool} sessionId={sessionId} at={m?.at} />
  // the agent writing to the person (send_message to: user): a message in the chat, not a tool step to unfold
  const sent = toPerson(tool)
  if (sent) return <div className="msg agent-to-you"><div className="tool-label">Агент пишет вам</div><Markdown text={sent} /></div>
  if (tool.bgShell) return <ShellCard tool={tool} shell={tool.bgShell} />
  const edit = fileEdit(tool.input)
  if (edit) return <EditBlock tool={tool} sessionId={sessionId} recordedId={tool.status !== 'error' ? m.id : undefined} file={edit.file} created={edit.created} added={edit.added} removed={edit.removed} lines={editLines(edit)} />
  const out = outputDiff(tool)
  if (out) return <EditBlock tool={tool} sessionId={sessionId} file={out.path} created={out.status === 'added'} added={out.added} removed={out.removed} lines={out.lines.map((line) => ({ ...line, text: safeToolText(line.text) }))} />
  return <ToolStep m={m} standalone />
}

function ToolStatus({ status }: { status: ToolCall['status'] }) {
  if (status === 'running') return <LoaderCircle className="tool-st spinner" data-s="running" aria-label="выполняется" />
  if (status === 'error') return <X className="tool-st" data-s="error" aria-label="ошибка" />
  return <Check className="tool-st" data-s="ok" aria-label="готово" />
}

const SHELL_STATE: Record<string, string> = { running: 'работает в фоне', completed: 'закончилась', failed: 'ошибка', cancelled: 'отменена', canceled: 'отменена', killed: 'убита', lost: 'оборвалась' }

/** A command started in the background: works on after its call answered; its end wakes the agent (the harness tells it). */
function ShellCard({ tool, shell }: { tool: ToolCall; shell: NonNullable<ToolCall['bgShell']> }) {
  const running = shell.state === 'running'
  const bad = !running && (shell.state !== 'completed' || (shell.exitCode != null && shell.exitCode !== 0))
  return (
    <Disclosure
      className="msg tool"
      chevron="end"
      defaultOpen={running}
      summary={<>
        <ToolStatus status={running ? 'running' : bad ? 'error' : 'ok'} />
        <span className="tool-name">Фоновая команда</span>
        <span className="tool-sum ellipsis">{shell.command ?? summarizeInput(tool.input)}</span>
        <span className="muted">{SHELL_STATE[shell.state] ?? shell.state}{shell.exitCode != null ? ` · код ${shell.exitCode}` : ''}</span>
      </>}
    >
      <div className="tool-body" data-s={running ? 'running' : bad ? 'error' : 'ok'}>
        {running && <p className="muted">Харнесс следит за ней: когда закончится, агент получит итог сообщением.</p>}
        {shell.tail && <><div className="tool-label">Последние строки вывода</div><pre>{shell.tail}</pre></>}
        {shell.outputFile && <p className="muted ellipsis" data-tip={shell.outputFile}>Весь вывод: {shell.outputFile}</p>}
      </div>
    </Disclosure>
  )
}

interface EditProps { tool: ToolCall; sessionId: string; recordedId?: string; file: string; created: boolean; added: number; removed: number; lines: DiffLine[] }

/** A file edit as a compact diff block: «Изменён file +a −b», expand, copy, open the file's diff in the worktree. */
function EditBlock({ tool, sessionId, recordedId, file, created, added, removed, lines }: EditProps) {
  const cwd = useStore((s) => s.sessions.find((x) => x.id === sessionId)?.cwd)
  const [copied, setCopied] = useState(false)
  const copy = async (e: MouseEvent) => {
    e.preventDefault()
    try {
      await navigator.clipboard.writeText(lines.filter((l) => l.kind === 'add' || l.kind === 'ctx').map((l) => l.text).join('\n'))
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    } catch { /* clipboard blocked */ }
  }
  const openDiff = (e: MouseEvent) => {
    e.preventDefault()
    if (!cwd) return
    if (recordedId) void openRecordedFileDiff(cwd, file, [{ sessionId, messageId: recordedId }])
    else void openChatFileDiff(cwd, file)
  }
  // right click: the same file menu as a row of «Изменено N файлов» (open, reveal, copy the path, its diff)
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  const canOpen = useFeature('open-file')
  return (
    <div onContextMenu={(e) => { if (!cwd) return; e.preventDefault(); setAt({ x: e.clientX, y: e.clientY }) }}>
    {cwd && <PointMenu at={at} onClose={() => setAt(null)} items={at ? fileMenuItems(cwd, file, canOpen) : []} label={`Действия с ${basename(file)}`} />}
    <Disclosure
      className="msg tool tool-edit"
      defaultOpen={lines.length <= 16}
      chevron="end"
      summary={<>
        <ToolStatus status={tool.status} />
        <span className="tool-verb">{created ? 'Создан' : 'Изменён'}</span>
        <span className="tool-file ellipsis" data-tip={file}>{basename(file)}</span>
        <span className="diff-stat num"><span className="add">+{added}</span> <span className="del">−{removed}</span></span>
      </>}
      actions={<>
        {cwd && <IconButton size="sm" label={recordedId ? `Дифф на момент правки ${basename(file)}` : `Текущий дифф Git ${basename(file)}`} icon={<GitCompare />} onClick={openDiff} />}
        <IconButton size="sm" label={copied ? 'Скопировано' : 'Копировать новый текст'} icon={copied ? <Check /> : <Copy />} onClick={copy} />
      </>}
    >
      <DiffLines lines={lines} numbers={lines.some((l) => l.new !== null)} limit={400} label={`Изменения ${basename(file)}`} />
      {tool.status === 'error' && tool.output && <pre className="tool-err">{safeToolText(tool.output).slice(0, OUTPUT_LIMIT)}</pre>}
    </Disclosure>
    </div>
  )
}

export function LinkButton({ href, label = 'Открыть ссылку' }: { href: string; label?: string }) {
  return <a className="btn btn-sm link-btn-out" href={href} target="_blank" rel="noreferrer noopener" data-tip={href}><ExternalLink />{label}</a>
}

/** The chosen model is not in the backend catalogue: pick another (opens the composer picker) or retry. */
function PickModelError({ m }: { m: Message }) {
  const lastUser = useStore((s) => [...(s.messages[m.sessionId] ?? [])].reverse().find((x) => x.kind === 'user' && (!x.from || x.from === 'user'))?.text)
  const [busy, setBusy] = useState(false)
  const retry = async () => {
    if (!lastUser) return
    setBusy(true)
    await tryApi('POST', `/sessions/${encodeURIComponent(m.sessionId)}/messages`, { text: lastUser })
    setBusy(false)
  }
  return (
    <div className="msg msg-error error-card" role="alert">
      <span>{m.text}</span>
      <div className="row">
        <button type="button" className="btn btn-sm" onClick={() => window.dispatchEvent(new CustomEvent('harness:pick-model', { detail: m.sessionId }))}>Выбрать другую модель</button>
        <button type="button" className="btn btn-sm" disabled={!lastUser || busy} onClick={() => void retry()}>{busy ? 'Отправляем…' : 'Повторить'}</button>
      </div>
    </div>
  )
}
