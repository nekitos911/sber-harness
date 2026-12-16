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
  const [backup, setBackup] = useState('')
  const [error, setError] = useState('')
  const install = (replace = false) => runAction(key, 'Устанавливаем навык Harness', async () => {
    setError('')
    const saved = await api<{ backupPath?: string }>('POST', '/agents/' + encodeURIComponent(id) + '/skills/install', {
      name: 'harness-orchestration', force: replace || undefined,
    })
    setBackup(saved.backupPath ?? '')
    setConfirm(false)
    loadAgentMeta(id, true)
  }, { inline: true, onError: message => { setError(message); loadAgentMeta(id, true) } })
  return <section className="install-cmd" aria-label="Навык Harness">
    <div className="skill-heading">
      <strong data-tip="harness-orchestration">Оркестрация Harness</strong>
      <span className="skill-state" role="status" data-state={state}>
        {state === 'installed' ? <><CircleCheck aria-hidden />Установлен</>
          : state === 'different' ? <><TriangleAlert aria-hidden />Другая версия</>
          : state === 'missing' ? 'Не установлен' : meta === undefined ? 'Проверяем…' : 'Нет данных'}
      </span>
    </div>
    {state === 'different'
      ? <p className="skill-explanation">Локальная копия отличается. Перед обновлением Harness сохранит исходный файл рядом с навыком.</p>
      : state === 'missing' || state === 'installed'
        ? <p className="skill-explanation">Навык объясняет агенту, как распределять задачи между исполнителями и собирать результаты.</p>
        : meta !== undefined && <p className="skill-explanation">Не удалось проверить навык в профиле агента.</p>}
    {backup && state === 'installed' && <p className="skill-explanation">Резервная копия сохранена в <code>{backup}</code></p>}
    {supported && state === 'missing' && <Button size="sm" busy={busy} onClick={() => void install()}>Установить навык</Button>}
    {supported && state === 'different' && (!confirm
      ? <Button size="sm" onClick={() => setConfirm(true)}>Обновить навык</Button>
      : <div className="install-confirm" role="alertdialog" aria-label="Замена навыка Harness">
        <span>Заменить файл версией Harness?{meta?.orchestrationSkillPath && <code>{meta.orchestrationSkillPath}</code>}</span>
        <Button size="sm" busy={busy} onClick={() => void install(true)}>Обновить с резервной копией</Button>
        <Button size="sm" disabled={busy} onClick={() => setConfirm(false)}>Отмена</Button>
      </div>)}
    {!supported && state !== 'installed' && <small>Эта версия сервера не поддерживает установку из интерфейса.</small>}
    {error && <span className="field-error" role="alert">{error}</span>}
  </section>
}
