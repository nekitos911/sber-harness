import { useEffect, useId, useState } from 'react'
import type { ReactNode } from 'react'
import { Bot, BookOpen, Cable, ChevronRight, Command, Globe, Puzzle, RefreshCw, Webhook } from 'lucide-react'
import { pluginCatalog, pluginSource } from './pluginCatalog'
import { api, errorText } from '../../api'
import { settingsTimeoutMs } from '../../lib/settingsAutosave'
import { ScrollList } from '../ScrollList'
import { copy } from '../WorktreeMenu'
import { HookSessionPicker } from '../HookActivity'
import { Button } from '../ui'
import type { McpEntry } from './McpAccessTable'
import { mcpCatalogRows, type McpCatalogScope } from '../../lib/mcpPresentation'
import { opsxStages } from '../../lib/opsx'
import { StartupSkillPicker } from './StartupSkillPicker'
import './ExtensionCatalog.css'
import './ExtensionSources.css'

type Scope = { workspaceId?: string; sessionId?: string; cwd?: string; treePath?: string }
type Tab = 'skills' | 'commands' | 'profiles' | 'hooks' | 'mcp' | 'plugins'
type Resource = { kind: 'command' | 'skill'; name: string; file: string }
type HookHandler = { name?: string; disabled?: boolean; fileState?: 'present' | 'missing' }
type SkillInvocationReason = 'disabled' | 'scoped' | 'manual' | 'paths' | 'hidden' | 'delivery'
type Item = { name?: string; file?: string; id?: string; description?: string; source?: string; scope?: string | null; catalogScope?: McpCatalogScope; connectionRef?: string;
  observed?: boolean; enabled?: boolean; available?: boolean; workerAvailable?: boolean;
  userInvocable?: boolean; modelInvocable?: boolean; pathGated?: boolean; invocationReason?: SkillInvocationReason | null;
  shadowed?: Item[]; disabledBy?: Item; handlers?: HookHandler[];
  model?: string; role?: string; approvalMode?: string; tools?: string[]; event?: string; state?: string; extension?: string;
  transport?: string | null; reported?: string; reason?: string | null; roles?: ('tasks' | 'pr')[];
  verified?: { state: 'unknown' | 'ready' | 'unavailable'; checkedAt: number | null } | null }
type Catalog = Record<Exclude<Tab, 'plugins'>, Item[]> & {
  startupSkillChoices?: string[]
  sddStorage: string | null
  openSpecCli: boolean
  system: { name: string; reported: string | null }
}
type Response = { extensions: Catalog; scopeLabel: string; resources: Record<string, Resource | null> }

const categories = [
  { value: 'mcp', label: 'MCP' }, { value: 'skills', label: 'Навыки' },
  { value: 'plugins', label: 'Плагины' }, { value: 'commands', label: 'Команды' },
  { value: 'profiles', label: 'Агенты' }, { value: 'hooks', label: 'Хуки' },
] satisfies { value: Tab; label: string }[]
const icons = { skills: BookOpen, plugins: Puzzle, profiles: Bot, commands: Command, mcp: Cable, hooks: Webhook }
const origins: Record<string, string> = {
  user: 'Глобально', project: 'Проект', configured: 'Настроенная папка',
  agent: 'Профиль CLI', provider: 'Сообщено CLI', 'managed-agent': 'Инструменты агентов',
  'harness-config': 'Настройки Harness', 'harness-imported': 'Импорт из настроек CLI',
}
const reported: Record<string, string> = {
  connected: 'CLI сообщил о подключении', failed: 'CLI сообщил об ошибке',
  disconnected: 'CLI сообщил об отключении', configured: 'CLI сообщил о конфигурации',
}

function searchCategory(query: string): Tab | undefined {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}]+/u)
  if (words.some((word) => word === 'mcp' || word === 'мсп')) return 'mcp'
  if (words.some(word => /^(?:plugin|плагин)/.test(word))) return 'plugins'
  if (words.some((word) => /^(?:hooks?|ху[кч])/.test(word))) return 'hooks'
  if (words.some((word) => /^(?:commands?|команд)/.test(word))) return 'commands'
  if (words.some((word) => /^(?:profiles?|agents?|профил|агент)/.test(word))) return 'profiles'
  if (words.some((word) => /^(?:skills?|навык|opsx|openspec|sdd|спецификац)/.test(word))) return 'skills'
}

function itemSource(item: Item) {
  const plugin = pluginSource(item)
  if (plugin) return 'Плагин · ' + plugin
  const source = item.source && (origins[item.source] ?? item.source)
  const folder = item.scope?.split(/[\\/]/).filter(Boolean).at(-1)
  return [source, folder].filter(Boolean).join(' · ')
}

