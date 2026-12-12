import { LockKeyhole, Square } from 'lucide-react'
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
  const label = !connected ? 'Нет связи с сервером' : !shell.canStop ? 'Не удалось подтвердить, что процесс принадлежит чату' : 'Остановить фоновую команду'
  if (!shell.canStop || !connected) return compact ? <IconButton size="sm" label="Остановка недоступна"
    aria-disabled="true" aria-description={label} data-tip={label} icon={<LockKeyhole />} /> : <p className="chat-command-note">
    {!connected ? 'Нет связи с Harness.' : 'Остановка недоступна. Harness не смог подтвердить владельца процесса.'}
  </p>
  return compact
    ? <IconButton size="sm" label={label} disabled={disabled} icon={<Square />} onClick={stop} />
    : <Button size="sm" icon={<Square />} busy={!!job} disabled={disabled} tip={label} onClick={stop}>Остановить команду</Button>
}
