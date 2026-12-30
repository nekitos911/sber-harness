import { memo, useContext, useEffect, useRef, useState, type MouseEvent } from 'react'
import { CornerUpLeft, Bot, Check, CircleAlert, CircleHelp, CircleMinus, Clock3, Copy, ExternalLink, GitCompare, LoaderCircle, PlugZap, RotateCcw, TriangleAlert, X } from 'lucide-react'
import { errorText, tryApi } from '../../api'
import { openSession, useFeature, useStore } from '../../store'
import { ChatAttachment } from './ChatAttachment'
import { basename } from '../../lib/format'
import { gradeLabel } from '../../lib/agents'
import { openChatFileDiff, openRecordedFileDiff } from '../../lib/git'
import { chatDiff, type ChatEdit } from '../../lib/chatDiff'
import type { Message, MessageReply, PlanDelivery, ToolCall } from '../../types'
import { Markdown } from '../Markdown'
import { ChatMail } from './ChatMail'
import { showPastes } from '../../lib/pastedText'
import { PastedTextChip } from './PastedTextChip'
import { ChatDiff } from './ChatDiff'
import { Button, Disclosure, IconButton, PointMenu } from '../ui'
import { fileMenuItems } from './Turn'
import { isSubagentTool, SubagentCard } from './SubagentCard'
import { AutoApproval, AutomaticPermission, BackgroundShellStep, ChatModeContext, ThoughtBlock, ToolOutput, ToolStep } from './ToolSteps'
import { shellNotices } from '../../lib/backgroundProgress'
import { attachmentName, copyMessageBody, splitAttachments } from '../../lib/attachments'
import { safeToolText, shellPreview } from '../../lib/toolRun'
import { useActionJob } from '../../lib/jobs'
import { reconnectMcp } from '../../lib/sessionActions'
import { MessageQuestion, PermissionCard } from './Attention'
import { hookDiagnostic } from '../../lib/hookDiagnostic'
import { errorDiagnostic } from '../../lib/errorDiagnostic'
import { ErrorDetails } from './ErrorDetails'
import { HookFailure } from './HookFailure'
import { CopyTextButton, MessageActions, ReplyPreview } from './MessageActions'
import { TechnicalMessage } from './TechnicalMessage'
import { compactionText } from './contextCompaction'
import { coordinationNotice } from '../../lib/coordinationNotice'
import { workerPlan } from '../../lib/workerName'
import { clarificationCancellation, deliveryCancelled, readDelivery, requestCancelDelivery } from '../../lib/outbox'

/** `until`: for a thought, when it ended (null = still thinking); the thought shows how long it took. */
export const MessageItem = memo(function MessageItem({ m, fresh = false, until, count, reply, stopDetails }: { reply?: (value: MessageReply) => void; m: Message; fresh?: boolean; until?: number | null; count?: number; stopDetails?: string }) {
  const launcher = useStore((s) => m.kind === 'error' || m.kind === 'system' ? s.sessions.find((session) => session.id === m.sessionId)?.launcherId : null)
  const hook = !m.action && !m.link ? hookDiagnostic(m, launcher) : null
  // An `ask` with options (from this agent or a worker) is a question card like the CLI's own question tool.
  const body = m.outgoingMessage ? <ChatMail source={m.sessionId} at={m.at} text={m.text} targets={m.outgoingMessage.targets}
    receiptId={m.outgoingMessage.receiptId} state={m.deliveryState} subtype={m.outgoingMessage.subtype} />
    : hook ? <HookFailure diagnostic={hook} /> : m.kind === 'thought' ? <ThoughtBlock m={m} until={until === undefined ? m.at : until} />
    : m.options?.length && m.kind !== 'permission' ? <MessageQuestion m={m} />
      : stopDetails ? <div className="msg msg-warn">
          <div className="notice-heading" role="note"><TriangleAlert aria-hidden /><div>{m.text}</div></div>
          <ErrorDetails label="Подробнее" text={stopDetails} warning />
        </div>
      : m.kind === 'system' && m.branchSource ? <BranchNote sessionId={m.sessionId} source={m.branchSource} text={m.text} />
      : m.kind === 'system' ? <><SystemNote text={m.systemInfo === 'operation-review' && !m.text.startsWith('⚠') ? '⚠ ' + m.text : m.text}
          count={count} launcher={launcher} at={m.at} contextCompactions />{m.link && <LinkButton href={m.link} />}<ReconnectButton m={m} /></>
        : <MessageBody m={m} launcher={launcher} reply={reply} />
  // Messages that arrive while the chat is open fade in; the loaded history does not replay.
  return (
    <div className="msg-wrap" data-kind={m.kind} data-bubble={m.kind === 'user' && (!m.from || m.from === 'user') || undefined}
      data-service={m.from === 'harness' || undefined}
      tabIndex={m.kind === 'user' || m.kind === 'assistant' ? -1 : undefined} data-mid={m.id} data-enter={fresh || undefined}>
      {body}
      {m.kind === 'user' && !!m.options?.length && <MessageDelivery message={m} text={m.displayText ?? m.text} />}
    </div>
  )
})

