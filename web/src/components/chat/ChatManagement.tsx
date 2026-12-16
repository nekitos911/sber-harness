import { useState } from 'react'
import { Archive, ArchiveRestore, Trash2 } from 'lucide-react'
import { api, errorText } from '../../api'
import { closeSessionTab, setState, toast } from '../../store'
import type { Session } from '../../types'
import { Button } from '../ui'
import { ago } from '../../lib/format'

type Proposal = Extract<Session['chatManagement'], { state: 'pending' }>
const labels = {
  hide: ['Скрыть из списка', 'Чаты останутся на экране «Агенты» и вернутся при продолжении работы.', Archive],
  show: ['Показать в списке', 'Чаты вернутся в боковую панель без запуска.', ArchiveRestore],
  archive: ['Перенести в архив', 'Переписка останется доступна на экране «Агенты».', Archive],
  restore: ['Вернуть из архива', 'Чаты вернутся в список. Задачи не запустятся.', ArchiveRestore],
  delete: ['Удалить навсегда', 'Будут удалены переписка, вложения и временные файлы выбранных чатов. Файлы проектов и рабочие деревья сохранятся.', Trash2],
} as const

export function ChatManagement({ sessionId, proposal }: { sessionId: string; proposal: Proposal }) {
  const { action, items } = proposal
  const [label, detail, Icon] = labels[action]
  const [checked, setChecked] = useState(() => new Set(items.filter(item => !item.blocked).map(item => item.id)))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async (apply: boolean) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const result = await api<{ completed: string[]; failed: string[]; state: 'applied' | 'partial' | 'cancelled' }>(
        'POST', '/sessions/' + encodeURIComponent(sessionId) + '/chat-management',
        { proposalId: proposal.id, decision: apply ? 'apply' : 'cancel', ...(apply && { sessionIds: [...checked] }) })
      if (action === 'archive' || action === 'delete') for (const id of result.completed) closeSessionTab(id)
      setState(st => ({ sessions: st.sessions.filter(s => action !== 'delete' || !result.completed.includes(s.id)).map(s =>
        s.id === sessionId && s.chatManagement?.id === proposal.id ? { ...s, chatManagement: { id: proposal.id, state: result.state } }
          : result.completed.includes(s.id) ? { ...s, archived: action === 'archive', sidebarHidden: action === 'hide' } : s) }))
      if (result.failed.length) toast('Не удалось подтвердить действие для ' + result.failed.length + ' чатов. Сверьте список.', 'error')
    } catch (e) { setError(errorText(e)) }
    finally { setBusy(false) }
  }
  return <section className="chat-proposal" aria-label="Подтверждение действий с чатами">
    <strong><Icon aria-hidden size={16} />{label}</strong>
    <p>{detail}</p>
    <div className="chat-proposal-list">
      {items.map(item => <label key={item.id} data-blocked={item.blocked ? '' : undefined}>
        <input type="checkbox" checked={checked.has(item.id)} disabled={busy || !!item.blocked} onChange={() => {
          const next = new Set(checked)
          if (next.has(item.id)) next.delete(item.id)
          else next.add(item.id)
          setChecked(next)
        }} />
        <span><bdi>{item.title}</bdi>
          <small>{[item.kind === 'worker' ? 'Исполнитель' : 'Чат', item.taskId, item.nodeId, item.id,
            item.lastActivityAt && ago(item.lastActivityAt), item.blocked].filter(Boolean).join(' · ')}</small>
        </span>
      </label>)}
    </div>
    {error && <span role="alert" className="field-error">{error}</span>}
    <div className="chat-proposal-actions">
      <Button size="sm" disabled={busy} onClick={() => void submit(false)}>Отмена</Button>
      <Button size="sm" variant={action === 'delete' ? 'danger' : 'primary'} busy={busy} disabled={!checked.size}
        onClick={() => void submit(true)}>{label} ({checked.size})</Button>
    </div>
  </section>
}
