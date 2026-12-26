import { useLayoutEffect, useRef, useState } from 'react'
import { api, ApiError, errorText } from '../api'
import { closeDialog, openSession, setState, toast, useStore } from '../store'
import { ago, basename, plural } from '../lib/format'
import { loadDraft, saveDraft } from '../lib/draft'
import { loadRecovery } from '../lib/recovery'
import type { RecoveryItem, RecoveryState } from '../types'
import { Modal } from './ui/Dialog'
import { Checkbox, MenuButton } from './ui'
import { Ellipsis, MessageSquare } from 'lucide-react'


const preChecked = (s: RecoveryItem) => s.role === 'worker' || s.role === 'coordinator' || s.role === 'reviewer' || !!s.subagents?.length

// Older runtimes can only recheck the selection before submission.
async function stillInterrupted(rows: RecoveryItem[]) {
  if (rows.every(row => row.revision)) return true
  const latest = await api<RecoveryState>('GET', '/recovery', undefined, { timeoutMs: 12000 })
  const current = new Map(latest.sessions.map(s => [s.id, s]))
  if (rows.every(row => {
    const now = current.get(row.id)
    return now && now.at === row.at && now.reason === row.reason && now.interrupted === row.interrupted
  })) return true
  setState({ recovery: latest.sessions.length ? latest : null })
  toast('Список прерванных чатов изменился. Проверьте выбор во «Входящих».')
  return false
}

