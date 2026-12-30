import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronUp, Clipboard, Clock3, CornerDownRight, FileText, GripVertical, Image, Pencil, X } from 'lucide-react'
import { closestCorners, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors } from '@dnd-kit/core'
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import './QueueList.css'
import { api, ApiError, errorText } from '../../api'
import { setState, toast, useFeature, useStore, upsertSession } from '../../store'
import { restorePasteDraft, showPastes } from '../../lib/pastedText'
import { ChatAttachment } from './ChatAttachment'
import { PastedTextChip } from './PastedTextChip'
import type { Session, MessageReply } from '../../types'
import { isContextCompacting } from './contextCompaction'
import { isImagePath, splitAttachments } from '../../lib/attachments'
import { cancelOutgoing, clarificationCancellation, deliveryCancelled, deliveryWaitLabel, readDelivery, skipUnsent, type Outgoing } from '../../lib/outbox'
import { canSendQueueRow, queueLocation, type QueueRowItem } from '../../lib/chatQueue'
import { withoutCancelledItem } from './QueueCancellation'
import { useCountdown, useElapsed } from '../../lib/live'
import { admissionLabel } from '../../lib/admission'

type Queued = QueueRowItem & { sending?: Outgoing }
type Move = (id: string, targetId: string) => void
type Restore = (id: string, body: string, reply: MessageReply | undefined, cancel: () => Promise<boolean>) => Promise<void>

