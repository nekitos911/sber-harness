import { useLayoutEffect, useRef, useState } from 'react'
import { useStore } from '../../store'
import { PRIORITY, statusLabel } from '../../lib/format'
import type { Task } from '../../types'
import { MoreRows } from '../ScrollList'
import { TaskQuickAction, TrackerStatusLink, type BoardCtx } from './TaskCard'


const PAGE = 64
let taskListScroll = 0
let taskListLimit = PAGE

export function TaskList({ ids, ctx }: { ids: string[]; ctx: BoardCtx }) {
  const scroll = useRef<HTMLDivElement>(null)
  // Restore enough rows before applying scrollTop on return from another screen.
  const [limit, setLimit] = useState(() => taskListScroll ? taskListLimit : PAGE)
  useLayoutEffect(() => { if (scroll.current) scroll.current.scrollTop = taskListScroll }, [])
  useLayoutEffect(() => {
    if (ids.length <= PAGE) setLimit(PAGE)
  }, [ids.length])
  return (
    <div ref={scroll} onScroll={(e) => { taskListScroll = e.currentTarget.scrollTop; taskListLimit = limit }}
      onKeyDown={e => {
        if (e.key !== 'End' || e.defaultPrevented || !(e.target instanceof HTMLButtonElement) || !e.currentTarget.contains(e.target)) return
        e.preventDefault()
        setLimit(Math.max(PAGE, ids.length))
        requestAnimationFrame(() => scroll.current?.querySelector<HTMLButtonElement>('.task-row:last-child .task-row-main')?.focus())
      }}
      className="task-list" role="table" aria-label="Задачи" aria-rowcount={ids.length + 1} data-tip-quiet>
      <div className="task-row task-head" role="row">
        <span role="columnheader">Ключ</span>
        <span role="columnheader">Задача</span>
        <span role="columnheader">В трекере</span>
        <span role="columnheader">На доске</span>
        <span role="columnheader" aria-label="Действие" />
      </div>
      {ids.slice(0, limit).map((id) => {
        const t = ctx.byId.get(id)
        return t ? <TaskRow key={id} t={t} ctx={ctx} /> : null
      })}
      {limit < ids.length && <div role="row"><div role="cell">
        <MoreRows onMore={() => setLimit(n => n + PAGE)} />
      </div></div>}
    </div>
  )
}

function TaskRow({ t, ctx }: { t: Task; ctx: BoardCtx }) {
  const board = useStore(s => s.settings?.board)
  const key = t.externalId ?? t.id
  const local = statusLabel(t.status, board)
  return (
    <div className="task-row" role="row" data-child={t.parentId ? true : undefined} data-status={t.status}>
      <span role="cell" className="mono task-row-key" data-tip={key} data-tip-trunc>{key}</span>
      <span role="cell" className="task-row-cell-main">
        <button type="button" className="task-row-main" data-tip={t.title} data-tip-trunc onClick={() => ctx.onOpen(t.id)}>
          {t.parentId && <span className="task-row-parent mono" data-tip={`Подзадача ${ctx.byId.get(t.parentId)?.externalId ?? t.parentId}`} aria-hidden>↳</span>}
          <span className="task-row-title ellipsis">{t.title}</span>
          {t.hidden && <span className="chip">скрыта</span>}
          {t.priority && <span className="task-list-priority" data-priority={t.priority} aria-label={`Приоритет: ${PRIORITY[t.priority]}`}>{PRIORITY[t.priority]}</span>}
        </button>
      </span>
      <span role="cell" className="task-row-status"><TrackerStatusLink task={t} ctx={ctx} /></span>
      <span role="cell" className="task-row-local muted" data-tip={`Колонка доски · ${local}`}>
        <span className="col-mark" data-s={t.status} aria-hidden />
        <span className="ellipsis">{local}</span>
      </span>
      <span role="cell" className="task-row-actions"><TaskQuickAction task={t} ctx={ctx} /></span>
    </div>
  )
}