export function RecoveryDialog() {
  const recovery = useStore((s) => s.recovery)
  const sessions = useStore((s) => s.sessions)
  const tasks = useStore((s) => s.tasks)
  // Don't select newly interrupted turns in an open confirmation.
  const [batch] = useState(() => new Map(recovery?.sessions.map(s => [s.id, s.revision ?? s.at])))
  const items = recovery?.sessions.filter(s => batch.get(s.id) === (s.revision ?? s.at)) ?? []
  const [picked, setPicked] = useState<Set<string>>(() => new Set((items.length === 1 ? items : items.filter(preChecked)).map((s) => s.id)))
  const [message, setMessage] = useState(() => loadDraft<string>('recovery:message') ?? recovery?.message ?? '')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')
  const submitting = useRef(false)
  const many = batch.size > 1
  const chosen = items.filter(s => picked.has(s.id))
  const checks = chosen.filter(it => it.reason === 'unknown_result').length
  const canInstruct = chosen.some(row => {
    if (row.reason === 'unknown_result' || row.interrupted === false) return false
    const session = sessions.find(s => s.id === row.id)
    const cut = session?.interrupted
    return !session?.plan && !(cut && 'queued' in cut && cut.queued)
  })

  useLayoutEffect(() => {
    if (!items.length) closeDialog()
  }, [items.length])
  if (!items.length) return null

  const removeRows = (ids: string[]) => setState(s => {
    const rest = s.recovery?.sessions.filter(x => !ids.includes(x.id) || batch.get(x.id) !== (x.revision ?? x.at)) ?? []
    return { recovery: rest.length ? { ...s.recovery!, sessions: rest } : null }
  })
  const edit = (v: string) => { setMessage(v); saveDraft('recovery:message', v === recovery?.message ? null : v) }
  const toggle = (id: string, on: boolean) => setPicked((p) => { const n = new Set(p); if (on) n.add(id); else n.delete(id); return n })
  const dismiss = async (row: RecoveryItem) => {
    if (submitting.current) return
    submitting.current = true
    setBusy(true)
    setFeedback('')
    try {
      if (!await stillInterrupted([row])) return
      const result = await api<{ dismissed: string[] }>('POST', '/recovery/dismiss', {
        sessionIds: [row.id], expectedRevisions: row.revision ? [row.revision] : undefined,
      }, { timeoutMs: 12000 })
      if (!Array.isArray(result?.dismissed) || !result.dismissed.includes(row.id)) throw new Error('Сервер не подтвердил скрытие уведомления.')
      removeRows([row.id])
      void loadRecovery(false)
    } catch (e) { setFeedback(errorText(e)); void loadRecovery(false) }
    finally { submitting.current = false; setBusy(false) }
  }
  const resume = async () => {
    if (submitting.current || !chosen.length) return
    submitting.current = true
    setFeedback('')
    setBusy(true)
    try {
      if (!await stillInterrupted(chosen)) return
      const instruction = canInstruct ? message.trim() : ''
      const sessionIds = chosen.map(s => s.id)
      const result = await api<{ resumed: string[] }>('POST', '/recovery/resume', {
        sessionIds, message: instruction || undefined,
        expectedRevisions: chosen.every(s => s.revision) ? chosen.map(s => s.revision) : undefined,
      }, { timeoutMs: 12000 })
      const resumed = new Set(Array.isArray(result?.resumed) ? result.resumed : [])
      const ids = sessionIds.filter(id => resumed.has(id))
      if (!ids.length) {
        setFeedback('Сервер не подтвердил продолжение. Проверьте текущий ход в чате.')
        void loadRecovery(false)
        return
      }
      removeRows(ids)
      if (ids.length < sessionIds.length) {
        setFeedback(`Продолжено чатов: ${ids.length} из ${sessionIds.length}. Проверьте оставшиеся чаты.`)
        return
      }
      if (instruction && loadDraft('recovery:message') === message) saveDraft('recovery:message', null)
      closeDialog() // the rest (if any) stays under «Прерванные» in the inbox
      if (ids.length === 1) openSession(ids[0])
      else toast(`Передано на продолжение: ${ids.length}`, 'ok')
    } catch (e) {
      setFeedback(e instanceof ApiError && e.responseLost
        ? 'Ответ сервера потерян. Проверьте состояние чатов перед повтором.' : errorText(e))
      void loadRecovery(false)
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return (
    <Modal
      title={many ? 'Прерванные чаты' : 'Работа прервалась'}
      submitLabel={many ? 'Продолжить (' + chosen.length + ')' : 'Продолжить работу'}
      cancelLabel="Позже"
      lockWhileBusy
      busy={busy}
      disabled={!chosen.length}
      wide
      onClose={closeDialog}
      onSubmit={() => void resume()}
    >
      <div className="recovery-content">
      {many && <div className="recovery-choose">
        <Checkbox checked={chosen.length === items.length} indeterminate={chosen.length > 0 && chosen.length < items.length}
          disabled={busy} onChange={(on) => setPicked(new Set(on ? items.map(it => it.id) : []))}>Выбрать все</Checkbox>
        <span className="num muted">Выбрано {chosen.length} из {items.length}</span>
      </div>}
      {feedback && <p className="field-error" role="status">{feedback}</p>}
      <ul className="recovery-list" inert={busy}>
        {items.map((it) => {
          const s = sessions.find((x) => x.id === it.id)
          const task = it.taskId ? tasks.find((t) => t.id === it.taskId) : undefined
          const title = task?.title || it.title
          return (
            <li key={it.id} className="recovery-row">
              <div className="recovery-name">
                {many && <Checkbox checked={picked.has(it.id)} disabled={busy} onChange={(v) => toggle(it.id, v)}><span className="sr-only">{title}</span></Checkbox>}
                <button type="button" className="recovery-title" aria-description="Открыть переписку" data-tip={title} data-tip-trunc onClick={() => { closeDialog(); openSession(it.id) }}>
                  <strong className="ellipsis">{title}</strong>
                  {task && <span className="chip chip-mono">{task.externalId ?? task.id}</span>}
                </button>
              </div>
              <span className="recovery-meta">
                <span className="mono ellipsis" data-tip={it.cwd}>{basename(s?.worktreePath || it.cwd)}{s?.branch ? ` · ${s.branch}` : ''}</span>
                {it.interrupted === false ? <span className="ellipsis">сам не прерван</span>
                  : it.lastActivity && <span className="ellipsis">{/^harness\.ask\b/i.test(it.lastActivity) ? 'Агент ждал ответа' : it.lastActivity}</span>}
                <span className="num">{ago(it.at)}</span>
              </span>
              {!!it.subagents?.length && (
                <span className="recovery-meta muted" data-tip={it.subagents.map((x) => x.title).join('\n')}>
                  {it.subagents.length} {plural(it.subagents.length, 'исполнитель', 'исполнителя', 'исполнителей')} у координатора
                </span>
              )}
              {!many ? <button className="btn btn-ghost btn-sm" type="button" onClick={() => { closeDialog(); openSession(it.id) }}><MessageSquare />Открыть чат</button>
                : <MenuButton label={`Действия: ${it.title}`} icon={<Ellipsis />} align="right" items={[
                  { label: 'Посмотреть переписку', onSelect: () => { closeDialog(); openSession(it.id) } },
                  ...(it.reason !== 'unknown_result' ? [{ label: 'Скрыть уведомление', onSelect: () => void dismiss(it) }] : []),
                ]} />}
            </li>
          )
        })}
      </ul>
      <div className="recovery-next">
        {checks > 0 && <p>Агент восстановит контекст. Если неясно, завершилась ли операция, он запросит подтверждение в чате.</p>}
        {!checks && !!chosen.length && <p>История и очередь сохранены.</p>}
        {!chosen.length && <p>Выберите чаты для продолжения.</p>}
      </div>
      {canInstruct && (
        <details className="recovery-instruction">
          <summary>Инструкция при продолжении</summary>
          <textarea aria-label="Инструкция при продолжении" className="textarea" rows={3} value={message} disabled={busy} onChange={(e) => edit(e.target.value)} />
        </details>
      )}
      </div>
    </Modal>
  )
}
