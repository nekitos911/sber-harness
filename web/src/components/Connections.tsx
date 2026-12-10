import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Plus } from 'lucide-react'
import { McpAccessTable, type McpEntry } from './settings/McpAccessTable'
import { api, errorText } from '../api'
import { loadSettings, useAgentMeta } from '../lib/agents'
import { mcpAccessDisplay } from '../lib/mcpPresentation'
import { useFeature } from '../store'
import { Modal } from './ui/Dialog'
import { Button, Disclosure, Input, Segmented, Select, Switch, Textarea } from './ui'
import { useIntegrationsCheck } from './IntegrationStatus'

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
  agentAvailable?: boolean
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
  managed?: { allowed: boolean; reason: 'host-only' | 'disabled' | null }
}
/** Where the servers come from: the agent's own settings file is re-read at every start of the harness. */
interface ServersFrom { path: string | null; error: string | null }
type Editor = { kind: 'add' } | { kind: 'address' | 'auth'; server: Connection }

type Exclusions = { off: string[]; set: (list: string[]) => void }
type Role = 'tasks' | 'pr'
const ROLE_LABEL = { tasks: 'OneWork', pr: 'SourceControl' }
const ROLE_TITLE: Record<string, string> = { reviewer: 'ревьюер', worker: 'исполнитель', coordinator: 'координатор' }