function BranchNote({ sessionId, source, text }: { sessionId: string; source: NonNullable<Message['branchSource']>; text: string }) {
  const original = useStore(st => st.sessions.find(s => s.id === source.sessionId))
  const context = useStore(st => st.sessions.find(s => s.id === sessionId)?.continuation)
  const notes = context?.sourceSessionId === source.sessionId && context.sourceTurn === source.turn && context.notes
  const group = (title: string, lines: string[]) => lines?.length ? <div>
    <dt>{title}</dt><dd>{lines.map((line, i) => <p key={i}>{line}</p>)}</dd>
  </div> : null
  return <Disclosure className="branch-summary" chevron="end" label="Контекст из предыдущего чата"
    summary={<><CornerUpLeft aria-hidden /><span className="ellipsis">Контекст из предыдущего чата</span></>}
    actions={original && <Button variant="ghost" size="sm" tip={original.title} onClick={() => openSession(original.id)}>
      Исходный чат
    </Button>}>
    {context && notes ? <dl className="branch-details" tabIndex={0}>
      {context.goalExcerpt && group('Цель', [context.goalExcerpt])}
      {group('Уточнения', notes.revisions)}
      {group('Последние ответы', notes.progress)}
      {group('Выполнено по плану', notes.done)}
      {group('Осталось проверить', notes.open)}
      {group('Файлы с правками', notes.edited)}
      {group('Действия без подтверждённого результата', notes.uncertain)}
      {notes.interrupted && <div><dt>Предыдущий ход прервался</dt><dd>Перед повтором стоит сверить результат.</dd></div>}
      {group('Рабочая папка', [[context.tree.cwd, context.tree.branch, context.tree.head?.slice(0, 8)].filter(Boolean).join(' · ')])}
      {source.queued > 0 && <div><dt>В очереди исходного чата · {source.queued}</dt><dd>Эти сообщения остались там.</dd></div>}
    </dl> : <pre tabIndex={0}>{text}</pre>}
  </Disclosure>
}

function ReplyButton({ m, reply }: { m: Message; reply?: (value: MessageReply) => void }) {
  if (!reply || (m.kind !== 'assistant' && m.kind !== 'user') || (m.from && m.from !== 'user' && m.kind === 'user')) return null
  const author = m.kind
  return <IconButton size="sm" label="Ответить" icon={<CornerUpLeft />}
    onClick={() => reply({ id: m.id, author, turn: m.turn, text: safeToolText(m.displayText || m.text).trim().replace(/\s+/gu, ' ').slice(0, 960) })} />
}

const shellResults = {
  completed: { icon: Check, label: 'Завершено' },
  unknown: { icon: CircleHelp, label: 'Итог не подтверждён' },
  failed: { icon: CircleAlert, label: 'С ошибкой' },
}