function itemSearchText(item: Item) {
  return [item.name, item.event, item.description, item.source, itemSource(item), item.file, item.scope, item.reason,
    item.handlers?.map(handler => handler.name).join(' '),
    item.source === 'user' && 'Глобальные настройки', item.model, item.role, item.tools?.join(' '),
    item.shadowed?.map(other => [itemSource(other), other.file].join(' ')).join(' ')].filter(Boolean).join(' ')
}

function hookSummary(entry: Item) {
  const handlers = entry.handlers
  const state = entry.state === 'disabled' ? 'Отключено' : entry.extension ? 'Объявлено расширением' : 'Настроено'
  if (!handlers) return state
  if (!handlers.length) return 'Нет обработчиков с командой'
  const names = handlers.map(h => h.name).filter(Boolean)
  const extra = handlers.length - Math.min(2, names.length)
  const faults = handlers.filter(h => !h.disabled && h.fileState === 'missing').length
  const disabled = handlers.filter(h => h.disabled).length
  return [names.slice(0, 2).join(', '), extra > 0 && (names.length ? '+' + extra : 'Обработчиков ' + extra),
    entry.state === 'disabled' ? state : disabled > 0 && 'Отключено ' + disabled,
    faults > 0 && 'Нет файлов ' + faults].filter(Boolean).join(' · ')
}

function HookDetails({ entry }: { entry: Item }) {
  const off = entry.state === 'disabled'
  return <>
    {entry.handlers?.map((handler, i) => <div key={i} className="hook-handler">
      <code>{handler.name || 'Обработчик ' + (i + 1)}</code>
      <small data-missing={handler.fileState === 'missing' || undefined}>
        {[off || handler.disabled ? 'Отключён' : entry.extension ? 'Объявлен расширением' : 'Настроен',
          handler.fileState === 'present' ? 'Файл найден' : handler.fileState === 'missing' ? 'Файл не найден' : null]
          .filter(Boolean).join(' · ')}
      </small>
    </div>)}
    <small>{off ? ['Отключено', entry.disabledBy && (entry.disabledBy.scope || itemSource(entry.disabledBy))].filter(Boolean).join(' · ')
      : entry.extension ? 'Расширение объявило событие. Запуск не подтверждён.'
      : 'Сверьте имя обработчика с журналом выбранного чата.'}</small>
  </>
}

function skillInvocation(item: Item): { status?: string; detail?: string } {
  const { enabled, reason, invocationReason, pathGated, userInvocable, modelInvocable } = item
  if (enabled === false || invocationReason === 'disabled') return { status: 'Отключён', detail: reason || undefined }
  if (invocationReason === 'scoped') return {
    status: 'По роли или этапу',
    detail: 'Требуется роль или этап, заданные в SKILL.md.' +
      (pathGated ? ' Для автовызова также действуют условия по путям.' : ''),
  }
  if (invocationReason === 'manual') return userInvocable ? {
    status: 'Только вручную',
    detail: 'Можно добавить вручную. Вызов агентом отключён в SKILL.md.',
  } : {
    status: 'Вызов недоступен',
    detail: 'Вызов агентом отключён в SKILL.md. Ручное добавление в этой области недоступно.',
  }
  if (pathGated) return {
    status: 'Условие по путям',
    detail: 'Автовызов зависит от путей. Активность в сессии не проверялась.' +
      (userInvocable === true ? ' Можно добавить вручную.' : ''),
  }
  if (userInvocable === true && modelInvocable === true) return { status: 'Вручную или агентом' }
  if (modelInvocable === true) return {
    status: 'Доступен агенту',
    detail: invocationReason === 'hidden' ? 'Ручной выбор отключён в SKILL.md.' :
      invocationReason === 'delivery' ? 'Ручное добавление недоступно для этой инструкции.' : undefined,
  }
  if (userInvocable === true) return { status: 'Доступен вручную' }
  if (userInvocable === false && modelInvocable === false) return { status: 'Вызов недоступен' }
  return { detail: 'Способы вызова не указаны.' }
}

const empty: Record<Tab, [string, string]> = {
  plugins: ['Нет видимых плагинов', 'Выберите другой профиль или проект и обновите список. Здесь видны плагины, которые добавляют навыки или хуки.'],
  skills: ['Навыков пока нет', 'Создайте подпапку с именем навыка, добавьте в неё SKILL.md и обновите список.'],
  commands: ['Нет пользовательских команд', 'После добавления файла в .gigacode/commands обновите список.'],
  profiles: ['Профили агентов не найдены', 'Добавьте профиль в .gigacode/agents или в папку профилей CLI.'],
  hooks: ['Хуки не найдены', 'Здесь появятся события из настроек GigaCode и выбранных личных расширений.'],
  mcp: ['Серверы MCP не найдены', 'Проверьте настройки подключений выбранного профиля.'],
}

