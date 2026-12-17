import { LoaderCircle, LockKeyhole, Square } from 'lucide-react'
import { api } from '../../api'
import { useStore } from '../../store'
import { runAction, useActionJob } from '../../lib/jobs'
import { stopSession } from '../../lib/sessionActions'
import type { Session } from '../../types'
import { Button, IconButton } from '../ui'

export function StopWorker({ session }: { session: Session }) {
  const job = useActionJob('stop:' + session.id)
  if (session.virtual || session.archived || session.turnClosing || session.status !== 'running' && !session.executionQueued) return null
  return <IconButton size="sm" label={(session.executionQueued ? 'Отменить запуск' : 'Остановить исполнителя') + ' · ' + (session.title || session.id)}
    disabled={!!job || session.stopping} icon={<Square />} onClick={() => void stopSession(session)} />
}

export function StopCommand({ owner, id, compact }: { owner: string; id: string; compact?: boolean }) {
  const shell = useStore(st => (st.messages[owner]?.find(m => m.id === id) ??
    st.transcripts[owner]?.refs.find(m => m.id === id))?.tool?.bgShell)
  const connected = useStore(st => st.conn === 'open')
  const key = 'stop-background:' + owner + ':' + id
  const job = useActionJob(key)
  if (shell?.state !== 'running') return null
  const stop = () => void runAction(key, 'Останавливаем команду', async () => {
    await api('POST', '/sessions/' + encodeURIComponent(owner) + '/background/' + encodeURIComponent(id) + '/stop')
  })
  const disabled = !connected || !shell.canStop || !!job
  if (!shell.canStop || !connected) {
    const reason = !connected ? 'Нет связи с Harness.' : shell.stopReason || 'Нет подтверждения принадлежности процесса чату.'
    const checking = connected && shell.checkingStop === true
    const status = checking ? 'Проверяем возможность остановки' : 'Остановка недоступна'
    const next = !connected ? 'Дождитесь восстановления связи.' : checking
      ? 'Дождитесь результата проверки.' : 'Следите за итогом команды в карточке.'
    return compact
      ? <details className="chat-stop-reason">
        <summary className="icon-btn icon-btn-sm" aria-label={status} aria-description={reason + ' ' + next} data-tip={reason}>
          {checking ? <LoaderCircle className="spin" aria-hidden /> : <LockKeyhole aria-hidden />}
        </summary>
        <small>{reason} {next}</small>
      </details>
      : <p className="chat-command-note" role="status" tabIndex={0}>{reason} {next}</p>
  }
  const label = 'Остановить фоновую команду'
  return compact
    ? <IconButton size="sm" label={label} disabled={disabled} icon={<Square />} onClick={stop} />
    : <Button size="sm" icon={<Square />} busy={!!job} disabled={disabled} tip={label} onClick={stop}>Остановить команду</Button>
}
