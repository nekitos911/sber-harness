import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Plus } from 'lucide-react'
import { api, errorText } from '../api'
import { loadSettings, useAgentMeta } from '../lib/agents'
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
  agentEnabled?: boolean
  roleExclusions?: string[]
  credentials?: Credential[]
  origin?: 'user' | 'local'
  conflict?: boolean
  roles?: Array<'tasks' | 'pr'>
  managed?: { allowed: boolean; reason: 'integration-only' | 'disabled' | null }
}
/** Where the servers come from: the agent's own settings file is re-read at every start of the harness. */
interface ServersFrom { path: string | null; error: string | null }
type Editor = { kind: 'add' } | { kind: 'address' | 'auth'; server: Connection }

type Exclusions = { off: string[]; set: (list: string[]) => void }
type Role = 'tasks' | 'pr'
const ROLE_LABEL = { tasks: 'OneWork', pr: 'SourceControl' }
const ROLE_TITLE: Record<string, string> = { reviewer: 'ревьюер', worker: 'исполнитель', coordinator: 'координатор' }

export function McpServers({ scope, agentId, agentLabel, agents, subagents, searching, tasks, pr, system, tasksEnabled, prEnabled }: {
  scope: 'all' | 'services' | 'agents'
  agentId: string | null
  agentLabel: string
  agents?: Exclusions
  subagents?: Exclusions
  searching: boolean
  tasks: ReactNode
  pr: ReactNode
  system: ReactNode
  tasksEnabled: boolean
  prEnabled: boolean
}) {
  const supported = useFeature('mcp-connections')
  const meta = useAgentMeta(agentId)
  const { r: integration, recheck } = useIntegrationsCheck()
  const checkActive = useFeature('integrations-check')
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
    await Promise.all([reload(), loadSettings(true)])
    recheck()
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
  const devNames = names.filter((name) => !byName.get(name)?.roles?.length)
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

  const chatAccess = (name: string, server: Connection | undefined) => {
    const blocked = server?.managed?.allowed === false || disabled.has(name)
    return <div className="connection-scopes">
      {agents && <div className="connection-scope">
        <span>Чаты</span>
        <Switch label={name + ': для чатов ' + agentLabel} checked={!blocked && !agents.off.includes(name)} disabled={blocked}
          onChange={(v) => agents.set(flip(agents.off, name, v))} />
      </div>}
      {subagents && <div className="connection-scope">
        <span>Исполнители</span>
        <Switch label={name + ': для субагентов Harness'} checked={!blocked && !subagents.off.includes(name)} disabled={blocked}
          onChange={(v) => subagents.set(flip(subagents.off, name, v))} />
      </div>}
    </div>
  }

  const options = (server: Connection | undefined) => <div className="connection-access">
    {!!server?.roleExclusions?.length && <p className="set-note">Роли без доступа: {server.roleExclusions.map((role) => ROLE_TITLE[role] ?? role).join(', ')}.</p>}
    <p className="set-note">{server?.origin === 'local' ? 'Источник: локальная конфигурация Harness.' : 'Источник: настройки GigaCode.'}
      {server?.conflict && ' Используется локальный адрес Harness.'}</p>
    {server && <div className="connection-buttons">
      {server.editable && <Button size="sm" onClick={() => setEditor({ kind: 'address', server })}>Изменить адрес</Button>}
      <Button size="sm" onClick={() => setEditor({ kind: 'auth', server })}>Ключи доступа{server.credentials?.length ? ' (' + server.credentials.length + ')' : ''}</Button>
    </div>}
  </div>

  const service = (role: Role, desc: string, enabled: boolean, settings: ReactNode) => {
    const result = integration?.[role]
    const server = result?.server ? byName.get(result.server) : servers?.find((entry) => entry.roles?.includes(role))
    const id = role === 'tasks' ? 'set-tracker' : 'set-pr'
    const state = integration === undefined && checkActive ? 'Проверяется…'
      : !enabled ? (server?.enabled === false ? 'Подключение выключено' : role === 'tasks' ? 'Импорт выключен' : 'Пулл-реквесты выключены')
        : result?.ok ? 'Подключено'
          : result?.found ? (result.error ? 'Не отвечает' : 'Нет нужных инструментов')
            : result ? 'Сервер не выбран или недоступен' : 'Подключение не проверено'
    const verify = enabled && result?.found && server?.enabled !== false
    return <article className="connection-integration" id={id}>
      <div className="connection-row">
        <div className="connection-copy">
          <h3>{ROLE_LABEL[role]}</h3><p>{desc}</p>
          <span className="connection-state" data-ready={enabled && result?.ok || undefined} role="status">{state}</span>
        </div>
        {server ? <div className="connection-scopes">
          {appAccess(server, role)}
        </div> : <Button size="sm" onClick={() => reveal(role, !open[role])}>Настроить</Button>}
      </div>
      {errors[role] && <p className="field-error" role="alert">{errors[role]}</p>}
      <Disclosure className="connection-details" summary="Параметры подключения" open={searching || !!open[role]} onToggle={(value) => reveal(role, value)}>
        <div className="connection-options">
          {(result?.error || !!result?.missing.length) && <p className="field-error">{result.error || 'Сервер не предоставляет: ' + result.missing.join(', ')}</p>}
          {integration && <div className="connection-setting set-row">
            <span><strong>Сервер для {ROLE_LABEL[role]}</strong><small>Используется приложением для {role === 'tasks' ? 'задач' : 'пулл-реквестов'}.</small></span>
            <Select size="sm" label={'Сервер для ' + ROLE_LABEL[role]} placeholder="Выбрать сервер" value={result?.server ?? ''}
              disabled={pending.has(role)} onChange={(name) => changeServer(role, name)}
              options={[...new Set([...(result?.server ? [result.server] : []), ...integration.servers])].map((name) => ({ value: name, label: name }))} />
          </div>}
          {settings}
          {verify && <div className="connection-buttons"><Button size="sm" onClick={recheck}>Проверить интеграцию</Button></div>}
          {server && <Disclosure summary="Адрес и ключи" open={searching || undefined}>{options(server)}</Disclosure>}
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
      <div className="connection-row">
        <div className="connection-copy">
          <h2 className={scope === 'agents' ? 'sr-only' : undefined}>MCP агентов</h2>
          <p>Для открытого чата изменения вступят в силу при переподключении между ходами.</p>
        </div>
        {supported && <Button size="sm" icon={<Plus />} onClick={() => setEditor({ kind: 'add' })}>Добавить сервер</Button>}
      </div>
      {errors.list ? <div className="connection-error"><p role="alert" className="field-error">{errors.list}</p>
        <Button size="sm" onClick={() => void run('list', reload)}>Повторить</Button></div>
        : supported && !servers ? <p className="set-note" role="status">Загружаем инструменты…</p>
          : !devNames.length && <p className="set-note">Дополнительных инструментов пока нет.</p>}
      {devNames.map((name) => {
        const server = byName.get(name)
        const last = status.get(name)
        const used = last && /^(connected|ok|ready|running)$/i.test(last)
        const blocked = server?.managed?.allowed === false || disabled.has(name)
        const excluded = agents?.off.includes(name)
        const observed = used ? 'Подключался при последнем запуске'
          : last && /fail|error|disconnect/i.test(last) ? 'Не подключился при последнем запуске' : 'Не проверен в чате'
        const hint = blocked ? 'Выключен конфигурацией' : excluded ? 'Выключен для чатов ' + agentLabel : observed
        return <div className="connection-dev set-row" key={name}>
          <div className="connection-row">
            <div className="connection-copy">
              <strong>{name}</strong>
              <span className="connection-state" data-ready={!blocked && !excluded && used || undefined}>{hint}</span>
            </div>
            {chatAccess(name, server)}
          </div>
          <Disclosure className="connection-details" summary="Параметры" label={'Параметры: ' + name} open={searching || !!open[name]} onToggle={(value) => reveal(name, value)}>
            {options(server)}
          </Disclosure>
        </div>
      })}
      {servers?.some((s) => s.roles?.length && s.agentEnabled !== undefined) &&
        <Disclosure className="connection-source" summary="Доступ чатов к OneWork и SourceControl" open={searching || undefined}>
          {servers.filter((s) => s.roles?.length && s.agentEnabled !== undefined).map((server) => <div key={server.name} className="connection-access">
            <div className="connection-scope"><span>{server.roles?.map((role) => ROLE_LABEL[role]).join(' · ')}</span>
              <Switch label={server.name + ': разрешить прямой доступ агентам'} checked={!!server.agentEnabled}
                disabled={pending.has(server.name) || disabled.has(server.name)} onChange={(v) => write(server.name, server, { agentEnabled: v })} />
            </div>
            {server.agentEnabled && chatAccess(server.name, server)}
            {errors[server.name] && <span className="field-error" role="alert">{errors[server.name]}</span>}
          </div>)}
        </Disclosure>}
      {(from || supported) && <Disclosure className="connection-source" summary="Источник списка" open={searching || undefined}>
        <p className="set-note" data-testid="mcp-servers-from">{from?.path
          ? <>Настройки GigaCode: <span className="mono">{from.path}</span>. Изменения в файле вступят в силу после перезапуска Harness.</>
          : 'Список формируется из локальной конфигурации Harness и серверов, обнаруженных при запуске GigaCode.'}
          {from?.error && <> <span className="field-error">Файл не читается: {from.error}</span></>}
        </p>
      </Disclosure>}
      <Disclosure className="connection-source" summary="Канал оркестрации Harness" open={searching || undefined}>
        <p className="set-note">Встроенный канал передаёт задачи и результаты между агентами Harness.</p>
        {system}
      </Disclosure>
    </section>}
    {editor && createPortal(<ConnectionEditor editor={editor} credentialsWritable={credentialsWritable} onClose={() => setEditor(null)} onSaved={refresh} />, document.body)}
  </>
}

