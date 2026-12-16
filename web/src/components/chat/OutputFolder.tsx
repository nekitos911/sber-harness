import { useState } from 'react'
import { FolderOpen } from 'lucide-react'
import { api, errorText } from '../../api'
import { setState, toast } from '../../store'
import type { Session } from '../../types'
import { Button, Dialog } from '../ui'
import { FolderPicker } from '../FolderPicker'

function useOutput(session: Session, onClose?: () => void) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async (decision: 'approve' | 'revoke' | 'cancel', path?: string, proposalId?: string) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const result = await api<Pick<Session, 'outputFolder'>>('PUT', '/sessions/' + encodeURIComponent(session.id) + '/output-folder',
        { decision, path, proposalId, expectedId: session.outputFolder?.id })
      setState(st => ({ sessions: st.sessions.map(s => s.id !== session.id ? s : { ...s, outputProposal: null, outputFolder: result.outputFolder }) }))
      if (decision !== 'cancel') toast(result.outputFolder ? 'Папка результатов выбрана' : 'Выбор папки сброшен', 'ok')
      onClose?.()
    } catch (e) { setError(errorText(e)) }
    finally { setBusy(false) }
  }
  return { busy, error, submit }
}

const grant = 'Координатор сможет читать данные и сохранять отчёты в этой папке. Исполнители получат запись только в назначенные файлы. При замене сохранится предыдущая версия.'
const fullAccess = (s: Session) => ['auto', 'auto-full'].includes(s.approvalPolicy?.requested ?? s.approvalMode ?? '')

export function OutputRequest({ session }: { session: Session }) {
  const { busy, error, submit } = useOutput(session)
  const offer = session.outputProposal
  if (!offer) return null
  return <section className="chat-proposal" aria-label="Запрос папки результатов">
    <strong><FolderOpen size={16} aria-hidden />Сохранять результаты в этой папке?</strong>
    <code dir="auto">{offer.path}</code>
    <p>{grant}</p>
    {error && <span className="field-error" role="alert">{error}</span>}
    <div className="chat-proposal-actions">
      <Button size="sm" disabled={busy} onClick={() => void submit('cancel', undefined, offer.id)}>Отклонить</Button>
      <Button size="sm" variant="primary" busy={busy} onClick={() => void submit('approve', offer.path, offer.id)}>Разрешить для чата</Button>
    </div>
  </section>
}

export function OutputSettings({ session, onClose }: { session: Session; onClose: () => void }) {
  const { busy, error, submit } = useOutput(session, onClose)
  const full = fullAccess(session)
  const [path, setPath] = useState(session.outputFolder?.path ?? session.outputProposal?.path ?? '')
  const [picking, setPicking] = useState(false)
  if (picking) return <FolderPicker title="Папка результатов" initial={session.cwd}
    onPick={next => { setPath(next); setPicking(false) }} onClose={() => setPicking(false)} />
  return <Dialog title="Папка результатов" submitLabel={full ? 'Выбрать для чата' : 'Разрешить для чата'} cancelLabel="Отмена"
    busy={busy} onClose={onClose} onSubmit={() => path ? void submit('approve', path) : setPicking(true)}>
    <div className="chat-dirs">
      <p>{full ? 'При полном доступе файлы можно сохранять по абсолютному пути. При желании выберите общую папку по умолчанию рядом с проектами.'
        : 'Выберите существующую папку рядом с проектами, вне репозиториев Git.'}</p>
      {path && <p><code dir="auto">{path}</code></p>}
      <Button icon={<FolderOpen />} disabled={busy} onClick={() => setPicking(true)}>Выбрать папку…</Button>
      {!full && <p>{grant}</p>}
      {session.outputFolder && <Button disabled={busy} onClick={() => void submit('revoke')}>{full ? 'Сбросить выбор' : 'Отключить доступ'}</Button>}
      {error && <span role="alert" className="field-error">{error}</span>}
    </div>
  </Dialog>
}
