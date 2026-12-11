import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Bot, Check, LoaderCircle, MessageSquare, Radio, X } from 'lucide-react'
import { openSession, openWorktreeOverview, showPanel, useStore } from '../../store'
import { ensureMessages } from '../../ws'
import { childOfCall } from '../../lib/overview'
import type { ToolCall } from '../../types'
import { Markdown } from '../Markdown'
import { Disclosure } from '../ui'
import { backgroundRun } from '../../lib/toolRun'
import { statusText, StatusIcon } from '../bits'
import { workerName, workerPlan } from '../../lib/workerName'
import { nodeStatus } from '../../lib/planProgress'
import { summarizeInput } from '../../lib/toolcall'

type Obj = Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' ? v : '')

/** GigaCode's built-in `agent`/`fork` tool (a Task-style tool in another CLI): a sub-agent run inside this call. Harness's own
 *  managed calls carry their child chat in the receipt. */
export function isSubagentTool(tool: ToolCall) {
  const input = (tool.input ?? {}) as Obj
  // by name first: ACP sends the arguments late (or never), and a call must not switch from a step line to a card midway
  return /^(agent|fork|task)$/i.test(tool.name) || /^(mcp__harness__|harness\.)(agent|worker_run)$/.test(tool.name) || typeof input.subagent_type === 'string'
}

/**
 * A built-in sub-agent (e.g. /full-task's reviewer): who it is, what it was asked, its live activity
 * (tool.progress, auto-scrolled while expanded) and its final answer as markdown.
 */
export function SubagentCard({ tool, sessionId }: { tool: ToolCall; sessionId?: string; at?: number }) {
  const input = (tool.input ?? {}) as Obj
  const managed = /^(mcp__harness__|harness\.)(agent|worker_run)$/.test(tool.name)
  const subId = tool.subSessionId ?? (managed ? childOfCall(tool.output) : null)
  const type = str(input.subagent_type) || str(input.profile) || str(input.description)
  const modelAsked = str(input.model) || str(input.grade)
  const ask = str(input.prompt) || str(input.spec) || str(input.description)
  // run_in_background: the call answers at once while the sub-agent works outside this stream — its own output file
  // settles it, and the chat of the sub-agent gets that answer (sessions.js, watchBackground)
  const bg = backgroundRun(tool.output)
  const background = input.run_in_background === true || !!bg
  // the chat of this sub-agent says whether the work goes on: running past the parent's turn means it is still at work
  const chat = useStore((s) => (subId ? s.sessions.find((x) => x.id === subId && (!sessionId || x.parentId === sessionId)) : undefined))
  const stillRunning = chat ? chat.status === 'running' : !!tool.stillRunning
  // not named in the call: the sub-agent chat knows it (its agent file's model)
  const model = chat?.cliModel || chat?.model || modelAsked
  const plan = useStore(st => workerPlan(chat, st.sessions))
  const node = plan?.nodes.find(n => n.sessionId === chat?.id)
  const name = workerName(chat, plan)
  const outcome = node ? nodeStatus(node, chat) : chat?.report?.status === 'done' ? 'отчёт получен' : chat ? statusText(chat) : ''
  const where = chat?.worktreePath || chat?.cwd
  const running = chat ? chat.status === 'running' : tool.status === 'running' || (background && stillRunning)
  const [open, setOpen] = useState(false)
  const feed = useRef<HTMLPreElement>(null)
  // the sub-agent's own chat, read here: its latest steps under this card — the parent's chat shows the work without
  // opening the other one (its whole history stays a click away)
  const childId = chat?.id
  useEffect(() => { if (open && childId) ensureMessages(childId) }, [open, childId])
  const childSteps = useStore((s) => (open && childId ? (s.messages[childId] ?? []).filter((x) => x.kind === 'tool' || x.kind === 'assistant').slice(-8)
    .map((x) => (x.kind === 'tool' ? `› ${x.tool?.name ?? x.text} ${summarizeInput(x.tool?.input)}`.trim() : x.text.split('\n').find((l) => l.trim()) ?? ''))
    .map((l) => (l.length > 160 ? `${l.slice(0, 159)}…` : l)).join('\n') : ''))
  const progress = tool.progress?.length ? tool.progress : childSteps ? childSteps.split('\n') : []

  useLayoutEffect(() => {
    const el = feed.current
    if (el && running) el.scrollTop = el.scrollHeight
  }, [progress.length, running])

  return (
    <Disclosure
      className="msg tool tool-agent"
      open={open}
      onToggle={setOpen}
      chevron="end"
      actions={chat ? (
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => openSession(chat.id)}>
          <MessageSquare />{chat.virtual ? 'Наблюдать' : 'Открыть чат'}
        </button>
      ) : undefined}
      summary={<>
        {chat ? <StatusIcon session={chat} /> : running ? <LoaderCircle className="tool-st spinner" data-s="running" aria-label="работает" />
          : tool.status === 'error' && !chat ? <X className="tool-st" data-s="error" aria-label="ошибка" />
            : background ? <Radio className="tool-st" data-s="bg" aria-label="работал в фоне" />
              : <Check className="tool-st" data-s="ok" aria-label="вызов завершён" />}
        <Bot className="agent-ico" aria-hidden />
        <span className="agent-kind">{chat?.virtual ? 'Внутренний субагент' : chat ? 'Исполнитель' : 'Делегирование'}{type && <> <strong>{type}</strong></>}</span>
        <span className="tool-sum ellipsis" title={name.details}>{name.primary || ask.split('\n').find(l => l.trim())}</span>
        {outcome && <span className="muted">{outcome}</span>}
      </>}
    >
      <div className="agent-body">
        {model && <p className="muted">Модель · {model}</p>}
        {where && <button className="btn btn-ghost btn-sm" onClick={() => { openWorktreeOverview(where); showPanel('files') }}>Рабочее дерево</button>}
        {chat?.virtual && <p className="muted">Наблюдение за внутренним субагентом</p>}
        {chat?.report?.summary && <p>{chat.report.summary}</p>}
        {background && running && <p className="muted agent-bg-note">Выполнение в фоне</p>}
        {progress.length > 0 && (
          <pre ref={feed} className="agent-feed" aria-live={running ? 'polite' : undefined}>{progress.join('\n')}</pre>
        )}
        {running && !progress.length && <p className="muted agent-wait">Субагент запущен, ждём первых шагов…</p>}
        {tool.output && !bg && (
          <div className="agent-result" data-error={tool.status === 'error' && !chat || undefined}>
            <div className="tool-label">Ответ субагента</div>
            <Markdown text={tool.output} />
          </div>
        )}
      </div>
    </Disclosure>
  )
}
