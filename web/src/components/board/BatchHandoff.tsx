import { useState } from 'react'
import { api } from '../../api'
import { adoptSession } from '../../lib/actions'
import { runAction, useActionJob } from '../../lib/jobs'
import { taskProject } from '../../lib/taskProjects'
import { useStore } from '../../store'
import type { Session } from '../../types'
import { Dialog, Textarea } from '../ui'
import type { BoardCtx } from './TaskCard'

export function BatchHandoff({ ids, ctx, onClose }: { ids: string[]; ctx: BoardCtx; onClose: () => void }) {
  const [selected, setSelected] = useState<string[]>([])
  const [input, setInput] = useState('')
  const [error, setError] = useState('')
  const connected = useStore(s => s.conn === 'open')
  const busy = useActionJob('board-batch')
  const available = ids.filter(id => {
    const task = ctx.byId.get(id)
    if (!task || task.hidden || task.status === 'done' || !task.workspaceId || ctx.owners.has(id)) return false
    const workspace = ctx.workspaces.get(task.workspaceId)
    const assignee = task.assigneeSessionId && ctx.sessions.get(task.assigneeSessionId)
    return taskProject(workspace) &&
      (!assignee || assignee.archived || ['done', 'failed', 'stopped'].includes(assignee.status))
  })
  const eligible = new Set(available)
  const lost = selected.filter(id => !eligible.has(id))
  const picked = new Set(selected)
  const all = available.length > 0 && available.every(id => picked.has(id))
  const disabled = !connected || !input.trim() || !selected.length || !!lost.length
  const send = () => runAction('board-batch', 'Передаём задачи координатору', async jobId => {
    setError('')
    if (disabled) throw new Error('Проверьте выбранные задачи и проекты.')
    const projects = new Set(selected.map(id => ctx.byId.get(id)!.workspaceId))
    const workspaceId = projects.size === 1 ? [...projects][0] : undefined
    const result = await api<{ session: Session }>('POST', '/handoff', { input, taskIds: selected, workspaceId }, { jobId })
    onClose()
    adoptSession(result.session)
  }, { inline: true, onError: setError })
  return <Dialog wide title="Передать задачи координатору" submitLabel="Передать задачи" busy={!!busy} lockWhileBusy
    disabled={disabled} onSubmit={() => void send()} onClose={onClose}>
    <fieldset className="batch-fields" disabled={!!busy}>
      <label><input type="checkbox" checked={all} disabled={!available.length}
        ref={el => { if (el) el.indeterminate = !all && selected.some(id => eligible.has(id)) }}
        onChange={() => setSelected(all ? [] : [...available])} /> Все доступные ({available.length})</label>
      {!available.length && <p role="status">Нет свободных задач с привязанным проектом. Проверьте фильтры и проекты в карточках.</p>}
      <div className="batch-list">
        {[...available, ...lost].map(id => {
          const task = ctx.byId.get(id)
          return <label key={id}><input type="checkbox" checked={picked.has(id)}
            onChange={e => setSelected(e.target.checked ? [...selected, id] : selected.filter(item => item !== id))} />
            <span><strong>{task?.externalId || id}</strong> {task?.title}
              <small>{task?.workspaceId && ctx.workspaces.get(task.workspaceId)?.name}{!eligible.has(id) && ' · больше недоступна'}</small>
            </span></label>
        })}
      </div>
      {lost.length > 0 && <p role="status">Снимите отметки с недоступных задач перед отправкой.</p>}
      <label htmlFor="batch-instruction">Поручение координатору · выбрано {selected.length}</label>
      <Textarea id="batch-instruction" aria-label="Поручение координатору" placeholder="Что сделать для каждой задачи и как проверить результат?" value={input} rows={input.length > 200 ? 7 : 3}
        onChange={e => setInput(e.target.value)} />
      {error && <p role="alert">{error}</p>}
    </fieldset>
  </Dialog>
}
