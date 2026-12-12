import { useState } from 'react'
import { CircleAlert, RefreshCw, X } from 'lucide-react'
import { openScreen, setState, useFeature } from '../../store'
import { loadDraft, saveDraft } from '../../lib/draft'
import { useIntegrationsCheck } from '../IntegrationStatus'
import { Button, IconButton } from '../ui'

export function TrackerNotice({ problem, syncing, retry, checked }: {
  problem?: string | null; syncing: boolean; retry: () => void; checked?: string
}) {
  const { r, pending, recheck } = useIntegrationsCheck()
  const supported = useFeature('integrations-check')
  const [hidden, setHidden] = useState(() => !!loadDraft<boolean>('hint:integ-tasks'))
  const info = r?.tasks
  const failed = supported && (r === null || !!info && !info.ok && (!info.found || info.checked || info.error))
  if ((!failed || hidden) && !problem) return null
  const server = info?.server
  const reason = !failed ? 'Не удалось обновить список задач.' : !info ? 'Проверка подключения не удалась.'
    : !info.found ? server ? `Сервер «${server}» не найден.` : 'Сервер трекера не выбран.'
    : info.error === 'сервер выключен в настройках' ? `Сервер «${server}» выключен.`
    : info.missing?.length ? 'На сервере нет нужных инструментов трекера.' : 'Сервер трекера не отвечает.'
  return <section className="tracker-notice" aria-label="Ошибка подключения к трекеру">
    <CircleAlert aria-hidden />
    <div className="tracker-notice-text">
      <div role="status"><strong>Задачи из трекера не загружаются</strong> {reason}</div>
      <details>
        <summary>Технические подробности</summary>
        <div>{server && <p>Сервер MCP · {server}</p>}
          {info && !info.found && <p>Проверьте имя сервера трекера и его наличие в подключениях Harness.</p>}
          {info?.error && <p>{info.error}</p>}
          {!!info?.missing?.length && <p>Недоступные инструменты · {info.missing.join(', ')}</p>}
          {problem && problem !== info?.error && <p>{problem}</p>}
          {checked && <p>Последняя успешная проверка · {checked}</p>}
          {!info && !problem && <p>Не удалось получить состояние подключения от Harness.</p>}
        </div>
      </details>
    </div>
    <div className="tracker-notice-actions">
      <Button size="sm" onClick={() => { setState({ settingsCategory: 'tasks-connection' }); openScreen('settings') }}>Открыть подключения</Button>
      <Button size="sm" icon={<RefreshCw />} busy={pending === 'tasks' || syncing}
        onClick={() => failed ? void recheck('tasks') : retry()}>Проверить снова</Button>
    </div>
    {!problem && <IconButton size="sm" label="Скрыть" icon={<X />} onClick={() => { saveDraft('hint:integ-tasks', true); setHidden(true) }} />}
  </section>
}
