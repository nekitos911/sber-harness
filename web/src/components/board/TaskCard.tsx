import { memo, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react'
import { Check, ChevronRight, CircleDot, ExternalLink, LoaderCircle, Lock, MessageSquare, PauseCircle, Play, RotateCcw, X } from 'lucide-react'
import { PRIORITY } from '../../lib/format'
import { isImported, pendingDeps, taskKey } from '../../lib/tasks'
import type { AgentInfo, Priority, Session, Task, Workspace } from '../../types'
import { StatusIcon, statusText } from '../bits'
import { Button } from '../ui'
import { batchOwners } from '../../lib/taskBatch'
import { dur, sessionVisualState, STATE_LABEL } from '../../lib/sessionState'
import { taskAttentionChat, taskAttentionLabel } from '../../lib/pending'
import { useNow } from '../../lib/useNow'
import { getState, openSession, toast, useFeature, useStore } from '../../store'
import { agentChip, type ChipChat } from '../../lib/agentChip'
import { adoptSession } from '../../lib/actions'
import { runAction, useActionJob } from '../../lib/jobs'
import { api, tryApi } from '../../api'
import { materialUrl } from './taskMaterials'

export interface BoardCtx {
  owners: ReturnType<typeof batchOwners>
  byId: Map<string, Task>
  kids: Map<string, Task[]>
  sessions: Map<string, Session>
  workspaces: Map<string, Workspace>
  agents: Map<string, AgentInfo>
  onOpen: (id: string) => void
  openTracker?: (id: string) => void
  showRepo: boolean // only when the board mixes repositories; one repo on every card is noise
  trackerSync: Record<string, { text: string }> // «трекер: перевод…» after a move with tracker sync
}

const stop = (e: MouseEvent | KeyboardEvent | PointerEvent) => e.stopPropagation()

export function TrackerStatusLink({ task, ctx }: { task: Task; ctx: BoardCtx }) {
  const status = task.externalStatus?.trim() || 'Неизвестен'
  if (!isImported(task)) return <span className="muted">Локальная</span>
  if (!task.externalId || !ctx.openTracker) return <span className="ellipsis" data-tip="Последний известный статус в трекере">{status}</span>
  return <button type="button" className="task-tracker-status" aria-label={`Изменить статус в трекере · ${task.externalId} · ${status}`}
    data-tip={`Выбрать переход в трекере · ${status}`} onPointerDown={stop} onKeyDown={stop}
    onClick={e => { stop(e); ctx.openTracker?.(task.id) }}>
    <span className="ellipsis">{status}</span><ChevronRight aria-hidden />
  </button>
}

/** Shared with the task page: the same job key locks all launch buttons for this task. */
export function TaskQuickAction({ task, ctx }: { task: Task; ctx: BoardCtx }) {
  const actionKey = `start:${task.id}`
  const job = useActionJob(actionKey)
  const connected = useStore(st => st.conn === 'open')
  const attention = taskAttentionChat(task, ctx.sessions)
  const target = attention ?? ctx.owners.get(task.id)?.session ?? (task.assigneeSessionId ? ctx.sessions.get(task.assigneeSessionId) : undefined)
  const key = task.externalId ?? task.id
  if (target) {
    const label = attention ? taskAttentionLabel(attention) : 'Открыть чат'
    return <Button size="sm" variant={attention ? 'primary' : 'ghost'} icon={<StatusIcon session={target} />}
      aria-label={`${label} · ${key}`} tip={`${target.title} · ${statusText(target)}`} onPointerDown={stop} onKeyDown={stop}
      onClick={e => { stop(e); openSession(target.id) }}>{label}</Button>
  }
  if (task.status === 'done' || task.hidden) return null
  const blocked = pendingDeps(task, ctx.byId)
  if (blocked.length) return <span className="task-locked muted" data-tip={blocked.join(', ')}><Lock aria-hidden />Ждёт зависимостей</span>
  const start = () => runAction(actionKey, 'Передаём задачу агенту', async jobId => {
    const st = getState()
    const current = st.tasks.find(t => t.id === task.id)
    if (!current || current.hidden || current.status === 'done') return
    const assigned = current.assigneeSessionId ? st.sessions.find(s => s.id === current.assigneeSessionId) : undefined
    const active = assigned ?? batchOwners(st.sessions).get(current.id)?.session
    if (active) { openSession(active.id); return }
    const root = st.workspaces.some(w => w.kind === 'root')
    const ref = current.externalId
    if (ref && /^[A-Z][A-Z0-9_]*-\d+$/.test(ref) && st.features.includes('handoff') && !st.tasks.some(t => t.id === ref && t.id !== current.id)) {
      const result = await api<{ session: Session; trackerError?: string; releaseWarning?: string }>('POST', '/handoff',
        { input: ref, requestId: jobId, workspaceId: root ? undefined : current.workspaceId ?? undefined }, { jobId })
      if (result.trackerError) toast(`Трекер не ответил: ${result.trackerError}`, 'info')
      if (result.releaseWarning) toast(result.releaseWarning, 'info')
      adoptSession(result.session, getState().view === st.view)
    } else {
      const result = await api<Session & { releaseWarning?: string }>('POST', `/tasks/${encodeURIComponent(current.id)}/start`,
        { agent: st.defaultAgent ?? undefined, location: root ? 'root' : undefined }, { jobId })
      if (result.releaseWarning) toast(result.releaseWarning, 'info')
      adoptSession(result, getState().view === st.view)
    }
  }, { confirmOutcome: true })
  return <Button size="sm" variant="ghost" icon={<Play />} busy={!!job && !job.error}
    aria-label={`Передать агенту ${key}`} disabled={!connected || !!job}
    tip={job?.error || (!connected ? 'Нет связи с Harness' : 'Запустить задачу с агентом по умолчанию')}
    onPointerDown={stop} onKeyDown={stop} onClick={e => { stop(e); void start() }}>
    {job?.error ? 'Проверьте запуск' : job ? 'Запуск…' : 'Передать агенту'}
  </Button>
}

export const TaskCard = memo(function TaskCard({ task, ctx, handle }: { task: Task; ctx: BoardCtx; handle?: ReactNode }) {
  const key = task.externalId ?? task.id
  const parent = task.parentId ? ctx.byId.get(task.parentId) : undefined
  const ws = task.workspaceId ? ctx.workspaces.get(task.workspaceId) : undefined
  const url = materialUrl(task.externalUrl)
  return <>
    <div className="card-top">
      {handle}
      <span className="card-id mono">{key}</span>
      {url && <a className="card-link" href={url} target="_blank" rel="noreferrer noopener" aria-label="Открыть в трекере"
        data-tip="Открыть в трекере" onClick={stop} onKeyDown={stop} onPointerDown={stop}><ExternalLink /></a>}
      {parent && <span className="card-parent mono" data-tip={parent.title}>↳ {taskKey(parent, ctx.byId)}</span>}
      <span className="grow" />
      {task.hidden && <span className="chip">скрыта</span>}
      {task.priority && <PriorityMark p={task.priority} />}
    </div>
    <button type="button" className="card-title" onKeyDown={stop}>{task.title}</button>
    {ws && ctx.showRepo && <span className="ellipsis muted task-project">{ws.name}</span>}
    <div className="task-card-actions">
      <TrackerStatusLink task={task} ctx={ctx} />
      <TaskQuickAction task={task} ctx={ctx} />
    </div>
    {ctx.trackerSync[task.id] && <span className="card-sync" role="status">{ctx.trackerSync[task.id].text}</span>}
  </>
})

function PriorityMark({ p }: { p: Priority }) {
  const level = p === 'high' ? 3 : p === 'medium' ? 2 : 1
  return (
    <svg className="prio" data-p={p} viewBox="0 0 12 12" role="img" aria-label={`Приоритет: ${PRIORITY[p]}`}>
      <title>{`Приоритет: ${PRIORITY[p]}`}</title>
      {[0, 1, 2].map((i) => (
        <rect key={i} x={1 + i * 4} y={8 - i * 3} width="2.5" height={3 + i * 3} rx="0.6" opacity={i < level ? 1 : 0.25} />
      ))}
    </svg>
  )
}

/** Session -> what agentChip needs: its visual state, words and since when it is in it. */
export const chipChat = (s: Session): ChipChat => {
  const v = sessionVisualState(s)
  return { id: s.id, title: s.title, state: v, label: STATE_LABEL[v], since: s.finishedAt ?? s.lastEventAt ?? s.lastActivityAt, archived: s.archived, queued: s.queued }
}

/**
 * What the harness does with the task (checks, review) and since when; the tooltip names the chat a click opens.
 * A review nobody runs reads as stalled; a stopped or stuck one offers «Повторить ревью» (feature review-retry).
 */
export function AgentBadge({ task, session, ctx }: { task: Task; session: Session; ctx: BoardCtx }) {
  const now = useNow()
  const retryOn = useFeature('review-retry')
  const [busy, setBusy] = useState(false)
  const rid = task.review?.reviewerSessionId
  const reviewer = (rid ? ctx.sessions.get(rid) : undefined)
    ?? (task.review ? undefined : [...ctx.sessions.values()].filter((x) => x.parentId === session.id && x.role === 'reviewer').sort((a, b) => b.createdAt - a.createdAt)[0])
  const c = agentChip(task, chipChat(session), reviewer ? chipChat(reviewer) : null, now, dur)
  const Icon = c.spin ? LoaderCircle : c.stalled ? PauseCircle : c.tone === 'fail' ? X : c.tone === 'wait' ? CircleDot : Check
  const go = (fn: () => void) => (e: MouseEvent) => { e.stopPropagation(); fn() }
  const retry = async () => {
    setBusy(true)
    await tryApi('POST', `/tasks/${encodeURIComponent(task.id)}/review`)
    setBusy(false)
  }
  return (
    <span className="agent-badge-wrap" onPointerDown={stop} onKeyDown={stop}>
      <button type="button" className="agent-badge" data-tone={c.tone} data-stalled={c.stalled || undefined} data-tip={c.tip} aria-label={`${c.text}. ${c.tip}`}
        onClick={go(() => c.open && openSession(c.open))}>
        <Icon className={c.spin ? 'spinner' : undefined} aria-hidden />
        {c.text}
      </button>
      {task.agentState === 'review_stopped' && (
        <button type="button" className="btn btn-ghost btn-xs" onClick={go(() => openSession(session.id))}><MessageSquare />Чат агента</button>
      )}
      {c.retry && retryOn && (
        <button type="button" className="btn btn-ghost btn-xs" disabled={busy} onClick={go(() => void retry())}
          data-tip="Запустить ревью силами harness ещё раз"><RotateCcw className={busy ? 'spinner' : undefined} />Повторить ревью</button>
      )}
    </span>
  )
}
