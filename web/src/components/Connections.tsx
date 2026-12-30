import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Plus, GitPullRequest, ListChecks, RefreshCw } from 'lucide-react'
import { SettingHelp } from './settings/Row'
import { McpAccessTable, type McpEntry } from './settings/McpAccessTable'
import { api, ApiError, errorText } from '../api'
import { loadSettings } from '../lib/agents'
import { settingsTimeoutMs } from '../lib/settingsAutosave'
import { mcpAccessDisplay } from '../lib/mcpPresentation'
import { toast, useFeature } from '../store'
import { Modal } from './ui/Dialog'
import { Button, Disclosure, Input, Segmented, Switch, Textarea } from './ui'
import { IntegrationSource, useIntegrationsCheck } from './IntegrationStatus'

type Transport = 'http' | 'stdio'
type Source = 'none' | 'value' | 'env'
interface Credential { key: string; variable?: string; bearer?: boolean }
interface Connection {
  name: string
  enabled: boolean
  transport: Transport
  editable: boolean
  backendEditable?: boolean
  agentName?: string
  agentEditable?: boolean
  agentEnabled?: boolean
  roleExclusions?: string[]
  credentials?: Credential[]
  storedCredentialKeys?: string[]
  hasArgs?: boolean
  health?: { checkedAt: number | null }
  origin?: 'user' | 'local'
  conflict?: boolean
  roles?: Array<'tasks' | 'pr'>
}
/** Where the servers come from: the agent's own settings file is re-read at every start of the harness. */
interface ServersFrom { path: string | null; error: string | null }
type Editor = { kind: 'add' } | { kind: 'address' | 'auth'; server: Connection }

type Exclusions = { off: string[]; set: (list: string[]) => void }
type Role = 'tasks' | 'pr'
const ROLE_LABEL = { tasks: 'Трекер задач', pr: 'Репозиторий и пулл-реквесты' }
const ROLE_TITLE: Record<string, string> = {
  reviewer: 'ревьюер', analyst: 'аналитик', researcher: 'исследователь', worker: 'исполнитель', coordinator: 'координатор',
}