export function McpServers({ scope, agentId, agentLabel, agents, subagents, searching, tasks, pr, tasksEnabled, prEnabled, entries, refreshCatalog, refreshing, onOpenGlobalMcp }: {
  scope: 'all' | 'services' | 'agents'
  agentId: string | null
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
  const meta = useAgentMeta(agentId)
  const { r: integration, recheck, pending: checking, refresh: refreshIntegration } = useIntegrationsCheck()
  const [servers, setServers] = useState<Connection[] | null>(null)
  const [from, setFrom] = useState<ServersFrom | null>(null)
  const [credentialsWritable, setCredentialsWritable] = useState(true)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [pending, setPending] = useState<Set<string>>(new Set())
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const request = useRef(0)
  const actions = useRef(new Set<string>())
  const reload = async () => {
    const id = ++request.current
    const cfg = await api<{ servers: Connection[]; serversFrom?: ServersFrom; secrets?: { writable: boolean } }>('GET', '/mcp/config')
    if (id !== request.current) return
    setServers(cfg.servers)
    setFrom(cfg.serversFrom ?? null)
    setCredentialsWritable(cfg.secrets?.writable !== false)
    setErrors((previous) => ({ ...previous, list: '' }))
  }
  useEffect(() => {
    if (!supported) return
    const refreshConnections = () => { void reload().catch((e) => setErrors((previous) => ({ ...previous, list: errorText(e) }))) }
    refreshConnections()
    window.addEventListener('mcp-status-changed', refreshConnections)
    return () => { request.current++; window.removeEventListener('mcp-status-changed', refreshConnections) }
  }, [supported])

  const refresh = async () => {
    window.dispatchEvent(new Event('mcp-changed'))
    await Promise.all([reload(), loadSettings(true), refreshIntegration()])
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
  const write = (key: string, server: Connection, patch: object) => void run(key, async () => {
    await api('PUT', '/mcp/servers/' + encodeURIComponent(server.name), patch)
    await refresh()
  })
  const flip = (list: string[], name: string, on: boolean) => on ? list.filter((x) => x !== name) : [...new Set([...list, name])]
  const seen = meta?.mcpServers ?? meta?.seen?.mcpServers ?? []
  const status = new Map(seen.map((m) => [m.name, m.status]))
  const disabled = new Set(meta?.mcpDisabled ?? [])
  const byName = new Map((servers ?? []).map((s) => [s.name, s]))
  const names = [...new Set([...byName.keys(), ...status.keys(), ...(agents?.off ?? []), ...(subagents?.off ?? [])])]
    .filter((name) => name && name !== 'harness').sort((a, b) => a.localeCompare(b))
  const reveal = (id: string, value: boolean) => setOpen((old) => ({ ...old, [id]: value }))
  const changeServer = (role: Role, name: string) => void run(role, async () => {
    await api('PUT', '/settings', { integrations: { [role]: { server: name } } })
    await refresh()
  })

  const appAccess = (server: Connection, key: string) => <div className="connection-scope">
    <span>{pending.has(key) ? 'Сохраняется…' : 'Подключение'}</span>
    <Switch label={server.name + ': подключение к приложению'} checked={server.enabled} disabled={pending.has(key) || server.backendEditable === false || disabled.has(server.name)}
      onChange={(v) => write(key, server, { backendEnabled: v })} />
  </div>

  const access = (entry: McpEntry, team: boolean) => {
    const policy = team ? subagents : agents
    const display = mcpAccessDisplay(entry, team, !!agents?.off.includes(entry.name), !!subagents?.off.includes(entry.name),
      !onOpenGlobalMcp, !!policy)
    return { ...display,
      change: (on: boolean) => { if (policy && !display.disabled) policy.set(flip(policy.off, entry.name, on)) } }
  }
  const fallback: McpEntry[] = names.map(ref => {
    const server = byName.get(ref)
    const name = server?.agentName ?? ref
    const editable = !!server && server.agentAvailable !== false && server.managed?.allowed !== false && !disabled.has(name)
    return { id: ref, name, connectionRef: server?.name, source: server?.origin === 'local' ? 'harness-config' : 'user',
      available: editable && !agents?.off.includes(name), workerAvailable: editable && !agents?.off.includes(name) && !subagents?.off.includes(name),
      chatConfigurable: editable, teamConfigurable: editable && !agents?.off.includes(name) }
  })
  const options = (server: Connection | undefined) => <div className="connection-access">
    {!!server?.roleExclusions?.length && <p className="set-note">Роли без доступа: {server.roleExclusions.map((role) => ROLE_TITLE[role] ?? role).join(', ')}.</p>}
    <p className="set-note">{server?.origin === 'local' ? 'Источник: локальная конфигурация Harness.' : 'Источник: настройки GigaCode.'}
      {server?.conflict && ' С сервером CLI совпадает имя. Здесь редактируется локальное подключение Harness.'}</p>
    {server && <div className="connection-buttons">
      {server.editable && <Button size="sm" onClick={() => setEditor({ kind: 'address', server })}>Изменить адрес</Button>}
      <Button size="sm" onClick={() => setEditor({ kind: 'auth', server })}>Ключи доступа{server.credentials?.length ? ' (' + server.credentials.length + ')' : ''}</Button>
    </div>}
  </div>

  const service = (role: Role, desc: string, enabled: boolean, settings: ReactNode) => {
    const result = integration?.[role]
    const server = result?.server ? byName.get(result.server) : servers?.find((entry) => entry.roles?.includes(role))
    const id = role === 'tasks' ? 'set-tracker' : 'set-pr'
    const state = checking === role ? 'Проверяется…'
      : server?.enabled === false ? 'Подключение выключено'
        : result?.checked ? (result.ok ? 'Проверено · ' + new Date(result.checkedAt ?? 0).toLocaleTimeString() : result.error ? 'Не отвечает' : 'Нет нужных инструментов')
          : !enabled ? (role === 'tasks' ? 'Импорт выключен' : 'Пулл-реквесты выключены')
            : server ? 'Настроено · без проверки' : 'Подключение не выбрано'
    const verify = !!server && server.enabled
    return <article className="connection-integration" id={id}>
      <div className="connection-row">
        <div className="connection-copy">
          <h3>{ROLE_LABEL[role]}</h3><p>{desc}</p>
          <span className="connection-state" data-ready={result?.checked && result.ok || undefined} role="status">{state}</span>
        </div>
        {server ? <div className="connection-scopes">
          {appAccess(server, role)}
        </div> : <Button size="sm" onClick={() => reveal(role, !open[role])}>Настроить</Button>}
      </div>
      {errors[role] && <p className="field-error" role="alert">{errors[role]}</p>}
      <Disclosure className="connection-details" summary="Параметры подключения" open={searching || !!open[role]} onToggle={(value) => reveal(role, value)}>
        <div className="connection-options">
          {server?.health?.checkedAt && !result?.checked && <p className="set-note">Последняя проверка транспорта: {new Date(server.health.checkedAt).toLocaleString()}.</p>}
          {(result?.error || !!result?.missing.length) && <p className="field-error">{result.error || 'Сервер не предоставляет: ' + result.missing.join(', ')}</p>}
          {servers && <div className="connection-setting set-row">
            <span><strong>Сервер для {ROLE_LABEL[role]}</strong><small>Используется приложением для {role === 'tasks' ? 'задач' : 'пулл-реквестов'}.</small></span>
            <Select size="sm" label={'Сервер для ' + ROLE_LABEL[role]} placeholder="Выбрать сервер" value={result?.server ?? server?.name ?? ''}
              disabled={pending.has(role)} onChange={(name) => changeServer(role, name)}
              options={servers.map((entry) => ({ value: entry.name, label: (entry.agentName ?? entry.name) +
                (entry.name.startsWith('user:') ? ' · GigaCode' : entry.conflict ? ' · Harness' : '') + (entry.enabled ? '' : ' · выключен') }))} />
          </div>}
          {settings}
          {verify && <div className="connection-buttons"><Button size="sm" busy={checking === role} disabled={checking !== null} onClick={() => void recheck(role)}>Проверить интеграцию</Button></div>}
        </div>
      </Disclosure>
    </article>
  }

  return <>
    {scope !== 'agents' && <section className="settings-section connection-service" id="set-connections-services" data-search="OneWork SourceControl трекер задачи пулл-реквесты">
      <h2 className={scope === 'services' ? 'sr-only' : undefined}>Задачи и PR</h2>
      <div className="settings-service-list">
        {service('tasks', 'Импорт задач и синхронизация статусов.', tasksEnabled, tasks)}
        {service('pr', 'Диффы, ревью и слияние пулл-реквестов.', prEnabled, pr)}
      </div>
    </section>}
    {scope !== 'services' && <section className="settings-section connection-service" data-search="инструменты разработчика GigaCode подключения" id="set-mcp">
      <h2 className="sr-only">MCP агента {agentLabel}</h2>
      {onOpenGlobalMcp ? <div className="mcp-scope-note">
        <p>Доступ в выбранном проекте показан для справки. Переопределения для проекта здесь недоступны.</p>
        <Button size="sm" variant="ghost" onClick={onOpenGlobalMcp}>К глобальным настройкам MCP</Button>
      </div> : <p className="set-note">Доступ для чатов действует на этот профиль во всех проектах. Доступ для команды задаётся для всей оркестрации. Снять свой запрет можно, снова включив сервер.</p>}
      {errors.list && <div className="connection-error"><p role="alert" className="field-error">{errors.list}</p>
        <Button size="sm" onClick={() => void run('list', reload)}>Повторить</Button></div>}
      <McpAccessTable entries={entries ?? fallback} access={access} refreshing={!!refreshing || pending.has('list')}
        refresh={() => { refreshCatalog?.(); void run('list', reload) }}
        add={supported && !onOpenGlobalMcp ? () => setEditor({ kind: 'add' }) : undefined}
        details={entry => {
          const ref = entry.connectionRef
          const server = ref ? byName.get(ref) : undefined
          return <div className="mcp-table-detail-content">
            {entry.transport && <span>Транспорт · {entry.transport.toUpperCase()}</span>}
            {!!entry.roles?.length && <span>В приложении · {entry.roles.map(r => ROLE_LABEL[r]).join(', ')}</span>}
            {entry.scope && <span>Область · {entry.scope}</span>}
            <span>Чаты · {access(entry, false).state.toLowerCase()}</span>
            <span>Команда · {access(entry, true).state.toLowerCase()}</span>
            {entry.reason && <span>{entry.reason}</span>}
            {entry.reported && <span>Последний статус CLI · {entry.reported}</span>}
            {!onOpenGlobalMcp && server?.agentEditable && server.agentEnabled === false && <Button size="sm" busy={pending.has(server.name)}
              onClick={() => write(server.name, server, { agentEnabled: true })}>Разрешить подключение в профилях</Button>}
            {ref && errors[ref] && <span className="field-error" role="alert">{errors[ref]}</span>}
            {server && !onOpenGlobalMcp && options(server)}
          </div>
        }} />
      {(from || supported) && <Disclosure className="connection-source" summary="Источник списка" open={searching || undefined}>
        <p className="set-note" data-testid="mcp-servers-from">{from?.path
          ? <>Настройки GigaCode: <span className="mono">{from.path}</span>. Изменения в файле вступят в силу после перезапуска Harness.</>
          : 'Список формируется из локальной конфигурации Harness и серверов, обнаруженных при запуске GigaCode.'}
          {from?.error && <> <span className="field-error">Файл не читается: {from.error}</span></>}
        </p>
      </Disclosure>}
    </section>}
    {editor && createPortal(<ConnectionEditor editor={editor} credentialsWritable={credentialsWritable} onClose={() => setEditor(null)} onSaved={refresh} />, document.body)}
  </>
}

function ConnectionEditor({ editor, credentialsWritable, onClose, onSaved }: { editor: Editor; credentialsWritable: boolean; onClose: () => void; onSaved: () => Promise<void> }) {
  const server = editor.kind === 'add' ? null : editor.server
  const [name, setName] = useState(server?.name ?? '')
  const [transport, setTransport] = useState<Transport>(server?.transport ?? 'http')
  const [address, setAddress] = useState('')
  const [args, setArgs] = useState<string | null>(null)
  const [created, setCreated] = useState(false)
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
  const save = async () => {
    if (submitting.current) return
    submitting.current = true
    setBusy(true); setError('')
    try {
      if (!authOnly) {
        const def = transport === 'http' ? { url: address.trim() } : { command: address.trim(),
          ...(args !== null || !server ? { args: (args ?? '').split('\n').filter(Boolean) } : {}) }
        await api(server ? 'PUT' : 'POST', '/mcp/servers' + (server ? '/' + encodeURIComponent(name) : ''), { name: name.trim(), transport, ...def })
        if (!server) setCreated(true)
      }
      if (auth && (source !== 'none' || existing)) {
        const value = source === 'value' ? password.current?.value : undefined;
        resetPassword();
        await api('PUT', '/mcp/secrets/' + encodeURIComponent(name.trim()), { key: key.trim(), source,
          ...(source === 'env' ? { variable: variable.trim(), bearer } : source === 'value' ? { value, bearer } : {}) })
      }
      await onSaved()
      onClose()
    } catch (e) {
      setError(auth && source === 'value' ? 'Не удалось сохранить подключение или ключ доступа.' : errorText(e))
    } finally { submitting.current = false; setBusy(false) }
  }
  const remove = async () => {
    if (submitting.current || !hasSaved) return
    submitting.current = true
    setBusy(true); setError('')
    try {
      await api('DELETE', '/mcp/secrets/' + encodeURIComponent(name) + '?' + new URLSearchParams({ key }))
      await onSaved()
      onClose()
    } catch { setError('Не удалось удалить сохранённый ключ. Обновите список и проверьте состояние подключения.') }
    finally { submitting.current = false; setBusy(false) }
  }
  return <Modal title={authOnly ? 'Доступ · ' + name : server ? 'Подключение · ' + name : 'Новый MCP-сервер'}
    submitLabel={authOnly ? (source === 'none' ? 'Сохранить без авторизации' : hasSaved && source === 'value' ? 'Заменить ключ' : 'Сохранить авторизацию') : server ? 'Сохранить подключение' : 'Добавить сервер'} disabled={invalid || (authOnly && source === 'none' && !existing && !created)} busy={busy} lockWhileBusy
    onClose={() => { if (created) void onSaved(); onClose() }} onSubmit={() => void save()}>
    {!authOnly && <>
      {!server && <label className="field">Название<Input data-initial-focus value={name} placeholder="my-server" onChange={(e) => setName(e.target.value)} /></label>}
      {!server && <Segmented label="Транспорт" value={transport} onChange={(v) => {
        setTransport(v); setAddress(''); setKey(v === 'http' ? 'Authorization' : 'API_KEY'); setBearer(false)
      }} options={[{ value: 'http', label: 'HTTP' }, { value: 'stdio', label: 'Процесс (stdio)' }]} />}
      <label className="field">{transport === 'http' ? 'Адрес сервера' : 'Команда запуска'}
        <Input data-initial-focus={server ? true : undefined} mono value={address} placeholder={transport === 'http' ? 'http://localhost:8080/mcp' : 'node'} onChange={(e) => setAddress(e.target.value)} />
      </label>
      {transport === 'stdio' && <>
        <label className="field">Аргументы, по одному в строке<Textarea mono rows={2} value={args ?? ''}
          placeholder={args === null && server?.hasArgs ? 'Заданные аргументы сохранены' : undefined} onChange={(e) => setArgs(e.target.value)} /></label>
        {server?.hasArgs && args === null && <Button size="sm" variant="ghost" onClick={() => setArgs('')}>Очистить аргументы</Button>}
      </>}
      {editor.kind === 'address' && credentials.length > 0 && <p className="muted">Перед сменой адреса или команды отключите ключи доступа к этому подключению.</p>}
    </>}
    {auth && <div className="connection-auth">
      {(credentials.length > 0 || stored.length > 0) && <div className="credential-keys">{[...credentials,
        ...stored.filter((entry) => !credentials.some((c) => c.key === entry)).map((entry) => ({ key: entry }))].map((c) =>
          <Button size="sm" key={c.key} aria-pressed={c.key === key} onClick={() => selectKey(c)}>{c.key}</Button>)}
        <Button size="sm" variant="ghost" icon={<Plus />} onClick={() => { setKey(''); resetPassword(); setVariable(''); setSource('value'); setBearer(false); setConfirmRemoval(false) }}>Ещё ключ</Button></div>}
      <Segmented initialFocus={authOnly} label="Способ авторизации" value={source} onChange={(next) => {
        resetPassword(); setConfirmRemoval(false); setSource(next)
      }} options={[{ value: 'none', label: 'Без авторизации' }, { value: 'value', label: 'Сохранённый ключ' }, { value: 'env', label: 'Переменная окружения' }]} />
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