function queuedQuote(reply: MessageReply) {
  // Whole-message replies can contain a flattened attachment list or a cut-off paste reference.
  const text = showPastes(reply.text).text.replace(/\[\[harness-paste:[^\]]*$/, '«Вставленный текст»')
  return reply.author === 'user' && !reply.excerpt ? text.replace(/(?:^|\s)Вложения:\s+1\.\s[\s\S]*$/, ' «Вложения»').trim() : text
}

function QueuedText({ text, reply, index }: { text: string; reply?: MessageReply; index: number }) {
  const id = useId()
  const body = useRef<HTMLDivElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const [clipped, setClipped] = useState(false)
  const [open, setOpen] = useState(false)
  const quote = reply && queuedQuote(reply)
  useLayoutEffect(() => {
    const node = body.current
    if (!node || open) return
    node.scrollTop = 0
    const measure = () => setClipped(node.scrollHeight > node.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [text, quote, open])

  const label = open ? 'Свернуть текст' : 'Показать полный текст'
  return <div className="cq-preview" onKeyDown={e => {
    if (open && e.key === 'Escape') {
      e.stopPropagation()
      setOpen(false)
      toggle.current?.focus()
    }
  }}>
    {(clipped || open) && <button type="button" ref={toggle} className="icon-btn cq-expand"
      aria-label={label + ' сообщения №' + (index + 1)} data-tip={label} aria-controls={id} aria-expanded={open}
      onClick={() => setOpen(!open)}>{open ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}</button>}
    <div id={id} ref={body} className="cq-text" data-full={open || undefined} tabIndex={open ? 0 : undefined}
      role={open ? 'region' : undefined} aria-label={open ? 'Сообщение №' + (index + 1) : undefined}>
      {text}{quote && <span className="muted">{text && '\n'}Цитата: «{quote}»</span>}
    </div>
  </div>
}

function AttachmentCounts({ paths, clips, open, toggle }: {
  paths: string[]; clips: number; open: boolean; toggle: () => void
}) {
  const images = paths.filter(isImagePath).length
  const files = paths.length - images
  const counts = [images && `Изображений: ${images}`, files && `Файлов: ${files}`, clips && `Вставок: ${clips}`].filter(Boolean).join('. ')
  return <button className="cq-files num" type="button" aria-expanded={open} onClick={toggle}
    aria-label={`${open ? 'Скрыть' : 'Показать'} вложения. ${counts}`} data-tip={counts}
    onKeyDown={e => { if (open && e.key === 'Escape') { e.stopPropagation(); toggle() } }}>
    {images > 0 && <span><Image aria-hidden />{images}</span>}
    {files > 0 && <span><FileText aria-hidden />{files}</span>}
    {clips > 0 && <span><Clipboard aria-hidden />{clips}</span>}
    {open ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
  </button>
}

// Границы повторяются на сервере. Через ответ, команду или другой режим доставки не переносим.
function queueGroups(session: Session, queue: Queued[]) {
  const before = new Set((session.compression as { queuedBefore?: string[] } | undefined)?.queuedBefore)
  const locked = session.archived || session.stopping || session.continuedTo || session.userInputRestriction ||
    session.acpRecovery || session.startBlocked === 'reconciliation' || session.interrupted?.reason === 'unknown_result' ||
    session.ownership?.state === 'handoff' || session.origin === 'cli' && session.externalSessionId
  const groups: { start: number; items: Queued[] }[] = []
  let previous: string | null = null
  queue.forEach((q, index) => {
    const fixed = locked || q.sending || q.taskQuestion || q.from !== 'user' || q.answerTo || q.questionWake || q.cut || q.interruptTurn != null ||
      q.steer?.checkpoint || q.recoveryReadOnly || q.recorded || q.planUserInput || q.options ||
      q.intent || q.agentMessage || q.modelRetryBatch || q.verificationRetry || q.text.trimStart().startsWith('/')
    const group = fixed ? null : [q.deliveryMode ?? 'queue', q.inBandTurn, before.has(q.id)].join('/')
    if (group && group === previous) groups.at(-1)!.items.push(q)
    else groups.push({ start: index, items: [q] })
    previous = group
  })
  return groups
}

function QueueRow({ id, index, ids, move, children }: {
  id: string; index: number; ids: string[]; move: Move; children: ReactNode
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id })
  return <div ref={setNodeRef} className="cq-item cq-sortable" role="listitem" data-moving={isDragging}
    style={{ transform: CSS.Translate.toString(transform), transition }}>
    <button type="button" ref={setActivatorNodeRef} className="icon-btn cq-grip" {...attributes} {...listeners}
      aria-label={`Переместить сообщение ${index + 1}`} aria-keyshortcuts="ArrowUp ArrowDown Home End"
      data-tip="Перетащите или используйте ↑ ↓ · Home в начало · End в конец"
      onKeyDownCapture={e => {
        if (isDragging || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
        const i = ids.indexOf(id)
        const next = e.key === 'ArrowUp' ? i - 1 : e.key === 'ArrowDown' ? i + 1 :
          e.key === 'Home' ? 0 : e.key === 'End' ? ids.length - 1 : null
        if (next === null) return
        e.preventDefault()
        e.stopPropagation()
        if (ids[next] && !e.repeat) move(id, ids[next])
      }}><GripVertical aria-hidden /></button>
    {children}
  </div>
}

function QueueGroup({ ids, move, children }: { ids: string[]; move: Move; children: ReactNode }) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }))
  // Сохраняем обработчик со снимком именно начала жеста, даже если пришло обновление по WS.
  const started = useRef<Move | null>(null)
  return <DndContext sensors={sensors} collisionDetection={closestCorners}
    accessibility={{
      container: document.body,
      screenReaderInstructions: { draggable: 'Стрелки вверх и вниз меняют порядок. Пробел начинает и завершает перенос, Escape отменяет.' },
      announcements: {
        onDragStart: () => 'Перенос сообщения.',
        onDragOver: ({ over }) => over ? `Место ${ids.indexOf(String(over.id)) + 1} из ${ids.length} в группе.` : '',
        onDragEnd: () => 'Перенос завершён.',
        onDragCancel: () => 'Перенос отменён.',
      },
    }}
    onDragStart={() => { started.current = move }}
    onDragCancel={() => { started.current = null }}
    onDragEnd={({ active, over }) => {
      const submit = started.current
      started.current = null
      if (over) submit?.(String(active.id), String(over.id))
    }}>
    <SortableContext items={ids} strategy={verticalListSortingStrategy}>{children}</SortableContext>
  </DndContext>
}

/** A message from another agent in the queue, in a line: who, and what (a report: «закончил — done»). */
function agentLine(text: string, from: string) {
  const m = /^\[harness\] Message from (.+?) \([^)]*\):\s*([\s\S]*)$/.exec(text)
  if (!m) return <><span className="muted">{from === 'harness' ? 'от харнесса: ' : 'от агента: '}</span>{text.replace(/^\[harness\]\s*/, '')}</>
  const first = m[2].trim().split('\n').find((l) => l.trim()) ?? ''
  const done = /finished.*with status: (\w+)/.exec(first) || /^(?:Updated result|Result) \((\w+)\)/.exec(first)
  const what = done ? `закончил: ${done[1]}` : first.replace(/^Question:\s*/, 'вопрос: ')
  return <><strong>{m[1]}</strong><span className="muted">: {what}</span></>
}

/**
 * What waits for the agent, above the input: each queued message with «×» to take it back. When nothing runs (the
 * last turn failed before its process started) the queue would wait for the next message — «Отправить сейчас» sends it.
 */