export function McpServers({ scope, agentLabel, agents, subagents, searching, tasks, pr, tasksEnabled, prEnabled, entries, refreshCatalog, refreshing, onOpenGlobalMcp }: {
  scope: 'all' | 'services' | 'agents'
  agentLabel: string
  agents?: Exclusions
  subagents?: Exclusions
  searching: boolean
  tasks: ReactNode
  pr: ReactNode
  tasksEnabled: boolean
  prEnabled: boolean
  entries?: McpEntry[]
  refreshCatalog?: () => void
  refreshing?: boolean
  onOpenGlobalMcp?: () => void
}) {
  const supported = useFeature('mcp-connections')
  const { r: integration, recheck, pending: checking, refresh: refreshIntegration } = useIntegrationsCheck()
  const [servers, setServers] = useState<Connection[] | null>(null)
  const [from, setFrom] = useState<ServersFrom | null>(null)
  const [credentialsWritable, setCredentialsWritable] = useState(true)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [pending, setPending] = useState<Set<string>>(new Set())
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const request = useRef<AbortController | null>(null)
  const actions = useRef(new Set<string>())
  const reload = async () => {
    request.current?.abort()
    request.current = new AbortController()
    const { signal } = request.current
    try {
      const cfg = await api<{ servers: Connection[]; serversFrom?: ServersFrom; secrets?: { writable: boolean } }>(
        'GET', '/mcp/config', undefined, { signal, timeoutMs: settingsTimeoutMs })
      if (signal.aborted) return
      setServers(cfg.servers)
      setFrom(cfg.serversFrom ?? null)
      setCredentialsWritable(cfg.secrets?.writable !== false)
      setErrors(previous => ({ ...previous, list: '' }))
    } catch (e) {
      if (signal.aborted) return
      setServers(null)
      setErrors(previous => ({ ...previous, list: 'Не удалось обновить подключения. ' + errorText(e) }))
    }
  }
  useEffect(() => {
    if (!supported) return
    const refreshConnections = () => { void reload() }
    refreshConnections()
    window.addEventListener('mcp-status-changed', refreshConnections)
    return () => { request.current?.abort(); window.removeEventListener('mcp-status-changed', refreshConnections) }
  }, [supported])

  const refresh = async () => {
    window.dispatchEvent(new Event('mcp-changed'))
    void refreshIntegration()
    await Promise.all([reload(), loadSettings(true)])
  }
  const run = async (key: string, fn: () => Promise<unknown>) => {
    if (actions.current.has(key)) return
    actions.current.add(key)
    setPending(new Set(actions.current))
    setErrors((previous) => ({ ...previous, [key]: '' }))
    try { await fn() }
    catch (e) { setErrors((previous) => ({ ...previous, [key]: errorText(e) })) }
    finally { actions.current.delete(key); setPending(new Set(actions.current)) }
  }
  const save = (key: string, path: string, patch: object) => void run(key, async () => {
    try {
      await api('PUT', path, patch, { timeoutMs: settingsTimeoutMs })
    } catch (e) {
      if (!(e instanceof ApiError && e.responseLost)) throw e
      // Не даём повторно переключить сервер, пока не знаем фактическое состояние.
      setServers(null)
      toast('Ответ о сохранении не получен. Проверьте обновлённые настройки подключения.')
    }
    await refresh()
  })
  const write = (key: string, server: Connection, patch: object) =>
    save(key, '/mcp/servers/' + encodeURIComponent(server.name), patch)
  const flip = (list: string[], name: string, on: boolean) => on ? list.filter((x) => x !== name) : [...new Set([...list, name])]
  const byName = new Map((servers ?? []).map((s) => [s.name, s]))
  const reveal = (id: string, value: boolean) => setOpen((old) => ({ ...old, [id]: value }))
  const changeServer = (role: Role, name: string) => save(role, '/settings', { integrations: { [role]: { server: name } } })

  const appAccess = (server: Connection, key: string) => <div className="connection-scope">
    <span>{pending.has(key) ? 'Сохраняется…' : 'Сервер'}</span>
    <Switch label={'Сервер ' + server.name + ' для приложения'} checked={server.enabled} disabled={pending.has(key) || server.backendEditable === false}
      onChange={(v) => write(key, server, { backendEnabled: v })} />
  </div>

  const access = (entry: McpEntry, team: boolean) => {
    const policy = team ? subagents : agents
    const display = mcpAccessDisplay(entry, team, !!agents?.off.includes(entry.name), !!subagents?.off.includes(entry.name),
      !onOpenGlobalMcp, !!policy)
    return { ...display,
      change: (on: boolean) => { if (policy && !display.disabled) policy.set(flip(policy.off, entry.name, on)) } }
  }
  const options = (server: Connection | undefined) => <div className="connection-access">
    {!!server?.roleExclusions?.length && <p className="set-note">Роли без доступа: {server.roleExclusions.map((role) => ROLE_TITLE[role] ?? role).join(', ')}.</p>}
    <p className="set-note">{server?.origin === 'local' ? 'Источник: локальная конфигурация Harness.' : 'Источник: настройки GigaCode.'}
      {server?.conflict && ' С сервером CLI совпадает имя. Здесь редактируется локальное подключение Harness.'}</p>
    {server && <div className="connection-buttons">
      {server.editable && <Button size="sm" onClick={() => setEditor({ kind: 'address', server })}>{server.transport === 'stdio' ? 'Изменить команду' : 'Изменить адрес'}</Button>}
      <Button size="sm" onClick={() => setEditor({ kind: 'auth', server })}>Ключи доступа{server.credentials?.length ? ' (' + server.credentials.length + ')' : ''}</Button>
    </div>}
  </div>

  const service = (role: Role, desc: string, enabled: boolean, settings: ReactNode) => {
    const check = integration?.[role]
    const server = servers?.find(entry => entry.roles?.includes(role)) ?? (check?.server ? byName.get(check.server) : undefined)
    const result = server && server.name !== check?.server ? undefined : check
    const id = role === 'tasks' ? 'set-tracker' : 'set-pr'
    const source = result?.server || server?.name
    const absent = !!servers && !server && !!source
    const state = checking === role ? 'Проверяем…'
      : server?.enabled === false ? 'Сервер выключен'
      : absent ? 'Сервер не найден'
      : !server ? servers ? 'Не выбрано' : errors.list ? 'Нет данных' : 'Загружаем…'
      : result?.error && !result.checked ? 'Проверка не удалась'
      : !result?.checked ? 'Не проверено'
      : result.ok ? 'Доступен' : result.error ? 'Не отвечает' : 'Нет нужных инструментов'
    const verify = !!server && server.enabled
    const Icon = role === 'tasks' ? ListChecks : GitPullRequest
    return <article className="connection-integration" id={id}>
      <Disclosure className="connection-details" open={searching || !!open[role]} onToggle={(value) => reveal(role, value)}
        summary={<span className="connection-copy">
          <span className="integration-title"><Icon aria-hidden />{ROLE_LABEL[role]}</span>
          <span className="connection-state" role="status"
            data-ready={checking !== role && verify && result?.checked && result.ok || undefined}
            data-issue={checking !== role && (absent || (verify && (result?.checked || !!result?.error) && !result.ok)) || undefined}
            data-tip={result?.checkedAt ? 'Проверено ' + new Date(result.checkedAt).toLocaleString() : undefined}>{state}</span>
          <span className="integration-source">
            {source ? <code>{source}</code> : 'Выберите источник'}
            {!enabled && (role === 'tasks' ? ' · Импорт выключен' : ' · Пулл-реквесты выключены')}
          </span>
        </span>}
        actions={<div className="connection-scopes">
          {verify && <Button size="sm" icon={<RefreshCw />} busy={checking === role} disabled={checking !== null} aria-label={'Проверить ' + ROLE_LABEL[role]} onClick={() => void recheck(role)}>Проверить</Button>}
          {server && appAccess(server, role)}
        </div>}>
        <div className="connection-options">
          {server?.health?.checkedAt && !result?.checked && <p className="set-note">Последняя проверка транспорта: {new Date(server.health.checkedAt).toLocaleString()}.</p>}
          {verify && (result?.error || !!result?.missing.length) && <p className="field-error">{result.error || 'Сервер не предоставляет: ' + result.missing.join(', ')}</p>}
          {servers && <div className="connection-setting set-row">
            <span>
              <span>Источник для всех проектов <SettingHelp label={ROLE_LABEL[role]}>
                <p>{desc}</p><p>Выберите сервер MCP. Harness проверит его до смены подключения.</p>
              </SettingHelp></span>
              {!servers.some(entry => entry.name !== 'harness') && onOpenGlobalMcp &&
                <Button size="sm" variant="ghost" onClick={onOpenGlobalMcp}>Перейти к серверам MCP</Button>}
            </span>
            <IntegrationSource key={result?.server || server?.name} kind={role} current={result?.server ?? server?.name ?? ''}
              disabled={pending.has(role)} onApply={(name) => changeServer(role, name)}
              options={servers.filter(entry => entry.name !== 'harness').map((entry) => ({ value: entry.name, disabled: !entry.enabled, label: (entry.agentName ?? entry.name) +
                (entry.name.startsWith('user:') ? ' · GigaCode' : entry.conflict ? ' · Harness' : '') + (entry.enabled ? '' : ' · выключен') }))} />
          </div>}
          {settings}
        </div>
      </Disclosure>
      {errors[role] && <p className="field-error" role="alert">{errors[role]}</p>}
    </article>
  }

  const listError = errors.list && <div className="connection-error"><span role="alert">{errors.list}</span>
    <Button size="sm" onClick={() => void run('list', reload)}>Повторить</Button></div>
  return <>
    {scope !== 'agents' && <section className="settings-section connection-service" id="set-connections-services" data-search="OneWork SourceControl трекер задачи пулл-реквесты">
      <h2>Подключения приложения</h2>
      {listError}
      <div className="settings-service-list">
        {service('tasks', 'Загружает задачи на доску и обновляет их статусы.', tasksEnabled, tasks)}
        {service('pr', 'Показывает изменения и комментарии. Позволяет создавать и вливать пулл-реквесты.', prEnabled, pr)}
      </div>
    </section>}
    {scope !== 'services' && <section className="settings-section connection-service" data-search="инструменты разработчика GigaCode подключения" id="set-mcp">
      <h2 className="sr-only">MCP агента {agentLabel}</h2>
      {onOpenGlobalMcp ? <div className="mcp-scope-note">
        <p>Здесь доступ можно только просмотреть. Настройки проекта читаются из <code>.gigacode/settings.json</code>.</p>
        <Button size="sm" variant="ghost" onClick={onOpenGlobalMcp}>К глобальным настройкам MCP</Button>
      </div> : null}
      {scope === 'agents' && listError}
      <McpAccessTable help={<SettingHelp label="Доступ к MCP">
        <p>«Чаты» разрешает подключение профилю. «Исполнители» управляет доступом его команды.</p>
        <p data-testid="mcp-servers-from">{from?.path ? <>Файл GigaCode <code>{from.path}</code>. Перезапустите Harness после изменения файла.</>
          : 'Список собран из настроек Harness и GigaCode.'}</p>
      </SettingHelp>} entries={entries ?? []} access={access} refreshing={!!refreshing || pending.has('list')}
        refresh={() => { refreshCatalog?.(); void run('list', reload) }}
        add={supported && servers && !onOpenGlobalMcp ? () => setEditor({ kind: 'add' }) : undefined}
        details={entry => {
          const ref = entry.connectionRef
          const server = ref ? byName.get(ref) : undefined
          return <div className="mcp-table-detail-content">
            {entry.transport && <span>Транспорт · {entry.transport.toUpperCase()}</span>}
            {!!entry.roles?.length && <span>В приложении · {entry.roles.map(r => ROLE_LABEL[r]).join(', ')}</span>}
            {entry.scope && <span>Область · {entry.scope}</span>}
            <span>Чаты · {access(entry, false).state.toLowerCase()}</span>
            <span>Исполнители · {access(entry, true).state.toLowerCase()}</span>
            {!onOpenGlobalMcp && server?.agentEditable && server.agentEnabled === false && <Button size="sm" busy={pending.has(server.name)}
              onClick={() => write(server.name, server, { agentEnabled: true })}>Разрешить подключение в профилях</Button>}
            {ref && errors[ref] && <span className="field-error" role="alert">{errors[ref]}</span>}
            {server && !onOpenGlobalMcp && options(server)}
          </div>
        }} />
      {from?.error && <span className="field-error" role="alert">Файл не читается. {from.error}</span>}
    </section>}
    {editor && createPortal(<ConnectionEditor editor={editor} credentialsWritable={credentialsWritable} onClose={() => setEditor(null)}
      onSaved={async () => {
        try { await refresh() }
        catch { toast('Изменения сохранены. Не удалось обновить список подключений. Нажмите «Обновить».', 'error') }
      }} />, document.body)}
  </>
}