function AssistantText({ text }: { text: string }) {
  const mode = useContext(ChatModeContext)
  const notices = mode !== 'diagnostic' && shellNotices(text)
  if (!notices) return <Markdown text={text} contextCompactions />
  const counts = { completed: 0, unknown: 0, failed: 0 }
  for (const row of notices) counts[row.status]++
  const last = notices[notices.length - 1]
  return <>
    {last.text && <Markdown text={last.text} contextCompactions />}
    <Disclosure className="shell-notices" chevron="end" defaultOpen={mode === 'detailed'} summary={<>
      <span className="shell-notices-title">История фоновых команд <span className="num">{notices.length}</span></span>
      {(['completed', 'unknown', 'failed'] as const).map(status => {
        const { icon: Icon, label } = shellResults[status]
        return counts[status] > 0 && <span key={status} className={`shell-result ${status}`}><Icon aria-hidden /> {label} {counts[status]}</span>
      })}
    </>}>
      {notices.map((row, i) => {
        const { icon: Icon, label } = shellResults[row.status]
        return <div key={i} className="shell-notice-row">
          <div className={`shell-result ${row.status}`}>
            <Icon aria-hidden />
            <span className="shell-step-label">№{i + 1} · {label}</span>
            <code title={safeToolText(row.command)}>{shellPreview(row.command, true)}</code>
          </div>
          {row !== last && row.text && <Markdown text={row.text} contextCompactions />}
        </div>
      })}
    </Disclosure>
  </>
}

