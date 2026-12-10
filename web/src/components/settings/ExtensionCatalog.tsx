import { useEffect, useId, useState } from 'react'
import type { ReactNode } from 'react'
import { ChevronRight, RefreshCw } from 'lucide-react'
import { api, errorText } from '../../api'
import { PagedList } from '../PagedList'
import { Button } from '../ui'
import type { McpEntry } from './McpAccessTable'
import { mcpCatalogRows, type McpCatalogScope } from '../../lib/mcpPresentation'
import './ExtensionCatalog.css'

type Scope = { workspaceId?: string; sessionId?: string; cwd?: string }
type Tab = 'skills' | 'commands' | 'profiles' | 'hooks' | 'mcp'
type Resource = { kind: 'command' | 'skill'; name: string; file: string }
type Item = { name?: string; file?: string; id?: string; description?: string; source?: string; scope?: string | null; catalogScope?: McpCatalogScope; connectionRef?: string;
  observed?: boolean; enabled?: boolean; available?: boolean; workerAvailable?: boolean;
  model?: string; role?: string; approvalMode?: string; tools?: string[]; event?: string; state?: string;
  transport?: string | null; reported?: string; reason?: string | null; roles?: ('tasks' | 'pr')[];
  verified?: { state: 'unknown' | 'ready' | 'unavailable'; checkedAt: number | null } | null }
type Catalog = Record<Tab, Item[]> & {
  sddStorage: string | null
  openSpecCli: boolean
  system: { name: string; reported: string | null }
}
type Response = { extensions: Catalog; scopeLabel: string; resources: Record<string, Resource | null> }

const categories = [
  { value: 'mcp', label: 'MCP' },
  { value: 'skills', label: 'Навыки' }, { value: 'commands', label: 'Команды' },
  { value: 'profiles', label: 'Агенты' }, { value: 'hooks', label: 'Хуки' },
] satisfies { value: Tab; label: string }[]
const origins: Record<string, string> = {
  user: 'Пользователь', project: 'Проект', configured: 'Настроенная папка',
  agent: 'Профиль CLI', provider: 'Сообщено CLI', 'managed-agent': 'Инструменты агентов',
  'harness-config': 'Настройки Harness', 'harness-imported': 'Импорт из настроек CLI',
}
const stages = [
  ['explore', 'Исследование'], ['propose', 'Новый SDD'], ['continue', 'Следующий артефакт'],
  ['update', 'Обновление SDD'], ['apply', 'Реализация'], ['verify', 'Проверка реализации'],
]
const reported: Record<string, string> = {
  connected: 'CLI сообщил о подключении', failed: 'CLI сообщил об ошибке',
  disconnected: 'CLI сообщил об отключении', configured: 'CLI сообщил о конфигурации',
}

function searchCategory(query: string): Tab | undefined {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}]+/u)
  if (words.some((word) => word === 'mcp' || word === 'мсп')) return 'mcp'
  if (words.some((word) => /^(?:hooks?|ху[кч])/.test(word))) return 'hooks'
  if (words.some((word) => /^(?:commands?|команд)/.test(word))) return 'commands'
  if (words.some((word) => /^(?:profiles?|agents?|профил|агент)/.test(word))) return 'profiles'
  if (words.some((word) => /^(?:skills?|навык)/.test(word))) return 'skills'
}

function itemSource(item: Item) {
  const source = item.source && (origins[item.source] ?? item.source)
  const folder = item.scope?.split(/[\\/]/).filter(Boolean).at(-1)
  return [source, folder].filter(Boolean).join(' · ')
}

function itemSearchText(item: Item) {
  return [item.name, item.event, item.description, item.source, itemSource(item), item.file].filter(Boolean).join(' ')
}