function ConnectionEditor({ editor, credentialsWritable, onClose, onSaved }: { editor: Editor; credentialsWritable: boolean; onClose: () => void; onSaved: () => Promise<void> }) {
  const server = editor.kind === 'add' ? null : editor.server
  const [name, setName] = useState(server?.name ?? '')
  const [transport, setTransport] = useState<Transport>(server?.transport ?? 'http')
  const [address, setAddress] = useState('')
  const [args, setArgs] = useState<string | null>(null)
  const [created, setCreated] = useState(false)
  const [unconfirmed, setUnconfirmed] = useState(false)
  const submitting = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const credentials = server?.credentials ?? []
  const first = credentials[0]
  const [key, setKey] = useState(first?.key ?? (transport === 'http' ? 'Authorization' : 'API_KEY'))
  const [variable, setVariable] = useState(first?.variable ?? '')
  const password = useRef<HTMLInputElement>(null)
  const [entered, setEntered] = useState(false)
  const [confirmRemoval, setConfirmRemoval] = useState(false)
  const resetPassword = () => { if (password.current) password.current.value = ''; setEntered(false) }
  const [bearer, setBearer] = useState(first?.bearer ?? false)
  const [source, setSource] = useState<Source>(first ? (first.variable ? 'env' : 'value') : 'none')
  const authOnly = editor.kind === 'auth' || created
  const auth = editor.kind !== 'address'
  const existing = credentials.some((entry) => entry.key === key)
  const stored = server?.storedCredentialKeys ?? []
  const hasSaved = stored.some((entry) => transport === 'http' ? entry.toLowerCase() === key.toLowerCase() : entry === key)
  const selectKey = (entry: Credential) => {
    setKey(entry.key); setVariable(entry.variable ?? ''); setBearer(!!entry.bearer); resetPassword(); setConfirmRemoval(false)
    setSource(entry.variable ? 'env' : 'value')
  }
  const invalid = (!authOnly && (!name.trim() || !address.trim())) ||
    (auth && source === 'value' && !credentialsWritable) ||
    (auth && source !== 'none' && (!key.trim() || (source === 'env' ? !variable.trim() : !entered)))
  const lostResponse = () => {
    resetPassword()
    setUnconfirmed(true)
  }
  const save = async () => {
    if (submitting.current) return
    submitting.current = true
    setBusy(true); setError('')
    try {
      if (!authOnly) {
        const def = transport === 'http' ? { url: address.trim() } : { command: address.trim(),
          ...(args !== null || !server ? { args: (args ?? '').split('\n').filter(Boolean) } : {}) }
        await api(server ? 'PUT' : 'POST', '/mcp/servers' + (server ? '/' + encodeURIComponent(name) : ''),
          { name: name.trim(), transport, ...def }, { timeoutMs: settingsTimeoutMs })
        if (!server) setCreated(true)
      }
      if (auth && (source !== 'none' || existing)) {
        const value = source === 'value' ? password.current?.value : undefined;
        resetPassword();
        await api('PUT', '/mcp/secrets/' + encodeURIComponent(name.trim()), { key: key.trim(), source,
          ...(source === 'env' ? { variable: variable.trim(), bearer } : source === 'value' ? { value, bearer } : {}) }, { timeoutMs: settingsTimeoutMs })
      }
      await onSaved()
      onClose()
    } catch (e) {
      if (e instanceof ApiError && e.responseLost) lostResponse()
      else setError(auth && source === 'value' ? 'Не удалось сохранить подключение или ключ доступа.' : errorText(e))
    } finally { submitting.current = false; setBusy(false) }
  }
  const remove = async () => {
    if (submitting.current || !hasSaved) return
    submitting.current = true
    setBusy(true); setError('')
    try {
      await api('DELETE', '/mcp/secrets/' + encodeURIComponent(name) + '?' + new URLSearchParams({ key }), undefined, { timeoutMs: settingsTimeoutMs })
      await onSaved()
      onClose()
    } catch (e) {
      if (e instanceof ApiError && e.responseLost) lostResponse()
      else setError('Не удалось удалить сохранённый ключ. Обновите список и проверьте состояние подключения.')
    }
    finally { submitting.current = false; setBusy(false) }
  }
  if (unconfirmed) {
    const closeAndRefresh = () => { void onSaved(); onClose() }
    return <Modal key="unconfirmed" title="Проверьте подключение" cancelLabel={null} submitLabel="Закрыть и обновить список"
      focusSubmit onClose={closeAndRefresh} onSubmit={closeAndRefresh}>
      <p role="alert" className="field-error">{created
        ? <>Сервер «<bdi>{name}</bdi>» добавлен. Сохранение параметров доступа не подтверждено.</>
        : <>Сервер не подтвердил изменение подключения «<bdi>{name}</bdi>».</>}</p>
      <p className="muted">Проверьте параметры в списке перед повторной записью.</p>
    </Modal>
  }
  return <Modal title={authOnly ? 'Ключи доступа' : server ? 'Изменить подключение' : 'Новый MCP-сервер'}
    cancelLabel={created ? 'Закрыть' : 'Отмена'}
    submitLabel={authOnly ? (source === 'none' ? 'Сохранить без авторизации' : hasSaved && source === 'value' ? 'Заменить ключ' : 'Сохранить авторизацию') : server ? 'Сохранить подключение' : 'Добавить сервер'} disabled={invalid || (authOnly && source === 'none' && !existing && !created)} busy={busy} lockWhileBusy
    onClose={() => { if (created) void onSaved(); onClose() }} onSubmit={() => void save()}>
    {(server || created) && <div className="connection-target"><span>{transport === 'http' ? 'HTTP' : 'stdio'}</span><bdi>{name}</bdi></div>}
    {!authOnly && <>
      {!server && <label className="field">Название<Input data-initial-focus value={name} placeholder="my-server" onChange={(e) => setName(e.target.value)} />
        <small className="muted">До 64 символов. Начните с латинской буквы или цифры. Допустимы точка и дефис.</small></label>}
      {!server && <Segmented label="Транспорт" value={transport} onChange={(v) => {
        setTransport(v); setAddress(''); setKey(v === 'http' ? 'Authorization' : 'API_KEY'); setBearer(false)
      }} options={[{ value: 'http', label: 'HTTP' }, { value: 'stdio', label: 'Процесс (stdio)' }]} />}
      <label className="field">{transport === 'http' ? 'Адрес сервера' : 'Команда запуска'}
        <Input data-initial-focus={server ? true : undefined} mono value={address} placeholder={transport === 'http' ? 'http://localhost:8080/mcp' : 'node'} onChange={(e) => setAddress(e.target.value)} />
        {transport === 'http' && <small className="muted">HTTP или HTTPS без логина, пароля, параметров и фрагмента.</small>}
      </label>
      {transport === 'stdio' && <>
        <label className="field">Аргументы, по одному в строке<Textarea mono rows={2} value={args ?? ''}
          placeholder={args === null && server?.hasArgs ? 'Заданные аргументы сохранены' : undefined} onChange={(e) => setArgs(e.target.value)} /></label>
        {server?.hasArgs && args === null && <Button size="sm" variant="ghost" onClick={() => setArgs('')}>Очистить аргументы</Button>}
      </>}
      {editor.kind === 'address' && credentials.length > 0 && <p className="muted">Сначала отключите авторизацию в разделе «Ключи доступа» этого сервера.</p>}
    </>}
    {auth && <div className="connection-auth">
      <strong>Авторизация</strong>
      {(credentials.length > 0 || stored.length > 0) && <div className="credential-keys">{[...credentials,
        ...stored.filter((entry) => !credentials.some((c) => c.key === entry)).map((entry) => ({ key: entry }))].map((c) =>
          <Button size="sm" key={c.key} aria-pressed={c.key === key} onClick={() => selectKey(c)}>{c.key}</Button>)}
        <Button size="sm" variant="ghost" icon={<Plus />} onClick={() => { setKey(''); resetPassword(); setVariable(''); setSource('value'); setBearer(false); setConfirmRemoval(false) }}>Ещё ключ</Button></div>}
      <Segmented initialFocus={authOnly} label="Способ авторизации" value={source} onChange={(next) => {
        resetPassword(); setConfirmRemoval(false); setSource(next)
      }} options={[{ value: 'none', label: 'Без авторизации' }, { value: 'value', label: 'Сохранённый ключ' }, { value: 'env', label: 'Переменная окружения' }]} />
      {authOnly && source === 'none' && <p className="muted">{existing ? 'После сохранения этот ключ перестанет передаваться серверу.' : 'Чтобы передать ключ, выберите способ авторизации.'}</p>}
      {source === 'value' && !credentialsWritable && <p className="muted">Файл ключей меняет оператор. Выберите переменную окружения или отключите передачу ключа.</p>}
      {source !== 'none' && <>
        <label className="field">{transport === 'http' ? 'Имя HTTP-заголовка' : 'Переменная процесса'}<Input mono value={key} onChange={(e) => { setKey(e.target.value); setConfirmRemoval(false) }} /></label>
        {source === 'value'
          ? <label className="field">{hasSaved ? 'Новый ключ' : 'Ключ доступа'}<Input ref={password} type="password" disabled={!credentialsWritable}
            autoComplete="new-password" onChange={(e) => setEntered(!!e.currentTarget.value.trim())} /></label>
          : <label className="field">Переменная окружения Harness<Input mono placeholder="MY_API_KEY" value={variable} onChange={(e) => setVariable(e.target.value)} /></label>}
        {transport === 'http' && <label><input type="checkbox" checked={bearer} onChange={(e) => setBearer(e.target.checked)} /> Добавлять Bearer перед значением</label>}
      </>}
      {hasSaved && credentialsWritable && (confirmRemoval
        ? <div className="connection-buttons">
            <Button size="sm" variant="danger" disabled={busy} onClick={() => void remove()}>Удалить ключ из файла</Button>
            <Button size="sm" disabled={busy} onClick={() => setConfirmRemoval(false)}>Отмена</Button>
          </div>
        : <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmRemoval(true)}>Удалить сохранённый ключ</Button>)}
    </div>}
    {error && <p role="alert" className="field-error">{created ? 'Сервер добавлен. Проверьте параметры доступа. ' : ''}{error}</p>}
  </Modal>
}