function ConnectionEditor({ editor, credentialsWritable, onClose, onSaved }: { editor: Editor; credentialsWritable: boolean; onClose: () => void; onSaved: () => Promise<void> }) {
  const server = editor.kind === 'add' ? null : editor.server
  const [name, setName] = useState(server?.name ?? '')
  const [transport, setTransport] = useState<Transport>(server?.transport ?? 'http')
  const [address, setAddress] = useState('')
  const [args, setArgs] = useState('')
  const [created, setCreated] = useState(false)
  const submitting = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const credentials = server?.credentials ?? []
  const first = credentials[0]
  const [key, setKey] = useState(first?.key ?? (transport === 'http' ? 'Authorization' : 'API_KEY'))
  const [variable, setVariable] = useState(first?.variable ?? '')
  const [value, setValue] = useState('')
  const [bearer, setBearer] = useState(first?.bearer ?? false)
  const [source, setSource] = useState<Source>(first ? (first.variable ? 'env' : 'value') : 'none')
  const authOnly = editor.kind === 'auth' || created
  const auth = editor.kind !== 'address'
  const existing = credentials.some((entry) => entry.key === key)
  const selectKey = (entry: Credential) => {
    setKey(entry.key); setVariable(entry.variable ?? ''); setBearer(!!entry.bearer); setValue('')
    setSource(entry.variable ? 'env' : 'value')
  }
  const invalid = (!authOnly && (!name.trim() || !address.trim())) ||
    (auth && source === 'value' && !credentialsWritable) ||
    (auth && source !== 'none' && (!key.trim() || !(source === 'env' ? variable : value).trim()))
  const save = async () => {
    if (submitting.current) return
    submitting.current = true
    setBusy(true); setError('')
    try {
      if (!authOnly) {
        const def = transport === 'http' ? { url: address.trim() } : { command: address.trim(), args: args.split('\n').filter(Boolean) }
        await api(server ? 'PUT' : 'POST', '/mcp/servers' + (server ? '/' + encodeURIComponent(name) : ''), { name: name.trim(), transport, ...def })
        if (!server) setCreated(true)
      }
      if (auth && (source !== 'none' || existing)) {
        await api('PUT', '/mcp/secrets/' + encodeURIComponent(name.trim()), { key: key.trim(), source,
          ...(source === 'env' ? { variable: variable.trim(), bearer } : source === 'value' ? { value } : {}) })
      }
      await onSaved()
      onClose()
    } catch (e) { setError(errorText(e)) } finally { submitting.current = false; setBusy(false) }
  }
  return <Modal title={authOnly ? 'Доступ · ' + name : server ? 'Подключение · ' + name : 'Новый MCP-сервер'}
    submitLabel={authOnly ? (source === 'none' && existing ? 'Отключить ключ' : 'Сохранить ключ') : server ? 'Сохранить подключение' : 'Добавить сервер'} disabled={invalid || (authOnly && source === 'none' && !existing && !created)} busy={busy} lockWhileBusy
    onClose={() => { if (created) void onSaved(); onClose() }} onSubmit={() => void save()}>
    {!authOnly && <>
      {!server && <label className="field">Название<Input data-initial-focus value={name} placeholder="my-server" onChange={(e) => setName(e.target.value)} /></label>}
      {!server && <Segmented label="Транспорт" value={transport} onChange={(v) => {
        setTransport(v); setAddress(''); setKey(v === 'http' ? 'Authorization' : 'API_KEY'); setBearer(false)
      }} options={[{ value: 'http', label: 'HTTP' }, { value: 'stdio', label: 'Процесс (stdio)' }]} />}
      <label className="field">{transport === 'http' ? 'Адрес сервера' : 'Команда запуска'}
        <Input data-initial-focus={server ? true : undefined} mono value={address} placeholder={transport === 'http' ? 'http://localhost:8080/mcp' : 'node'} onChange={(e) => setAddress(e.target.value)} />
      </label>
      {transport === 'stdio' && <label className="field">Аргументы, по одному в строке<Textarea mono rows={2} value={args} onChange={(e) => setArgs(e.target.value)} /></label>}
      {editor.kind === 'address' && credentials.length > 0 && <p className="muted">Перед сменой адреса или команды отключите ключи доступа к этому подключению.</p>}
    </>}
    {auth && <div className="connection-auth">
      {credentials.length > 0 && <div className="credential-keys">{credentials.map((c) => <Button size="sm" key={c.key} aria-pressed={c.key === key} onClick={() => selectKey(c)}>{c.key}</Button>)}
        <Button size="sm" variant="ghost" icon={<Plus />} onClick={() => { setKey(''); setValue(''); setVariable(''); setSource('value'); setBearer(false) }}>Ещё ключ</Button></div>}
      <Segmented initialFocus={authOnly} label="Источник ключа" value={source} onChange={setSource} options={[{ value: 'none', label: existing ? 'Не передавать' : 'Без ключа' }, { value: 'value', label: 'Значение' }, { value: 'env', label: 'Из окружения' }]} />
      {source === 'value' && !credentialsWritable && <p className="muted">Файл ключей меняет оператор. Выберите «Из окружения» или «Не передавать».</p>}
      {source !== 'none' && <>
        <label className="field">{transport === 'http' ? 'Имя HTTP-заголовка' : 'Переменная процесса'}<Input mono value={key} onChange={(e) => setKey(e.target.value)} /></label>
        {source === 'value'
          ? <label className="field">{existing ? 'Новое значение' : 'Значение'}<Input type="password" disabled={!credentialsWritable} autoComplete="new-password" value={value} onChange={(e) => setValue(e.target.value)} /></label>
          : <><label className="field">Переменная окружения Harness<Input mono placeholder="MY_API_KEY" value={variable} onChange={(e) => setVariable(e.target.value)} /></label>
            {transport === 'http' && <label><input type="checkbox" checked={bearer} onChange={(e) => setBearer(e.target.checked)} /> Добавлять Bearer перед значением</label>}</>}
      </>}
    </div>}
    {error && <p role="alert" className="field-error">{created ? 'Сервер добавлен. Проверьте параметры доступа. ' : ''}{error}</p>}
  </Modal>
}