export function ExtensionCatalog({ agentId, scope, scopeControls, mcpControls, onOpenIntegrations, hookControls, skillControls, category, query = '', policyRevision = '' }: {
  agentId: string
  scope?: Scope
  scopeControls?: ReactNode
  mcpControls?: (entries: McpEntry[], refresh: () => void, refreshing: boolean) => ReactNode
  onOpenIntegrations?: () => void
  hookControls?: ReactNode
  skillControls?: ReactNode
  category?: Tab
  query?: string
  policyRevision?: string
}) {
  const requestedTab = category ?? searchCategory(query)
  const [tab, setTab] = useState<Tab>(requestedTab ?? 'mcp')
  const tabsId = useId()
  const [saved, setSaved] = useState<{ key: string; value: Response } | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null)
  const [generation, setGeneration] = useState(0)
  const params = new URLSearchParams({ catalog: '1', extensions: '1' })
  for (const [field, value] of Object.entries(scope ?? {})) if (value) params.set(field, value)
  const requestQuery = params.toString()
  const requestKey = agentId + '?' + requestQuery
  const response = saved?.key === requestKey ? saved.value : null
  const error = failure?.key === requestKey ? failure.message : ''
  useEffect(() => {
    const changed = () => setGeneration(v => v + 1)
    window.addEventListener('mcp-changed', changed)
    return () => window.removeEventListener('mcp-changed', changed)
  }, [])
  useEffect(() => {
    if (!requestedTab) return
    setTab(requestedTab)
  }, [requestedTab, query])
  useEffect(() => {
    let current = true
    setFailure(null)
    if (!agentId) return
    setRefreshing(true)
    api<Response>('GET', '/agents/' + encodeURIComponent(agentId) + '/workflow-tools?' + requestQuery)
      .then((value) => { if (current) setSaved({ key: requestKey, value }) }, (cause) => {
        if (current) setFailure({ key: requestKey, message: errorText(cause) })
      })
      .finally(() => { if (current) setRefreshing(false) })
    return () => { current = false }
  }, [agentId, requestKey, requestQuery, generation, policyRevision])
  const catalog = response?.extensions
  if (!agentId) return <>{scopeControls}<p className="set-note" role="status">Выберите профиль CLI для каталога инструментов.</p></>
  const agentMcp = mcpCatalogRows(catalog?.mcp ?? [])
  const applicationMcp = catalog?.mcp.some(row => row.catalogScope === 'application' && row.enabled !== false ||
    row.catalogScope === 'overridden' && !!row.roles?.length)
  const rows = catalog?.[tab] ?? []
  const sources = new Set(rows.map(itemSource))
  const sharedSource = sources.size === 1 ? itemSource(rows[0]) : ''
  const results = catalog && <>
      {rows.length ? <div className="extension-catalog-list" aria-label={categories.find((category) => category.value === tab)?.label}>
        {sharedSource && <p className="set-note">Источник: {sharedSource}</p>}
        <PagedList key={tab} items={rows} size={8} search={{ label: 'Поиск по названию или источнику', text: itemSearchText }}
          render={(entry) => <details className="extension-catalog-item" key={entry.id ?? entry.file ?? (entry.source ?? '') + ':' + (entry.name ?? entry.event)}>
          <summary className="extension-catalog-row">
            <ChevronRight className="extension-catalog-chevron" aria-hidden />
            <span className="extension-catalog-name">{tab === 'commands' && '/'}{entry.name ?? entry.event}</span>
            {entry.description && <span className="extension-catalog-description">{entry.description}</span>}
            {!sharedSource && <span className="extension-catalog-source">{itemSource(entry)}</span>}
          </summary>
          <div className="extension-catalog-details">
          {entry.file && <small className="mono">{entry.file}</small>}
          {!entry.file && entry.scope && <small className="mono">{entry.scope}</small>}
          {tab === 'profiles' && (entry.model || entry.role || entry.approvalMode || !!entry.tools?.length) &&
            <small>Заявлено в профиле · {[
              entry.model && 'модель: ' + entry.model, entry.role && 'роль: ' + entry.role, entry.approvalMode && 'режим: ' + entry.approvalMode,
              entry.tools?.length && 'инструменты: ' + entry.tools.join(', '),
            ].filter(Boolean).join(' · ')}</small>}
          {tab === 'hooks' && <small>{entry.state === 'disabled' ? 'Выключен' : 'Настроен в профиле. Запуск не подтверждён'}</small>}
          {entry.observed && <small>Обнаружен при запуске CLI</small>}
          {entry.enabled === false && tab === 'skills' && <small>Выключен метаданными навыка</small>}
          {tab === 'mcp' && <>
            <small>{[
              entry.transport && entry.transport.toUpperCase(),
              entry.roles?.map((role) => role === 'tasks' ? 'OneWork' : 'SourceControl').join(' · '),
              entry.available !== undefined && (entry.available ? 'Доступен чату по политике' : 'Недоступен чату'),
              entry.workerAvailable !== undefined && (entry.workerAvailable ? 'Доступен исполнителям' : 'Недоступен исполнителям'),
            ].filter(Boolean).join(' · ')}</small>
            {entry.reported && <small>{reported[entry.reported] ?? 'CLI сообщил состояние'}</small>}
            {entry.verified?.checkedAt && <small>{entry.verified.state === 'ready' ? 'Проверка приложения прошла' : 'Проверка приложения не прошла'} · {new Date(entry.verified.checkedAt).toLocaleString()}</small>}
            {entry.reason && <small>{entry.reason}</small>}
          </>}
          </div>
        </details>} />
      </div> : <p className="set-note" role="status">В этой области записи не обнаружены.</p>}
      {tab === 'mcp' && <p className="set-note">Harness · встроенный канал диагностики{catalog.system.reported ? ' · ' + (reported[catalog.system.reported] ?? 'CLI сообщил состояние') : ''}</p>}
      {(tab === 'skills' || tab === 'commands') && <details className="extension-methods" open={/openspec|opsx|спецификац|sdd/i.test(query) || undefined}>
        <summary>Работа со спецификациями</summary>
        <dl>{stages.map(([stage, title]) => <div key={stage}><dt>{title}</dt>
          <dd>{response?.resources[stage] ? <code>{response.resources[stage]?.kind === 'command' && '/'}{response.resources[stage]?.name}</code> :
            stage === 'verify' && catalog.openSpecCli ? 'CLI: валидация артефактов' : 'Процедура не обнаружена'}</dd>
        </div>)}<div><dt>Хранилище SDD</dt><dd className="mono">{catalog.sddStorage ?? 'Авто'}</dd></div></dl>
      </details>}
    </>
  const projection = <><div className="extension-catalog-query">
    {response?.scopeLabel && <p className="set-note">{response.scopeLabel}</p>}
    <Button size="sm" icon={<RefreshCw />} onClick={() => setGeneration((value) => value + 1)}
      disabled={!catalog && !error}>Обновить список</Button>
  </div>{error ? <p className="field-error" role="alert">{error}</p> : !catalog ? <p role="status">Загружаем каталог…</p> : results}</>
  return <section className="settings-section extension-catalog" aria-label="Каталог инструментов">
    <div role="tablist" aria-label="Вид расширения" className="extension-tabs">
      {categories.map(({ value, label }, index) => <button key={value} type="button" role="tab" id={tabsId + value}
        aria-selected={value === tab} aria-controls={tabsId + '-panel'} tabIndex={value === tab ? 0 : -1}
        onClick={() => setTab(value)} onKeyDown={e => {
          const next = e.key === 'ArrowRight' ? (index + 1) % categories.length : e.key === 'ArrowLeft' ? (index + categories.length - 1) % categories.length
            : e.key === 'Home' ? 0 : e.key === 'End' ? categories.length - 1 : -1
          if (next < 0) return
          e.preventDefault(); setTab(categories[next].value); document.getElementById(tabsId + categories[next].value)?.focus()
        }}>{label}</button>)}
    </div>
    {scopeControls}
    <div role="tabpanel" aria-labelledby={tabsId + tab} id={tabsId + '-panel'}>
    {error && catalog && tab === 'mcp' && mcpControls && <p className="field-error" role="alert">{error}</p>}
    {tab === 'mcp' && mcpControls && catalog ? <>
      {mcpControls(agentMcp, () => setGeneration(v => v + 1), refreshing)}
      {applicationMcp && onOpenIntegrations && <div>
        <p className="set-note">Подключения приложения настраиваются отдельно.</p>
        <Button size="sm" variant="ghost" onClick={onOpenIntegrations}>Открыть интеграции</Button>
      </div>}
    </> : <>
      {tab === 'skills' && skillControls}
      {tab === 'hooks' && hookControls}
      {projection}
    </>}</div>
  </section>
}