export function QueueList({ session, restore, pending = [] }: { session: Session; restore: Restore; pending?: Outgoing[] }) {
  if (!session.queue?.length && !pending.length) return null
  return <QueueContents key={session.id} session={session} restore={restore} pending={pending} />
}

function QueueContents({ session, restore, pending }: { session: Session; restore: Restore; pending: Outgoing[] }) {
  const sendOne = useFeature('queue-send-one')
  const reason = useStore(st => st.executionBudget?.waitReasons?.[session.id])
  const all = session.queue ?? []
  const queue: Queued[] = all.filter(item => queueLocation(session, item, reason === 'paused') === 'queue')
  for (const o of pending) {
    if (all.some(item => item.clientMessageId === o.id)) continue
    queue.push({ id: o.id, clientMessageId: o.id, text: o.text, at: o.createdAt ?? Date.now(), from: 'user', sending: o })
  }
  // folds like a step list: a long queue (agents' reports piling up) starts folded, the header still counts them
  const [open, setOpen] = useState<boolean | null>(null)
  const [attachments, setAttachments] = useState<string | null>(null)
  const [compressionOpen, setCompressionOpen] = useState<number | null>(null)
  const saving = useRef(false)
  const [moving, setMoving] = useState(false)
  const [announcement, setAnnouncement] = useState('')
  const resuming = useRef(false)
  const [resumingUi, setResumingUi] = useState(false)
  const [feedback, report] = useState<{ text: string; tone: 'error' | 'info' }>()
  const setFeedback = (text: string, tone: 'error' | 'info' = 'error') => report(text ? { text, tone } : undefined)
  const cancelling = useRef(new Set<string>())
  const editing = useRef(false)
  const oldest = queue.reduce((at, item) => Math.min(at, item.at), Infinity)
  const age = useElapsed(oldest, Number.isFinite(oldest))
  const retry = useCountdown(session.startRetryAt)
  if (!queue.length) return null
  const running = session.status === 'running'
  const priorityPending = all.some(item => item.interruptTurn != null && item.interruptTurn === session.turnCount ||
    item.priorityTurn != null && item.priorityTurn === session.turnCount)
  const compacting = isContextCompacting(session)
  const compressionTurn = session.compression?.turn ?? session.turnCount ?? 0
  const shown = compacting ? compressionOpen === compressionTurn : open ?? queue.length <= 3
  const move: Move = async (id, targetId) => {
    if (id === targetId || saving.current || resuming.current || cancelling.current.size) return
    const expectedIds = all.map(item => item.id)
    if (!expectedIds.includes(targetId)) {
      setFeedback('Очередь изменилась. Повторите перемещение.')
      return
    }
    saving.current = true
    setMoving(true)
    setAnnouncement('')
    setFeedback('')
    try {
      const current = await api<Session>('POST', `/sessions/${session.id}/queue/reorder`,
        { id, targetId, expectedIds, expectedTurn: session.turnCount ?? 0 }, { timeoutMs: 5000 })
      if (!current?.queue || current.id !== session.id) throw new Error('Порядок не подтверждён.')
      // Не заменяем новое состояние сессии запоздавшим HTTP-ответом.
      setState(st => ({ sessions: st.sessions.map(s => s.id === session.id && s.queue === all
        ? { ...s, queue: current.queue } : s) }))
      setAnnouncement(`Сообщение на позиции ${expectedIds.indexOf(targetId) + 1} из ${queue.length}.`)
    } catch (e) {
      setFeedback(e instanceof ApiError && e.responseLost ? 'Ответ потерян. Проверьте порядок перед повтором.' : errorText(e))
    } finally { saving.current = false; setMoving(false) }
  }
  const wait = session.origin === 'cli' && session.externalSessionId ? 'cli_ownership' : session.acpRecovery ? 'recovery' : (session.interrupted?.reason === 'unknown_result' || session.startBlocked === 'reconciliation') ? 'review' : session.stopping ? 'stop' : session.waitingFor ??
    (session.sandboxBlocked ? 'sandbox' : retry > 0 ? 'retry' : session.executionQueued ? 'admission' : session.startWait ? 'slot' :
      compacting ? 'compression' : session.phase === 'starting' ? 'start' : running || session.turnClosing ? 'turn' : 'paused')
  const waitLabel = wait === 'admission' ? admissionLabel(reason, session.acpConnection?.waitReason) :
    deliveryWaitLabel(wait === 'turn' && running && !session.turnClosing && queue.some(q => q.inBandTurn === session.turnCount) ? 'tool_reply' : wait)
  const paused = wait === 'admission' && reason === 'paused'
  const resume = async (targetId?: string) => {
    if (resuming.current || saving.current || cancelling.current.size) return
    resuming.current = true
    setResumingUi(true)
    setFeedback('')
    try {
      const current = await api<Session>('POST', `/sessions/${session.id}/queue/send`,
        { interrupt: false, ...(targetId ? { targetId, expectedTurn: session.turnCount ?? 0, manualSend: true } : {}) }, { timeoutMs: 5000, allowDisconnected: true })
      if (current?.id !== session.id) throw new Error('Состояние очереди не подтверждено.')
      setState(st => ({ sessions: upsertSession(st.sessions, current, session) }))
      if (!targetId) setFeedback('Запрос возобновления принят.', 'info')
    } catch (e) {
      setFeedback(e instanceof ApiError && e.responseLost ? 'Ответ потерян. Проверьте очередь перед повтором.' : errorText(e))
    } finally { resuming.current = false; setResumingUi(false) }
  }
  const withdrawPending = (outgoing: Outgoing) => outgoing.localOnly
    ? skipUnsent(outgoing.id) : cancelOutgoing(outgoing.id, true)
  const take = async (id: string) => {
    if (saving.current || resuming.current || cancelling.current.has(id)) return false
    cancelling.current.add(id)
    const clientId = queue.find((item) => item.id === id)?.clientMessageId
    const confirmed = (current?: Session) => setState(st => {
      const sessions = current ? upsertSession(st.sessions, current, session) : st.sessions
      return { sessions: withoutCancelledItem(sessions, session.id, id, clientId) }
    })
    setFeedback('')
    try {
      const current = await api<Session>('DELETE', `/sessions/${session.id}/queue/${id}`, undefined, { timeoutMs: 5000, allowDisconnected: true })
      if (current?.id !== session.id || current.queue?.some(item => item.id === id)) throw new Error('Отмена не подтверждена.')
      confirmed(current)
      return true
    } catch (e) {
      const observed = clientId ? await readDelivery(session.id, clientId).catch(() => null) : null
      if (deliveryCancelled(observed)) {
        confirmed()
        return true
      }
      setFeedback(observed?.receipt?.state === 'completed' || observed?.receipt?.state === 'cli_activity'
        ? 'Агент уже получил сообщение.' : errorText(e))
      return false
    } finally { cancelling.current.delete(id) }
  }
  const edit = async (q: { id: string; text: string; displayText?: string; reply?: MessageReply }) => {
    if (editing.current) return
    editing.current = true
    try {
      const draft = q.displayText ? await restorePasteDraft(session.id, q.displayText) : q.text
      if (draft === undefined) { setFeedback('Вставка недоступна. Сообщение осталось в очереди.'); return }
      await restore(q.id, draft, q.reply, () => take(q.id))
    } finally { editing.current = false }
  }
  const canPrioritize = wait === 'turn' && running && !session.turnClosing && !priorityPending && reason !== 'paused'
  const choosing = all.some((q: Queued) => q.taskQuestion && !q.taskAction)
  const canResume = wait === 'paused' && !session.modelBlocked && !choosing && !session.userInputRestriction
  const clockHint = session.nextModelPending ? 'Ждёт выбранную модель' : waitLabel
  return (
    <section className="composer-queue" aria-label="Очередь сообщений">
      <div className="cq-head">
        <button type="button" className="cq-toggle" aria-expanded={shown}
          onClick={() => compacting ? setCompressionOpen(shown ? null : compressionTurn) : setOpen(!shown)}>
          <Clock3 className="cq-clock" aria-hidden data-tip={clockHint} />
          В очереди{(!shown || queue.length > 1) && <span className="num">{queue.length}</span>}
          {shown ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
        </button>
        {wait !== 'turn' && !session.modelBlocked && !choosing && <span className="cq-reason ellipsis" role="status" data-tip={waitLabel}>{waitLabel}</span>}
        {(wait === 'turn' || choosing) && <span className="sr-only" role="status">{choosing ? 'Ждёт вашего выбора' : clockHint}</span>}
        {age >= 60 && <span className="cq-age num" data-tip="Самое раннее сообщение">{Math.floor(age / 60)} мин</span>}
        {wait === 'sandbox' && <button type="button" className="link-btn" disabled={resumingUi} onClick={() => void resume()}
          data-tip="После проверки настроек и результата прошлого хода">Передать сообщения</button>}
        {(queue.length > 1 || !shown || !canSendQueueRow(session, queue[0])) && canResume && all.length > 0 &&
          <button type="button" className="link-btn" disabled={resumingUi} onClick={() => void resume()}>
            Возобновить очередь чата
          </button>}
      </div>
      {feedback && <p className="cq-feedback" role="status" data-feedback={feedback.tone}>{feedback.text}</p>}
      <span className="sr-only" role="status">{announcement}</span>
      {shown && <div className="cq-items" role="list" aria-busy={moving}>{queueGroups(session, queue).map(({ start, items }) => {
        const ids = items.map(q => q.id)
        const rows = items.map((q, offset) => {
          const index = start + offset
          const mine = q.from === 'user'
          const coordinatorAccepted = mine && q.planUserInput === 'clarification'
          const pasted = mine && q.displayText ? showPastes(q.displayText) : null
          const item = mine ? splitAttachments(pasted?.text ?? q.text) : null
          const preview = q.answerTo ? 'Ответ на вопрос агента' : pasted?.refs.length ? item?.text.replace(/(?:\s*«Вставленный текст(?: №\d+)?»)+$/, '') : item?.text
          const expanded = attachments === q.id
          const eligible = !q.sending && canSendQueueRow(session, q)
          const direct = sendOne && eligible && (canPrioritize || canResume || (paused && !session.plan && !running))
          const now = direct || eligible && all.length === 1 && canResume
          const content = <>
            {queue.length > 1 && <span className="cq-index num">{index + 1}</span>}
            <div className="cq-body">
              {item && !q.answerTo && !q.questionWake && !q.agentMessage && !q.recoveryReadOnly && !q.options
                ? (preview || q.reply) && <QueuedText text={preview ?? ''} reply={q.reply} index={index} />
                : <span className="cq-text">{item || q.answerTo ? preview : agentLine(q.text, q.from)}</span>}
              {q.cut && wait === 'turn' && <span className="cq-steer muted">{q.priorityTurn != null
                ? q.inBandTurn === q.priorityTurn ? 'При ближайшем ответе инструмента' : 'Первым после ответа'
                : 'После текущего действия'}</span>}
              {q.agentMessage?.priority === 'important' && <span className="cq-steer muted">Важное сообщение агента</span>}
              {coordinatorAccepted && <span className="cq-steer muted">{clarificationCancellation}</span>}
            </div>
            <span className="cq-actions">
              {item && (item.paths.length > 0 || !!pasted?.refs.length) && <AttachmentCounts
                paths={item.paths} clips={pasted?.refs.length ?? 0} open={expanded}
                toggle={() => setAttachments(expanded ? null : q.id)} />}
              {mine && !q.sending && !q.answerTo && !coordinatorAccepted && !q.verificationRetry && <button type="button" className="icon-btn icon-btn-sm" aria-label="Изменить: вернуть в поле ввода" data-tip="Вернуть в поле ввода" onClick={() => void edit(q)}><Pencil /></button>}
              {!coordinatorAccepted && <button type="button" className="icon-btn icon-btn-sm" disabled={q.sending?.cancelling}
                aria-label="Отменить: убрать из очереди" data-tip="Убрать из очереди" onClick={() => q.sending ? void withdrawPending(q.sending) : void take(q.id).then(cancelled => {
                if (cancelled) toast('Сообщение удалено из очереди', 'ok')
              })}><X /></button>}
              {now && <button type="button" className="btn btn-ghost btn-sm" disabled={resumingUi || moving}
                aria-label={`Отправить сейчас сообщение №${index + 1}`}
                data-tip={canPrioritize ? 'Передать при первой возможности, не прерывая текущий ответ' : 'Отправить только это сообщение'}
                onClick={() => void resume(direct ? q.id : undefined)}><CornerDownRight aria-hidden />Сейчас</button>}
            </span>
            {item && expanded && <div className="cq-attachments" role="group" aria-label="Вложения сообщения">
              {item.paths.map((path, i) => <ChatAttachment key={i + path} cwd={session.cwd} path={path} number={i + 1} message={item.text} />)}
              {pasted?.refs.map((clip, i) => <PastedTextChip key={clip.owner + ':' + clip.id} clip={clip} number={pasted.refs.length > 1 ? i + 1 : undefined} />)}
            </div>}
          </>
          return ids.length > 1
            ? <QueueRow key={q.id} id={q.id} index={index} ids={ids} move={move}>{content}</QueueRow>
            : <div key={q.id} className="cq-item" role="listitem">{content}</div>
        })
        return ids.length > 1 ? <QueueGroup key={start} ids={ids} move={move}>{rows}</QueueGroup> : rows[0]
      })}</div>}
    </section>
  )
}