function MessageBody({ m, launcher, reply }: { reply?: (value: MessageReply) => void; m: Message; launcher?: string | null }) {
  switch (m.kind) {
    case 'user': return <UserMessage m={m} reply={reply} />
    case 'assistant': return <><div className="msg msg-assistant"><AssistantText text={m.text} /></div>
      {m.text.trim() && <MessageActions at={m.at}><CopyTextButton text={m.text} />
        <ReplyButton m={m} reply={reply} />
</MessageActions>}</>
    case 'thought': return <ThoughtBlock m={m} until={m.at} />
    case 'tool': return m.tool ? <ToolCard tool={m.tool} sessionId={m.sessionId} m={m} /> : null
    case 'error': {
      if (m.action === 'pick-model') return m.retrySettled ? null : <PickModelError m={m} />
      const { summary, details, metadata, source } = errorDiagnostic(m, launcher)
      return <div className="msg msg-error">
        <div className="notice-heading" role="alert"><CircleAlert aria-hidden /><div>{summary}{m.link && <LinkButton href={m.link} />}</div></div>
        <ErrorDetails text={details} metadata={metadata} source={source} />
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

export function PlanDeliveryStatus({ state, planDelivery, coordinatorAccepted, coordinatorSessionId }: PlanDelivery & { state?: Message['deliveryState'] }) {
  const unread = state === 'not_received'
  const note = planDelivery === 'note'
  if (!unread && !note && !coordinatorAccepted) return null
  const label = unread ? 'Сохранено. Исполнитель не получил сообщение.' : note ? 'Сохранено как заметка в чате.' : ''
  return <div className="msg-delivery muted">
    <span role="status">{[label, coordinatorAccepted && clarificationCancellation].filter(Boolean).join(' ')}</span>
    {(unread || coordinatorAccepted) && coordinatorSessionId && <> <button type="button" className="link-btn"
      onClick={() => openSession(coordinatorSessionId)}>Открыть чат координатора</button></>}
  </div>
}

function MessageDelivery({ message: m, text, paths = [], attachments = false, reply }: { reply?: (value: MessageReply) => void; message: Message; text: string; paths?: string[]; attachments?: boolean }) {
  const body = copyMessageBody(text, paths)
  const namesOnly = !body.trim() && paths.length > 0
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<PlanDelivery & { state?: Message['deliveryState']; turnOutcome?: Message['turnOutcome']; text?: string }>({})
  const stopped = (m.turnOutcome ?? result.turnOutcome) === 'stopped_by_user'
  const awaitingReceipt = m.deliveryState === 'dispatching' || m.deliveryState === 'queued' || m.deliveryState === 'unknown_delivery'
  const state = !stopped && awaitingReceipt ? result.state ?? m.deliveryState : m.deliveryState
  const deliveryNote = awaitingReceipt ? result.text : undefined
  const coordinatorAccepted = m.coordinatorAccepted || result.coordinatorAccepted
  const preparing = useStore(st => state === 'dispatching' && !!m.clientMessageId &&
    st.sessions.find(s => s.id === m.sessionId)?.cancellableDeliveryIds?.includes(m.clientMessageId))
  const planChat = useStore(st => !!st.sessions.find(s => s.id === m.sessionId)?.plan)
  const canTakeBack = !!m.clientMessageId && m.from === 'user' && m.deliveryVia !== 'mcp' &&
    (preparing || state === 'queued' && m.deliveryState === 'queued')
  const needsPlanReceipt = canTakeBack && planChat && !coordinatorAccepted && !result.state
  useEffect(() => {
    if (!needsPlanReceipt || !m.clientMessageId) return
    let active = true
    void readDelivery(m.sessionId, m.clientMessageId).then(response => {
      if (active && response?.receipt) setResult(response.receipt)
    }).catch(() => {})
    return () => { active = false }
  }, [needsPlanReceipt, m.sessionId, m.clientMessageId])
  const canCancel = canTakeBack && !needsPlanReceipt && !coordinatorAccepted
  const canCheck = !stopped && !!m.clientMessageId && (state === 'unknown_delivery' || needsPlanReceipt || !!deliveryNote && canCancel)
  const act = async (cancel: boolean) => {
    if (!m.clientMessageId || pending.current) return
    pending.current = true
    setBusy(true)
    try {
      const outcome = cancel ? await requestCancelDelivery(m.sessionId, m.clientMessageId)
        : { response: await readDelivery(m.sessionId, m.clientMessageId), error: null }
      const state = deliveryCancelled(outcome.response) ? 'cancelled' : outcome.response?.receipt?.state
      setResult({ ...outcome.response?.receipt, state, text: outcome.error ?? (state ? undefined : 'Квитанция пока недоступна.') })
    } catch (e) { setResult({ text: errorText(e) }) }
    finally { pending.current = false; setBusy(false) }
  }
  const labels = {
    queued: 'Ожидает отправки',
    dispatching: 'Ожидает подтверждения доставки',
    cli_activity: 'Агент начал отвечать',
    completed: (m.planDelivery ?? result.planDelivery) === 'note' ? 'Сохранено как заметка' :
      m.deliveryVia === 'mcp' ? 'Доставлено в текущем ходе' : 'Ход с сообщением завершён',
    cancelled: 'Сообщение отменено до передачи',
    not_received: 'Исполнитель не получил сообщение',
    unknown_delivery: m.deliveryVia === 'mcp'
      ? 'Передача агенту не подтверждена'
      : 'Принято сервером · итог хода не подтверждён',
  }
  return <>
    <PlanDeliveryStatus state={state} planDelivery={m.planDelivery ?? result.planDelivery}
      coordinatorAccepted={coordinatorAccepted} coordinatorSessionId={m.coordinatorSessionId ?? result.coordinatorSessionId} />
    {(stopped || deliveryNote || state === 'unknown_delivery' || state === 'cancelled') && <div className="msg-delivery muted" role="status">
      {stopped ? 'Сообщение принято · ход остановлен пользователем' : busy ? 'Проверяем доставку…' : deliveryNote ?? (state && labels[state])}
    </div>}
    <MessageActions at={m.at} status={state && labels[state]}>
      {canCancel && <span className="delivery-pending" role="status" tabIndex={0}
        aria-label={busy ? 'Отменяем…' : labels.queued} data-tip={busy ? 'Отменяем…' : labels.queued}>
        <Clock3 aria-hidden />
      </span>}
      {(body.trim() || namesOnly) && <CopyTextButton text={namesOnly ? paths.map(attachmentName).join('\n') : body}
        what={namesOnly ? 'имена файлов' : attachments ? 'текст без вложений' : undefined}
        label={namesOnly ? 'Скопировать имена файлов' : attachments ? 'Скопировать текст без вложений' : undefined} />}
      {canCancel && <IconButton size="sm" label="Отменить до передачи" icon={<X />} disabled={busy} onClick={() => void act(true)} />}
      <ReplyButton m={m} reply={reply} />
      {canCheck && <IconButton size="sm" label="Проверить доставку" icon={<RotateCcw />} disabled={busy} onClick={() => void act(false)} />}
    </MessageActions>
  </>
}

function UserMessage({ m, reply }: { m: Message; reply?: (value: MessageReply) => void }) {
  const sender = useStore((s) => (m.from && m.from !== 'user' ? s.sessions.find((x) => x.id === m.from) : undefined))
  const fromOther = m.from && m.from !== 'user'
  const cwd = useStore(s => s.sessions.find(x => x.id === m.sessionId)?.cwd ?? '')
  const parentId = useStore(s => fromOther && m.turn === 1 ? s.sessions.find(x => x.id === m.sessionId)?.parentId : undefined)
  const plan = useStore(st => {
    if (!m.agentMessage?.subtype) return undefined
    const session = st.sessions.find(x => x.id === m.sessionId)
    return session?.orchestrationPlan ?? workerPlan(session, st.sessions)
  })
  const pasted = showPastes(m.displayText ?? m.text)
  const { text: raw, paths } = splitAttachments(pasted.text)
  // the «[harness]» tag is for the agent (its rules look for it); the person sees «от харнесса» above instead
  const fromHarness = m.from === 'harness'
  const clipOnly = pasted.refs.length === 1 && raw.trim() === '«Вставленный текст»'
  const text = clipOnly ? '' : fromHarness ? raw.replace(/^\s*\[harness\]\s*/, '').replace(/(\r?\n)\s*\[harness\]\s*/g, '$1') : raw
  if (fromOther && !fromHarness) {
    if (m.agentMessage?.subtype === 'worker_checkpoint') {
      const reason = m.agentMessage.status === 'repeat' ? 'Повторяются действия с одинаковым результатом.'
        : m.agentMessage.status === 'stall' ? 'Давно нет новых событий.' : 'Пора сверить промежуточный результат с заданием.'
      return <div className="progress-note">
        <Clock3 aria-hidden />
        <span>{reason}</span>
        {sender && <button type="button" className="link" data-tip={sender.title}
          onClick={() => openSession(sender.id)}>Открыть чат</button>}
      </div>
    }
    const notice = coordinationNotice(m.agentMessage?.subtype, text)
    const intent = m.teamIntent ?? (sender && parentId === sender.id && m.turn === 1 ? 'assignment' : 'message')
    const label = notice ? notice.label : m.agentMessage?.kind === 'report' && m.agentMessage.status === 'failed' ? 'Отчёт об ошибке' :
      m.agentMessage?.kind === 'escalation' ? 'Блокер' : m.agentMessage?.kind === 'answer' || m.agentMessage?.replyTo ? 'Ответ' :
      m.agentMessage?.kind === 'question' || m.agentMessage?.requestId ? 'Вопрос' :
      { assignment: 'Поручение', message: 'Сообщение', report: 'Отчёт', question: 'Вопрос' }[intent]
    const role = { coordinator: 'Координатор', worker: 'Исполнитель', reviewer: 'Ревьюер', subagent: 'Субагент', solo: 'Агент' }[m.agentMessage?.senderRole ?? sender?.role ?? 'solo']
    const senderName = sender?.title || role
    const attachments = <>
      {pasted.refs.map((clip) => <PastedTextChip key={clip.owner + ':' + clip.id} clip={clip} />)}
      {paths.map((path, i) => <ChatAttachment key={path} cwd={cwd} path={path} number={i + 1} message={text} />)}
      {m.command && <Disclosure summary={`Команда /${m.command.name}`}><Markdown text={safeToolText(m.command.text)} /></Disclosure>}
    </>
    const delivery = <MessageDelivery message={m} text={text} paths={paths} attachments={!!(paths.length || pasted.refs.length)} />
    if (!notice) return <>
      <ChatMail incoming source={m.sessionId} at={m.at} text={text} targets={[m.from!]} senderRole={m.agentMessage?.senderRole} receiptId={m.clientMessageId}
        subtype={m.agentMessage?.subtype} label={m.agentMessage?.priority === 'important' ? 'Важно · ' + label : label}>
        {attachments}
      </ChatMail>
      {delivery}
    </>
    return <><Disclosure className="team-message" label={`${label} от ${senderName}`}
      summary={<><Bot aria-hidden /><strong>{m.agentMessage?.priority === 'important' ? 'Важно · ' : ''}{label}</strong><span className="ellipsis">{safeToolText(notice.summary)}</span></>}
      actions={sender ? <button type="button" className="team-sender" title={role + " · открыть чат отправителя"} onClick={() => openSession(sender.id)}>
        {senderName}
      </button> : <span className="muted">{senderName}</span>}>
      <div className="team-message-body">
        <p className="muted">{role} · {senderName}</p>
        <p>{notice.summary}</p>{notice.detail && <p>{notice.detail}</p>}
        {plan?.revision === notice.revision && plan.nodes.filter(n => n.sessionId && notice.nodeIds.includes(n.id)).map(n =>
          <button type="button" className="link-btn" key={n.id} onClick={() => openSession(n.sessionId!)}>{n.goal}</button>)}
        <details><summary>Технические подробности</summary><pre>{safeToolText(text)}</pre></details>
        {attachments}
      </div>
    </Disclosure>
    {delivery}</>
  }
  return (
    <><div className={fromHarness ? 'msg msg-harness' : 'msg msg-user'}>
      {(fromHarness && paths.length > 0 || pasted.refs.length > 0) && (
        <div className="msg-atts" aria-label="Вложения">
          {pasted.refs.map((clip, i) => <PastedTextChip key={clip.owner + ':' + clip.id} clip={clip} number={pasted.refs.length > 1 ? i + 1 : undefined} />)}
          {fromHarness && paths.map((p, i) => <ChatAttachment key={p} cwd={cwd} path={p} number={i + 1} message={text} />)}
        </div>
      )}
      {m.reply && <ReplyPreview sessionId={m.sessionId} reply={m.reply} />}
      {fromHarness ? text && <TechnicalMessage source="Harness" text={text} harness tasks={m.planTasks} />
        : (text || paths.length > 0) && <Markdown text={text} files={paths.length ? { cwd, paths } : undefined} />}
      {m.command && (
        // what the agent got for «/name …»: the command's own text with the arguments in it, as the CLI sends it
        <Disclosure className="msg-command" summary={<span className="muted" data-tip={m.command.file}>Текст команды /{m.command.name} · {m.command.text.split('\n').length} строк</span>}>
          <div className="md-preview"><Markdown text={m.command.text} /></div>
        </Disclosure>
      )}
    </div>
    <MessageDelivery key={m.clientMessageId ?? m.id} reply={reply} message={m} text={text} paths={paths} attachments={!!(paths.length || pasted.refs.length)} /></>
  )
}

/** System lines: "⚠ …" is a warning (amber, not an error); "MCP: a ✓, b ✗" is a compact status line. */
export function SystemNote({ text, count, launcher, at = 0, contextCompactions = false }: {
  text: string; count?: number; launcher?: string | null; at?: number; contextCompactions?: boolean
}) {
  const t = text.trim()
  if (t.startsWith('Разрешено автоматически: ')) return <AutomaticPermission text={t} />
  if (t.startsWith('⚠')) {
    const warning = t.replace(/^⚠️?\s*/, '')
    const prefix = 'Недоступные назначения уровней: '
    const models = warning.startsWith(prefix) ? warning.slice(prefix.length).split(/,\s*(?=[\w-]+ → )/) : null
    const info = errorDiagnostic({ text: warning, at }, launcher, true)
    return (
      <div className="msg msg-warn">
        <div className="notice-heading" role="note"><TriangleAlert aria-hidden />
        <div>{models ? <>
          <strong>{models.length === 1 ? 'Модель недоступна' : 'Недоступные модели'}</strong>
          {models.map((entry, i) => {
            const [grade, ...rest] = entry.split(' → ')
            return <div key={i}>{Object.hasOwn(gradeLabel, grade) ? gradeLabel[grade as keyof typeof gradeLabel] : grade}
              {rest.length > 0 && <> · <code>{rest.join(' → ')}</code></>}</div>
          })}
        </> : info.summary}{count && count > 1 && <span className="warn-count num"> ×{count}</span>}</div>
        </div>
        {!models && <ErrorDetails text={info.details} metadata={info.metadata} source={info.source} warning />}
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
  const mayCompact = contextCompactions && text.includes('IMPORTANT: This conversation')
  if (mayCompact && compactionText(text)) return <Markdown text={text} contextCompactions />
  return <TechnicalMessage source="Системное событие" text={text} contextCompactions={mayCompact} />
}

function ToolCard({ tool, sessionId, m }: { tool: ToolCall; sessionId: string; m: Message }) {
  if (isSubagentTool(tool)) return <SubagentCard tool={tool} sessionId={sessionId} at={m?.at} />
  if (tool.bgShell) return <BackgroundShellStep message={m} />
  const edit = chatDiff(tool)
  if (edit) return <EditBlock message={m} edit={edit} />
  return <ToolStep m={m} standalone />
}

function ToolStatus({ status }: { status: ToolCall['status'] }) {
  if (status === 'skipped') return <CircleMinus className="tool-st" data-s="skipped" aria-label="пропущено" />
  if (status === 'running') return <LoaderCircle className="tool-st spinner" data-s="running" aria-label="выполняется" />
  if (status === 'error') return <X className="tool-st" data-s="error" aria-label="ошибка" />
  return <Check className="tool-st" data-s="ok" aria-label="готово" />
}

/** A file edit as a compact diff block: «Изменён file +a −b», expand, copy, open the file's diff in the worktree. */
function EditBlock({ message, edit }: { message: Message; edit: ChatEdit }) {
  const { file, created, added, removed, lines } = edit
  const { sessionId } = message
  const tool = message.tool!
  const recordedId = tool.status === 'ok' ? message.id : undefined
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
      chevron="end"
      summary={<>
        <ToolStatus status={tool.status} />
        <span className="tool-verb">{created ? 'Создан' : 'Изменён'}</span>
        <span className="tool-file ellipsis" data-tip={file}>{basename(file)}</span>
        {tool.autoApproved && <AutoApproval />}
        <span className="diff-stat num"><span className="add">+{added}</span> <span className="del">−{removed}</span></span>
      </>}
      actions={<>
        {cwd && <IconButton size="sm" label={recordedId ? `Дифф на момент правки ${basename(file)}` : `Текущий дифф Git ${basename(file)}`} icon={<GitCompare />} onClick={openDiff} />}
        <IconButton size="sm" label={copied ? 'Скопировано' : 'Копировать фрагмент'} icon={copied ? <Check /> : <Copy />} onClick={copy} />
      </>}
    >
      <ChatDiff file={file} lines={lines} />
      {!edit.replacesOutput && (tool.output?.trim() || tool.outputTruncated) && <div className="step-details">
        <ToolOutput message={message} output={safeToolText(tool.output ?? '')} failed={false} />
      </div>}
    </Disclosure>
    </div>
  )
}

export function LinkButton({ href, label = 'Открыть ссылку' }: { href: string; label?: string }) {
  return <a className="btn btn-sm link-btn-out" href={href} target="_blank" rel="noreferrer noopener" data-tip={href}><ExternalLink />{label}</a>
}

/** Changing the model resumes held messages. Retrying their text would enqueue a second copy. */
function PickModelError({ m }: { m: Message }) {
  const lastUser = useStore(s => {
    const chat = s.sessions.find(row => row.id === m.sessionId)
    if (chat?.status !== 'error' || chat.turnCount !== m.turn || chat.queued || chat.queue?.length) return
    return s.messages[m.sessionId]?.findLast(x => x.turn === m.turn && x.kind === 'user' && (!x.from || x.from === 'user'))?.text
  })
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
        {lastUser && <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void retry()}>{busy ? 'Отправляем…' : 'Повторить'}</button>}
      </div>
    </div>
  )
}