function Procedures({ response, query }: { response: Response; query: string }) {
  const { resources, extensions: catalog } = response
  const steps = opsxStages.map(([key, title]) => {
    const resource = resources[key]
    const command = resource ? (resource.kind === 'command' ? '/' : '') + resource.name : null
    return { key, title, command, file: resource?.file }
  })
  const validation = resources.validate
  const count = steps.filter(step => step.command).length
  return <details className="extension-methods" open={/openspec|opsx|спецификац|sdd/i.test(query) || undefined}>
    <summary>Работа со спецификациями (OPSX) <small>{count ? `Этапы · ${count} из ${steps.length}` : 'Нет процедур'}</small></summary>
    {!count && <p className="set-note">Команды и навыки OpenSpec не найдены. Проверьте выбранный проект и рабочее дерево.</p>}
    <dl>{steps.map(({ key, title, command, file }) => <div key={key}><dt>{title}</dt>
      <dd>{command ? <code title={file}>{command}</code> : 'Не найдено'}</dd>
    </div>)}
      {(validation || catalog.openSpecCli) && <div><dt>Валидация артефактов</dt><dd>
        {validation ? <code title={validation.file}>{validation.kind === 'command' && '/'}{validation.name}</code> : 'OpenSpec CLI'}
      </dd></div>}
      <div><dt>Хранилище SDD</dt><dd className="mono">{catalog.sddStorage ?? 'Авто'}</dd></div></dl>
  </details>
}

