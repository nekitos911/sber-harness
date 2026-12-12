import { useLayoutEffect, useRef, useState } from 'react'
import { Lock, MessageSquare, Play } from 'lucide-react'
import { useStore, openSession } from '../../store'
import { PRIORITY, statusLabel } from '../../lib/format'
import { pendingDeps, taskKey, trackerDiffers } from '../../lib/tasks'
import { dur } from '../../lib/sessionState'
import { agentChip, chipStates } from '../../lib/agentChip'
import { useNow } from '../../lib/useNow'
import type { Session, Task } from '../../types'
import { StatusIcon, statusText } from '../bits'
import { Button } from '../ui'
import { taskAttentionChat, taskAttentionLabel } from '../../lib/pending'
import { HandoffPopover } from './Rework'
import { chipChat, type BoardCtx } from './TaskCard'

let taskListScroll = 0

/** «Задачи» as a table: key, title, the board status (and the tracker's when it differs), the agent's state, one next step. */
export function TaskList({ ids, byId, sessions, owners, onOpen }: { owners: BoardCtx['owners']; ids: string[]; byId: Map<string, Task>; sessions: Map<string, Session>; onOpen: (id: string) => void }) {
  const scroll = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (scroll.current) scroll.current.scrollTop = taskListScroll }, [])
  return (
    <div ref={scroll} onScroll={(e) => { taskListScroll = e.currentTarget.scrollTop }} className="task-list" role="table" aria-label="Задачи" data-tip-quiet>
      <div className="task-row task-head" role="row">
        <span role="columnheader">Ключ</span>
        <span role="columnheader">Задача</span>
        <span role="columnheader">Статус</span>
        <span role="columnheader">Агент</span>
        <span role="columnheader" aria-label="Действие" />
      </div>
      {ids.map((id) => {
        const t = byId.get(id)
        return t ? <TaskRow key={id} t={t} byId={byId} sessions={sessions} owner={owners.get(id)?.session} session={t.assigneeSessionId ? sessions.get(t.assigneeSessionId) : undefined} onOpen={onOpen} /> : null
      })}
    </div>
  )
}

function TaskRow({ t, byId, sessions, session, owner, onOpen }: { owner?: Session; t: Task; byId: Map<string, Task>; sessions: Map<string, Session>; session?: Session; onOpen: (id: string) => void }) {
  const board = useStore(s => s.settings?.board)
  const [handing, setHanding] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  const attention = taskAttentionChat(t, sessions)
  const blocked = pendingDeps(t, byId)
  const target = attention ?? owner ?? session
  return (
    <div className="task-row" role="row" data-child={t.parentId ? true : undefined} data-status={t.status}>
      <span role="cell" className="mono task-row-key" data-tip={t.externalId ?? t.id} data-tip-trunc>{t.parentId ? t.externalId ?? t.id : taskKey(t, byId)}</span>
      <span role="cell" className="task-row-cell-main">
        <button type="button" className="task-row-main" onClick={() => onOpen(t.id)}>
          {t.parentId && <span className="task-row-parent mono" data-tip={`Подзадача ${taskKey(byId.get(t.parentId) ?? t, byId)}`} aria-hidden>↳</span>}
          <span className="task-row-title" data-tip={t.title} data-tip-trunc>{t.title}</span>
          {t.hidden && <span className="chip">скрыта</span>}
          {t.priority && <span className="task-list-priority" data-priority={t.priority} aria-label={`Приоритет: ${PRIORITY[t.priority]}`}>{PRIORITY[t.priority]}</span>}
        </button>
      </span>
      <span role="cell" className="task-row-status">
        <span className="col-mark" data-s={t.status} aria-hidden />
        <span className="ellipsis">{statusLabel(t.status, board)}</span>
        {trackerDiffers(t) && <span className="task-row-ext ellipsis" data-tip="Статус в трекере">{t.externalStatus}</span>}
      </span>
      <span role="cell" className="task-row-agent">
        {attention ? <><StatusIcon session={attention} /><span className="ellipsis" data-tip={attention.title}>{statusText(attention)}</span></>
          : blocked.length ? <><Lock aria-hidden /><span className="ellipsis" data-tip={blocked.join(', ')}>Ждёт зависимостей</span></>
            : owner ? <><StatusIcon session={owner} /><span className="ellipsis">Координатор</span></> : session ? (chipStates(t) ? <HarnessState t={t} session={session} sessions={sessions} /> : <><StatusIcon session={session} /><span className="ellipsis">{statusText(session)}</span></>) : null}
      </span>
      <span role="cell" className="task-row-actions">
        {/* one next step per row: the agent's chat once there is one, else the hand-off (a done task is reworked from its page) */}
        {target ? (
          <Button size="sm" variant={attention ? 'primary' : 'ghost'} icon={<MessageSquare />} onClick={() => openSession(target.id)}>
            {attention ? taskAttentionLabel(attention) : t.status === 'done' ? 'Открыть результат' : target.role === 'coordinator' ? 'К координатору' : 'Открыть чат'}
          </Button>
        ) : t.status !== 'done' && blocked.length === 0 && (
          <>
            <Button ref={btn} aria-label={`Передать агенту ${t.externalId ?? t.id}`} size="sm" variant="ghost" aria-expanded={handing} icon={<Play />} onClick={() => setHanding(true)}>Передать агенту</Button>
            {handing && <HandoffPopover task={t} anchor={btn} open onClose={() => setHanding(false)} />}
          </>
        )}
      </span>
    </div>
  )
}

/** The harness checks or reviews the task: the same explained state as the board card (agentChip), a click opens that chat. */
function HarnessState({ t, session, sessions }: { t: Task; session: Session; sessions: Map<string, Session> }) {
  const now = useNow()
  const r = t.review?.reviewerSessionId ? sessions.get(t.review.reviewerSessionId) : undefined
  const c = agentChip(t, chipChat(session), r ? chipChat(r) : null, now, dur)
  return (
    <button type="button" className="agent-badge" data-tone={c.tone} data-stalled={c.stalled || undefined} data-tip={c.tip} aria-label={`${c.text}. ${c.tip}`} onClick={() => c.open && openSession(c.open)}>
      {c.text}
    </button>
  )
}
