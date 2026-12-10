import { useMemo, useState } from 'react'
import { api, errorText, tryApi } from '../api'
import { closeDialog, openSession, setState, toast, useStore } from '../store'
import { ago, basename, plural } from '../lib/format'
import { loadDraft, saveDraft } from '../lib/draft'
import { loadRecovery } from '../lib/recovery'
import type { RecoveryItem } from '../types'
import { StatusIcon } from './bits'
import { Modal } from './ui/Dialog'
import { Checkbox, MenuButton } from './ui'
import { Ellipsis } from 'lucide-react'

const REASON: Record<RecoveryItem['reason'], string> = { reboot: 'Перезагрузка ПК', harness_restart: 'Перезапуск harness', crash: 'Сбой', unknown_result: 'Исход работы инструмента неизвестен' }

const preChecked = (s: RecoveryItem) => s.role === 'worker' || s.role === 'coordinator' || s.role === 'reviewer' || !!s.subagents?.length

export function RecoveryDialog() {
  const recovery = useStore((s) => s.recovery)
  const sessions = useStore((s) => s.sessions)
  const tasks = useStore((s) => s.tasks)
  // The rows as the dialog opened: resumed ones stay (their status turns «работает» live), dismissed ones go.
  const [items, setItems] = useState(() => recovery?.sessions ?? [])
  const [picked, setPicked] = useState<Set<string>>(() => new Set((items.length === 1 ? items : items.filter(preChecked)).map((s) => s.id)))
  const [message, setMessage] = useState(() => loadDraft<string>('recovery:message') ?? recovery?.message ?? '')
  const [resumed, setResumed] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const reasons = useMemo(() => [...new Set(items.map((s) => REASON[s.reason] ?? s.reason))].join(' · '), [items])
  const left = items.filter((s) => !resumed.has(s.id))
  const chosen = left.filter((s) => picked.has(s.id))

  const edit = (v: string) => { setMessage(v); saveDraft('recovery:message', v === recovery?.message ? null : v) }
  const toggle = (id: string, on: boolean) => setPicked((p) => { const n = new Set(p); if (on) n.add(id); else n.delete(id); return n })
  const dismiss = async (id: string) => {
    if ((await tryApi('POST', '/recovery/dismiss', { sessionIds: [id] })) === undefined) return
    setItems((list) => list.filter((x) => x.id !== id))
    setState((s) => ({ recovery: s.recovery && s.recovery.sessions.length > 1 ? { ...s.recovery, sessions: s.recovery.sessions.filter((x) => x.id !== id) } : null }))
  }
  const resume = async (rows: RecoveryItem[]) => {
    if (busy || !rows.length) return
    setBusy(true)
    try {
      const { resumed: ids } = await api<{ resumed: string[] }>('POST', '/recovery/resume', { sessionIds: rows.map((s) => s.id), message: message.trim() || undefined })
      setResumed((r) => new Set([...r, ...ids]))
      saveDraft('recovery:message', null)
      if (!ids.length) {
        closeDialog()
        await loadRecovery(false)
        if (rows.length === 1) openSession(rows[0].id)
        toast('Состояние уже изменилось. Проверьте последний ход в чате.', 'info')
        return
      }
      setState((s) => {
        const rest = s.recovery?.sessions.filter((x) => !ids.includes(x.id)) ?? []
        return { recovery: rest.length ? { ...s.recovery!, sessions: rest } : null }
      })
      closeDialog() // the rest (if any) stays under «Прерванные» in the inbox
      if (ids.length === 1) openSession(ids[0])
      else toast(`Передано на продолжение: ${ids.length}`, 'ok')
    } catch (e) {
      toast(`Не удалось продолжить: ${errorText(e)}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="Вернуться к работе"
      submitLabel={left.length > 1 ? `Продолжить выбранные (${chosen.length})` : left.length ? 'Продолжить работу' : 'Готово'}
      cancelLabel="Позже"
      focusSubmit
      busy={busy}
      disabled={left.length > 0 && !chosen.length}
      wide
      onClose={closeDialog}
      onSubmit={() => (left.length ? void resume(chosen) : closeDialog())}
    >
      <p className="muted">{reasons ? `${reasons}. ` : ''}В этих чатах осталась незавершённая работа. История и рабочие деревья сохранены.</p>
      {left.length > 1 && <Checkbox checked={chosen.length === left.length} disabled={busy} onChange={(on) => setPicked(new Set(on ? left.map((it) => it.id) : []))}>Выбрать все</Checkbox>}
      <ul className="recovery-list">
        {items.map((it) => {
          const s = sessions.find((x) => x.id === it.id)
          const task = it.taskId ? tasks.find((t) => t.id === it.taskId) : undefined
          const done = resumed.has(it.id)
          return (
            <li key={it.id} className="recovery-row" data-done={done || undefined}>
              <Checkbox checked={done || picked.has(it.id)} disabled={done} onChange={(v) => toggle(it.id, v)}>
                <span className="recovery-title">
                  {s ? <StatusIcon session={s} /> : null}
                  <strong className="ellipsis" title={it.title}>{task?.title || it.title}</strong>
                  {task && <span className="chip chip-mono">{task.externalId ?? task.id}</span>}
                </span>
              </Checkbox>
              <span className="recovery-meta">
                <span className="mono ellipsis" data-tip={it.cwd}>{basename(s?.worktreePath || it.cwd)}{s?.branch ? ` · ${s.branch}` : ''}</span>
                {it.interrupted === false ? <span className="ellipsis">сам не прерван</span>
                  : it.lastActivity && <span className="ellipsis">прервано на: <span className="mono">{it.lastActivity}</span></span>}
                <span className="num">{ago(it.at)}</span>
              </span>
              {!!it.subagents?.length && (
                <span className="recovery-meta muted" data-tip={it.subagents.map((x) => x.title).join('\n')}>
                  {it.subagents.length} {plural(it.subagents.length, 'исполнитель', 'исполнителя', 'исполнителей')} у координатора
                </span>
              )}
              {done ? <span className="recovery-state">продолжена</span>
                : <MenuButton label={`Действия: ${it.title}`} icon={<Ellipsis />} align="right" items={[
                  { label: 'Посмотреть переписку', onSelect: () => { closeDialog(); openSession(it.id) } },
                  { label: 'Убрать из восстановления', onSelect: () => void dismiss(it.id) },
                ]} />}
            </li>
          )
        })}
      </ul>
      {left.length > 0 && (
        <details className="recovery-instruction">
          <summary>Инструкция при продолжении</summary>
          <textarea aria-label="Инструкция при продолжении" className="textarea" rows={3} value={message} onChange={(e) => edit(e.target.value)} />
        </details>
      )}
    </Modal>
  )
}
