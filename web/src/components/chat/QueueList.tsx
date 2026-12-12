import { useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronUp, CornerDownRight, GripVertical, Paperclip, Pencil, Trash2 } from 'lucide-react'
import { closestCorners, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors } from '@dnd-kit/core'
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import './QueueList.css'
import { api, ApiError, errorText } from '../../api'
import { setState, toast, useStore, upsertSession } from '../../store'
import { restorePasteDraft, showPastes } from '../../lib/pastedText'
import type { Session, MessageReply } from '../../types'
import { isContextCompacting } from './contextCompaction'
import { splitAttachments } from '../../lib/attachments'
import { deliveryCancelled, deliveryWaitLabel, readDelivery } from '../../lib/outbox'
import { useCountdown, useElapsed } from '../../lib/live'
import { admissionLabel } from '../../lib/admission'

type Queued = NonNullable<Session['queue']>[number] & {
  answerTo?: string; questionWake?: string; steer?: { checkpoint?: unknown }; planUserInput?: string
  intent?: string; options?: unknown; modelRetryBatch?: unknown
}
type Move = (id: string, targetId: string) => void

// Границы повторяются на сервере. Через ответ, команду или другой режим доставки не переносим.
function queueGroups(session: Session, queue: Queued[]) {
  const before = new Set((session.compression as { queuedBefore?: string[] } | undefined)?.queuedBefore)
  const locked = session.archived || session.stopping || session.continuedTo || session.userInputRestriction ||
    session.acpRecovery || session.startBlocked === 'reconciliation' || session.interrupted?.reason === 'unknown_result' ||
    session.ownership?.state === 'handoff' || session.origin === 'cli' && session.externalSessionId
  const groups: { start: number; items: Queued[] }[] = []
  let previous: string | null = null
  queue.forEach((q, index) => {
    const fixed = locked || q.from !== 'user' || q.answerTo || q.questionWake || q.cut || q.interruptTurn != null ||
      q.steer?.checkpoint || q.recoveryReadOnly || q.recorded || q.planUserInput || q.options ||
      q.intent || q.agentMessage || q.modelRetryBatch || q.text.trimStart().startsWith('/')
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
export function QueueList({ session, restore }: { session: Session; restore: (body: string, reply?: MessageReply) => void }) {
  if (!session.queue?.length) return null
  return <QueueContents key={session.id} session={session} restore={restore} />
}

function QueueContents({ session, restore }: { session: Session; restore: (body: string, reply?: MessageReply) => void }) {
  const reason = useStore(st => st.executionBudget?.waitReasons?.[session.id])
  const queue = session.queue ?? []
  // folds like a step list: a long queue (agents' reports piling up) starts folded, the header still counts them
  const [open, setOpen] = useState<boolean | null>(null)
  const [compressionOpen, setCompressionOpen] = useState<number | null>(null)
  const saving = useRef(false)
  const [moving, setMoving] = useState(false)
  const [announcement, setAnnouncement] = useState('')
  const resuming = useRef(false)
  const [resumingUi, setResumingUi] = useState(false)
  const [feedback, setFeedback] = useState('')
  const cancelling = useRef(new Set<string>())
  const oldest = queue.reduce((at, item) => Math.min(at, item.at), Infinity)
  const age = useElapsed(oldest, Number.isFinite(oldest))
  const retry = useCountdown(session.startRetryAt)
  if (!queue.length) return null
  const running = session.status === 'running'
  const interruptPending = queue.some(item => item.interruptTurn != null && item.interruptTurn === session.turnCount)
  const compacting = isContextCompacting(session)
  const compressionTurn = session.compression?.turn ?? session.turnCount ?? 0
  const shown = compacting ? compressionOpen === compressionTurn : open ?? queue.length <= 3
  const move: Move = async (id, targetId) => {
    if (id === targetId || saving.current || resuming.current || cancelling.current.size) return
    const expectedIds = queue.map(item => item.id)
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
      setState(st => ({ sessions: st.sessions.map(s => s.id === session.id && s.queue === queue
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
  const resume = async (interrupt = false, targetId?: string) => {
    if (resuming.current || saving.current) return
    resuming.current = true
    setResumingUi(true)
    setFeedback('')
    try {
      const current = await api<Session>('POST', `/sessions/${session.id}/queue/send`,
        { interrupt, ...(targetId ? { targetId, expectedTurn: session.turnCount } : {}) }, { timeoutMs: 5000, allowDisconnected: true })
      if (!current?.id) throw new Error('Состояние очереди не подтверждено.')
      setState((st) => ({ sessions: upsertSession(st.sessions, current) }))
      setFeedback(interrupt ? 'Запрос прерывания принят.' : 'Запрос возобновления принят.')
    } catch (e) {
      setFeedback(e instanceof ApiError && e.responseLost ? 'Ответ потерян. Проверьте очередь перед повтором.' : errorText(e))
    } finally { resuming.current = false; setResumingUi(false) }
  }
  const resumeAll = async () => {
    if (resuming.current || saving.current) return
    resuming.current = true
    setResumingUi(true)
    setFeedback('')
    try {
      const status = await api<{ mode: string; instanceId: string }>('GET', '/runtime/status')
      if (status.mode !== 'paused') {
        setFeedback(status.mode === 'running' ? 'Запуски уже разрешены.' : 'Сервер завершает работу.')
        return
      }
      await api('POST', '/runtime/resume', { instanceId: status.instanceId })
    } catch (e) { setFeedback(errorText(e)) }
    finally { resuming.current = false; setResumingUi(false) }
  }
  const take = async (id: string) => {
    if (saving.current || cancelling.current.has(id)) return false
    cancelling.current.add(id)
    const clientId = queue.find((item) => item.id === id)?.clientMessageId
    setFeedback('')
    try {
      const current = await api<Session>('DELETE', `/sessions/${session.id}/queue/${id}`, undefined, { timeoutMs: 5000, allowDisconnected: true })
      if (!current?.id) throw new Error('Отмена не подтверждена.')
      setState((st) => ({ sessions: upsertSession(st.sessions, current) }))
      return true
    } catch (e) {
      const observed = clientId ? await readDelivery(session.id, clientId).catch(() => null) : null
      if (deliveryCancelled(observed)) return true
      setFeedback(observed?.receipt?.state === 'completed' || observed?.receipt?.state === 'cli_activity'
        ? 'Агент уже получил сообщение.' : errorText(e))
      return false
    } finally { cancelling.current.delete(id) }
  }
  // «Изменить»: out of the queue, back into the input (after what is typed there) to fix and send again
  const edit = async (q: { id: string; text: string; displayText?: string; reply?: MessageReply }) => {
    const draft = q.displayText ? await restorePasteDraft(session.id, q.displayText) : q.text
    if (draft === undefined) { toast('Не удалось вернуть вставленный текст в черновик. Сообщение осталось в очереди', 'error'); return }
    if (!(await take(q.id))) return
    restore(draft, q.reply)
  }
  const canInterrupt = wait === 'turn' && running && !session.turnClosing && !interruptPending
  const canResume = wait === 'paused'
  return (
    <section className="composer-queue" aria-label="Очередь сообщений">
      <div className="cq-head">
        <button type="button" className="cq-toggle" aria-expanded={shown}
          onClick={() => compacting ? setCompressionOpen(shown ? null : compressionTurn) : setOpen(!shown)}>
          В очереди{(!shown || queue.length > 1) && <span className="num">{queue.length}</span>}
          {shown ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
        </button>
        {wait !== 'turn' && <span className="cq-reason ellipsis" role="status" title={waitLabel}>{waitLabel}</span>}
        {age >= 60 && <span className="cq-age num" data-tip="Самое раннее сообщение">{Math.floor(age / 60)} мин</span>}
        {wait === 'admission' && reason === 'paused' && <button type="button" className="link-btn" disabled={resumingUi} onClick={() => void resumeAll()}>Возобновить все запуски</button>}
        {wait === 'sandbox' && <button type="button" className="link-btn" disabled={resumingUi} onClick={() => void resume()}
          data-tip="После проверки настроек и результата прошлого хода">Передать сообщения</button>}
        {(queue.length > 1 || !shown) && (canInterrupt || canResume) &&
          <button type="button" className="link-btn" disabled={resumingUi} onClick={() => void resume(canInterrupt)}
            data-tip={canInterrupt ? 'Прервать ход после текущего действия и передать очередь' : undefined}>
            {canInterrupt ? 'Передать всю очередь' : 'Возобновить очередь'}
          </button>}
      </div>
      {feedback && <p className="cq-feedback" role="status">{feedback}</p>}
      <span className="sr-only" role="status">{announcement}</span>
      {shown && <div className="cq-items" role="list" aria-busy={moving}>{queueGroups(session, queue).map(({ start, items }) => {
        const ids = items.map(q => q.id)
        const rows = items.map((q, offset) => {
          const index = start + offset
          const mine = q.from === 'user'
          const item = mine ? splitAttachments(q.displayText ? showPastes(q.displayText).text : q.text) : null
          const direct = mine && canInterrupt && q.deliveryMode === 'steer' && !q.cut
          const now = direct || queue.length === 1 && (canResume || canInterrupt)
          const content = <>
            {queue.length > 1 && <span className="cq-index num">{index + 1}</span>}
            <div className="cq-body">
              <span className="cq-text" data-tip={(item?.text ?? q.text).slice(0, 600)}>
                {item ? item.text || 'Вложения' : agentLine(q.text, q.from)}
              </span>
              {q.cut && wait === 'turn' && <span className="cq-steer muted">После текущего действия</span>}
              {q.agentMessage?.priority === 'important' && <span className="cq-steer muted">Важное сообщение агента</span>}
            </div>
            <span className="cq-actions">
              {mine && <button type="button" className="icon-btn icon-btn-sm" aria-label="Изменить: вернуть в поле ввода" data-tip="Вернуть в поле ввода" onClick={() => void edit(q)}><Pencil /></button>}
              <button type="button" className="icon-btn icon-btn-sm" aria-label="Отменить: убрать из очереди" data-tip="Убрать из очереди" onClick={() => void take(q.id).then(cancelled => {
                if (cancelled) toast('Сообщение удалено из очереди', 'ok')
              })}><Trash2 /></button>
              {!!item?.paths.length && <span className="cq-files" aria-label={'Вложений: ' + item.paths.length} data-tip={item.paths.join('\n')}><Paperclip />{item.paths.length}</span>}
              {now && <button type="button" className="btn btn-ghost btn-sm" disabled={resumingUi}
                aria-label={canResume ? 'Возобновить очередь' : 'Передать после текущего действия'}
                data-tip={canResume ? 'Возобновить очередь' : 'Прервать ход после текущего действия и передать сообщение'}
                onClick={() => void resume(canInterrupt, direct ? q.id : undefined)}><CornerDownRight aria-hidden />Сейчас</button>}
            </span>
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
