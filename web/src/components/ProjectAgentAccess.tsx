import { useEffect, useState } from 'react'
import { api, ApiError, errorText } from '../api'
import { settingsTimeoutMs } from '../lib/settingsAutosave'
import type { Settings } from '../types'
import { ChipsInput } from './ChipsInput'
import { Row } from './settings/Row'
import { Button, Select, Switch } from './ui'

type Props = { workspaceId: string; form: Settings; update: (next: Settings) => void }
type Access = { trusted: boolean; hooks: 'inherit' | 'off' }

export function ProjectAgentAccess(props: Props) {
  return <AccessSection key={props.workspaceId} {...props} />
}

function AccessSection({ workspaceId, form, update }: Props) {
  const path = '/projects/' + encodeURIComponent(workspaceId) + '/hooks'
  const [access, setAccess] = useState<Access>()
  const [saving, setSaving] = useState(false)
  const [unconfirmed, setUnconfirmed] = useState<Partial<Access>>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const byId = form.permissions?.allowedToolsByWorkspace ?? {}
  const commands = byId[workspaceId] ?? []

  useEffect(() => {
    const controller = new AbortController()
    setError('')
    api<Access>('GET', path, undefined, { signal: controller.signal, timeoutMs: settingsTimeoutMs }).then(value => {
      if (!controller.signal.aborted) setAccess(value)
    }, e => {
      if (!controller.signal.aborted) setError(errorText(e))
    })
    return () => controller.abort()
  }, [path, attempt])

  async function save(change: Partial<Access>) {
    setSaving(true)
    setUnconfirmed(undefined)
    try { setAccess(await api<Access>('PUT', path, change, { timeoutMs: settingsTimeoutMs })) }
    catch (e) {
      setAccess(undefined)
      // Сервер мог уже принять изменение. Сверяем состояние без повторного PUT.
      if (e instanceof ApiError && e.responseLost) {
        setUnconfirmed(change)
        setAttempt(n => n + 1)
      } else setError(errorText(e))
    } finally { setSaving(false) }
  }

  return <section className="settings-section" data-search="доверие папке хуки GigaCode разрешения команды подтверждения">
    <h2>Доступ агента</h2>
    {saving && <p className="set-note" role="status">Сохраняем настройки доступа…</p>}
    {unconfirmed && access && <p className="set-note" role="status">
      {Object.entries(unconfirmed).every(([key, value]) => access[key as keyof Access] === value)
        ? 'Настройки доступа проверены на сервере. Изменение сохранено.'
        : 'Изменение не подтверждено. Показаны текущие настройки сервера.'}
    </p>}
    <div className="set-rows">
      {error ? <div className="settings-save-error">
        <span role="alert">{unconfirmed && 'Не удалось проверить сохранение. '}{error}</span>
        <Button size="sm" onClick={() => setAttempt(n => n + 1)}>Обновить</Button>
      </div> : !access ? <p className="set-note" role="status">{unconfirmed ? 'Проверяем настройки на сервере…' : 'Загрузка настроек доступа…'}</p> : <>
        <Row label="Доверять папке в Harness" hint={<>{access.trusted
          ? 'С нового хода действуют настройки проекта и профиля.'
          : 'С нового хода хуки GigaCode отключены, исключения проекта приостановлены. Список сохранён.'}</>}>
          <Switch label="Доверять папке в Harness" checked={access.trusted} disabled={saving}
            onChange={trusted => void save({ trusted })} />
        </Row>
        <Row label="Хуки GigaCode" hint={<>{form.agents.gigacode?.userHooks === false
          ? 'В профиле GigaCode хуки отключены.'
          : 'Отключение охватывает все хуки GigaCode в чатах проекта и его рабочих деревьях.'}</>}>
          <Select label="Хуки GigaCode" value={access.hooks} disabled={saving || !access.trusted}
            options={[{ value: 'inherit', label: 'Как в профиле' }, { value: 'off', label: 'Отключить для проекта' }]}
            onChange={hooks => void save({ hooks })} />
        </Row>
        {form.permissions?.allowedToolsByWorkspace && <Row label="Команды без подтверждения" wide field={['permissions', 'allowedToolsByWorkspace', workspaceId]}
          hint={access.trusted ? 'Исключения проекта для поддерживаемых режимов CLI.' : 'Список не действует, пока доверие выключено.'}>
          <div inert={saving}>
            <ChipsInput label="шаблон команды" values={commands} example="run_shell_command(npm test)"
              onChange={list => update({ ...form, permissions: { ...form.permissions, allowedToolsByWorkspace: { ...byId, [workspaceId]: list } } })} />
          </div>
        </Row>}
      </>}
    </div>
    <p className="set-note">CLI отдельно проверяет доверие к папке и может запросить подтверждение. Ссылки открываются в системном браузере.</p>
  </section>
}
