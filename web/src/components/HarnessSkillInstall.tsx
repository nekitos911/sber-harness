import { useState } from 'react'
import { CircleCheck, TriangleAlert } from 'lucide-react'
import { api } from '../api'
import { useFeature } from '../store'
import { loadAgentMeta, useAgentMeta } from '../lib/agents'
import { runAction, useActionJob } from '../lib/jobs'
import { Button } from './ui'

export function HarnessSkillInstall({ id }: { id: string }) {
  const meta = useAgentMeta(id)
  const state = meta?.skills?.['harness-orchestration']
  const supported = useFeature('skills-install')
  const key = 'install:' + id + ':skills:harness-orchestration'
  const busy = !!useActionJob(key)
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState('')
  const install = (replace = false) => runAction(key, 'Устанавливаем навык Harness', async () => {
    setError('')
    await api('POST', '/agents/' + encodeURIComponent(id) + '/skills/install', {
      name: 'harness-orchestration', force: replace || undefined,
    })
    setConfirm(false)
    loadAgentMeta(id, true)
  }, { inline: true, onError: message => { setError(message); loadAgentMeta(id, true) } })
  return <section className="install-cmd" aria-label="Навык Harness">
    <strong data-tip="harness-orchestration">Оркестрация Harness</strong>
    <span role="status">{state === 'installed' ? <><CircleCheck className="ok" aria-hidden /> Установлен</>
      : state === 'different' ? <><TriangleAlert aria-hidden /> Установлена другая версия</>
      : state === 'missing' ? 'Не установлен. Агенту недоступна инструкция по координации исполнителей.' : meta === undefined ? 'Проверяем…' : 'Статус недоступен'}</span>
    {supported && state === 'missing' && <Button size="sm" busy={busy} onClick={() => void install()}>Установить harness-orchestration</Button>}
    {supported && state === 'different' && (!confirm
      ? <Button size="sm" onClick={() => setConfirm(true)}>Обновить навык</Button>
      : <div className="install-confirm" role="alertdialog" aria-label="Замена навыка Harness">
        <span>Заменить существующий файл <code>{meta?.orchestrationSkillPath}</code> версией Harness?</span>
        <Button size="sm" variant="danger" busy={busy} onClick={() => void install(true)}>Заменить файл</Button>
        <Button size="sm" disabled={busy} onClick={() => setConfirm(false)}>Отмена</Button>
      </div>)}
    {!supported && state !== 'installed' && <small>Эта версия сервера не поддерживает установку из интерфейса.</small>}
    {error && <span className="field-error" role="alert">{error}</span>}
  </section>
}