export function ExtensionCatalog({ agentId, scope, scopeControls, mcpControls, hookControls, skillControls, startupSkills, skillsDir, category, query = '', policyRevision = '' }: {
  agentId: string
  skillsDir?: string
  scope?: Scope
  scopeControls?: ReactNode
  mcpControls?: (entries: McpEntry[], refresh: () => void, refreshing: boolean) => ReactNode
  hookControls?: ReactNode
  skillControls?: ReactNode
  startupSkills?: { value: string[]; onSave: (value: string[]) => void }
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
  if (tab === 'skills' && startupSkills && !scope) params.set('startupSkills', '1')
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
    if (!agentId) return
    const request = new AbortController()
    const { signal } = request
    setRefreshing(true)
    api<Response>('GET', '/agents/' + encodeURIComponent(agentId) + '/workflow-tools?' + requestQuery, undefined, { signal, timeoutMs: settingsTimeoutMs })
      .then((value) => { if (!signal.aborted) { setSaved({ key: requestKey, value }); setFailure(null) } }, (cause) => {
        if (!signal.aborted) setFailure({ key: requestKey, message: errorText(cause) })
      })
      .finally(() => { if (!signal.aborted) setRefreshing(false) })
    return () => request.abort()
  }, [agentId, requestKey, requestQuery, generation, policyRevision])
  const catalog = response?.extensions
  if (!agentId) return <>{scopeControls}<p className="set-note" role="status">Выберите профиль CLI для каталога инструментов.</p></>
  const overrides = new Map<string, string[]>()
  for (const row of catalog?.mcp ?? []) if (row.catalogScope === 'overridden' && row.name) {
    const sources = overrides.get(row.name) ?? []
    sources.push(row.scope || itemSource(row))
    overrides.set(row.name, sources)
  }
  const agentMcp = mcpCatalogRows(catalog?.mcp ?? []).map(row => ({ ...row, shadowed: overrides.get(row.name) }))
  const plugins = catalog ? pluginCatalog(catalog.skills, catalog.hooks) : []
  const rows = tab === 'plugins' ? [] : catalog?.[tab] ?? []
  const TabIcon = icons[tab]
  const scoped = !!scope?.workspaceId
  const showSource = tab === 'hooks' || scoped || rows.some(pluginSource) || new Set(rows.map(itemSource)).size > 1
  const orchestration = catalog?.skills.find(skill => skill.name === 'harness-orchestration')
  const orchestrationUse = orchestration && skillInvocation(orchestration)
  const refresh = () => setGeneration(value => value + 1)
  const managedMcp = tab === 'mcp' && !!mcpControls && !!catalog
  const results = catalog && <>
      {tab === 'plugins' && plugins.length ? <div className="extension-catalog-list">
        <ScrollList key={requestKey} items={plugins} search={{ label: 'Найти плагин, навык или хук',
          text: p => [p.name, ...p.skills.map(itemSearchText), ...p.hooks.map(itemSearchText)].join(' ') }}
          render={p => <details className="extension-catalog-item" key={p.name}>
            <summary className="extension-catalog-row" data-single>
              <ChevronRight className="extension-catalog-chevron" aria-hidden />
              <span className="extension-catalog-name">{p.name}</span>
              <span className="extension-catalog-description">Навыки · {p.skills.length}　Хуки · {p.hooks.length}</span>
            </summary>
            <div className="extension-catalog-details">
              {p.skills.map(skill => <div key={skill.file ?? skill.name}>
                <strong>{skill.name}</strong> · {skillInvocation(skill).status ?? 'Навык'}
                {skill.description && <p>{skill.description}</p>}
                <small className="mono">{skill.file}</small>
              </div>)}
              {p.hooks.map(hook => <div key={hook.event}><strong>{hook.event}</strong><HookDetails entry={hook} /></div>)}
            </div>
          </details>} />
      </div> : rows.length ? <div className="extension-catalog-list" aria-label={categories.find((category) => category.value === tab)?.label}>
        <ScrollList key={requestKey + tab} items={rows} size={16} search={{ label: 'Поиск по названию или источнику', text: itemSearchText }}
          render={(entry) => {
            const skill = tab === 'skills' ? skillInvocation(entry) : null
            const description = skill ? [skill.status, entry.description].filter(Boolean).join(' · ') :
              tab === 'hooks' ? hookSummary(entry) :
              entry.description || (tab === 'profiles' ? [entry.role, entry.model].filter(Boolean).join(' · ') : entry.reason)
            const showEntrySource = showSource || !!entry.extension || !!entry.shadowed?.length || (!skill && entry.enabled === false)
            return <details className="extension-catalog-item" key={entry.id ?? entry.file ?? (entry.extension ?? entry.source ?? '') + ':' + (entry.name ?? entry.event)}>
              <summary className="extension-catalog-row" data-single={!showEntrySource || undefined}>
                <ChevronRight className="extension-catalog-chevron" aria-hidden />
                <span className="extension-catalog-name">{tab === 'commands' && '/'}{entry.name ?? entry.event}</span>
                <span className="extension-catalog-description">{description}</span>
                {showEntrySource && <small className="extension-catalog-source">
                  {!skill && entry.state !== 'disabled' && entry.enabled === false ? 'Отключено' : itemSource(entry)}
                  {!!entry.shadowed?.length && <span aria-label="Записи ниже по приоритету"> +{entry.shadowed.length}</span>}
                </small>}
              </summary>
              <div className="extension-catalog-details">
                {entry.description && <p>{entry.description}</p>}
                <small>{[itemSource(entry), entry.shadowed?.length && 'Выбран по приоритету'].filter(Boolean).join(' · ')}</small>
                {entry.file && <small className="mono">{entry.file}</small>}
                {entry.shadowed?.map(other => <small key={other.file}>Ниже по приоритету · {itemSource(other)} · <span className="mono">{other.file}</span></small>)}
                {!entry.file && entry.scope && <small className="mono">{entry.scope}</small>}
                {tab === 'profiles' && (entry.model || entry.role || entry.approvalMode || !!entry.tools?.length) &&
                  <small>Заявлено в профиле · {[
                    entry.model && 'модель: ' + entry.model, entry.role && 'роль: ' + entry.role, entry.approvalMode && 'режим: ' + entry.approvalMode,
                    !!entry.tools?.length && 'инструменты: ' + entry.tools.join(', '),
                  ].filter(Boolean).join(' · ')}</small>}
                {tab === 'hooks' && <HookDetails entry={entry} />}
                {entry.observed && <small>Обнаружен при запуске CLI</small>}
                {skill && (skill.status || skill.detail) && <small>{skill.detail ?? skill.status}</small>}
                {!skill && tab !== 'mcp' && entry.reason && <small>{entry.reason}</small>}
                {tab === 'mcp' && <>
                  <small>{[
                    entry.transport && entry.transport.toUpperCase(),
                    entry.roles?.map((role) => role === 'tasks' ? 'Трекер задач' : 'Пулл-реквесты').join(' · '),
                    entry.available !== undefined && (entry.available ? 'Доступен чату по политике' : 'Недоступен чату'),
                    entry.workerAvailable !== undefined && (entry.workerAvailable ? 'Доступен исполнителям' : 'Недоступен исполнителям'),
                  ].filter(Boolean).join(' · ')}</small>
                  {entry.reported && <small>{reported[entry.reported] ?? 'CLI сообщил состояние'}</small>}
                  {entry.verified?.checkedAt && <small>{entry.verified.state === 'ready' ? 'Проверка приложения прошла' : 'Проверка приложения не прошла'} · {new Date(entry.verified.checkedAt).toLocaleString()}</small>}
                  {entry.reason && <small>{entry.reason}</small>}
                </>}
              </div>
            </details>
          }} />
      </div> : <div className="extension-empty" role="status">
        <TabIcon aria-hidden /><strong>{empty[tab][0]}</strong><p>{empty[tab][1]}</p>
        {tab === 'skills' && skillsDir && <>
          <code>{skillsDir}</code>
          <Button size="sm" onClick={() => void copy(skillsDir, 'путь к папке навыков')}>Скопировать путь</Button>
        </>}
      </div>}
      {tab === 'mcp' && <p className="set-note">Harness · встроенный канал диагностики{catalog.system.reported ? ' · ' + (reported[catalog.system.reported] ?? 'CLI сообщил состояние') : ''}</p>}
    </>
  return <section className="settings-section extension-catalog" aria-label="Каталог инструментов">
    {scopeControls && <div className="extension-context" role="group" aria-label="Область применения">
      <span><Globe size={15} aria-hidden />{scoped ? 'Настройки проекта' : 'Настройки агента'} · {agentId}</span>
      {scopeControls}
    </div>}
    <div role="tablist" aria-label="Вид расширения" className="extension-tabs">
      {categories.map(({ value, label }, index) => <button key={value} type="button" role="tab" id={tabsId + value}
        aria-selected={value === tab} aria-controls={tabsId + '-panel'} tabIndex={value === tab ? 0 : -1}
        onClick={() => setTab(value)} onKeyDown={e => {
          const next = e.key === 'ArrowRight' ? (index + 1) % categories.length : e.key === 'ArrowLeft' ? (index + categories.length - 1) % categories.length
            : e.key === 'Home' ? 0 : e.key === 'End' ? categories.length - 1 : -1
          if (next < 0) return
          e.preventDefault(); setTab(categories[next].value); document.getElementById(tabsId + categories[next].value)?.focus()
        }}><TabLabel tab={value} />{label}{catalog && <small className="num">{value === 'mcp' ? agentMcp.length : value === 'plugins' ? plugins.length : catalog[value].length}</small>}</button>)}
    </div>
    <div role="tabpanel" aria-labelledby={tabsId + tab} id={tabsId + '-panel'} aria-busy={refreshing}>
      {error && <p className="field-error" role="alert">{catalog && 'Показан предыдущий список. '}{error}</p>}
      {!catalog && refreshing && <p className="set-note" role="status">Загружаем каталог…</p>}

      {!managedMcp && <div className="extension-catalog-query">
        <strong><TabIcon aria-hidden />{categories.find(c => c.value === tab)?.label}</strong>
        <Button size="sm" icon={<RefreshCw />} onClick={refreshing ? undefined : refresh}
          aria-disabled={refreshing} aria-label="Обновить список">Обновить</Button>
      </div>}
      {tab === 'plugins' && plugins.length > 0 && <p className="set-note">Только просмотр. Здесь видны плагины, которые добавляют навыки или хуки в выбранную область.</p>}
      {tab === 'hooks' && hookControls}
      {tab === 'hooks' && hookControls && <HookSessionPicker agentId={agentId} workspaceId={scope?.workspaceId}
        sessionId={scope?.sessionId} generation={generation} />}
      {tab === 'skills' && !scope && startupSkills && Array.isArray(catalog?.startupSkillChoices) &&
        (catalog.startupSkillChoices.length > 0 || startupSkills.value.length > 0) &&
        <StartupSkillPicker key={agentId} choices={catalog.startupSkillChoices} {...startupSkills} />}
      {(tab === 'skills' || tab === 'commands') && <div className="extension-procedures">
        {tab === 'skills' && (skillControls || (orchestration && <details className="extension-methods">
          <summary>Навык оркестрации Harness <small>{orchestrationUse?.status ?? itemSource(orchestration)}</small></summary>
          <div className="extension-catalog-details">
            <code>{orchestration.name}</code>
            {orchestrationUse?.detail && <small>{orchestrationUse.detail}</small>}
            <small className="mono">{orchestration.file}</small>
          </div>
        </details>))}
        {response && <Procedures response={response} query={query} />}
      </div>}
      {managedMcp && mcpControls ? <>
        {mcpControls(agentMcp, refresh, refreshing)}

      </> : results}
    </div>
  </section>
}

function TabLabel({ tab }: { tab: Tab }) {
  const Icon = icons[tab]
  return <Icon size={14} aria-hidden />
}
