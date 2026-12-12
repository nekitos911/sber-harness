import { useEffect, useId, useRef, useState } from 'react'
import { BookOpen, Check, ChevronDown, LoaderCircle, RefreshCw, Search, TriangleAlert, X } from 'lucide-react'
import { api, errorText } from '../api'
import type { Session } from '../types'
import { activeTabOfView, useActiveCwd, useFeature, useStore } from '../store'
import { loadAgentMeta, useAgentMeta, useOrchestrationSkillAgent } from '../lib/agents'
import { HarnessSkillInstall } from './HarnessSkillInstall'
import { IconButton, Popover } from './ui'

type Stage = NonNullable<NonNullable<Session['nativeWorkflow']>['missingResource']>
const names: Record<Stage, string> = {
  explore: 'Исследование', propose: 'Новая спецификация', continue: 'Следующий артефакт', update: 'Обновление SDD',
  apply: 'Реализация', validate: 'Валидация спецификации', verify: 'Проверка реализации',
}
export { names as workflowStageNames }
type Resource = { kind: 'skill' | 'command'; name: string; file: string; stage?: string }
const operations: Record<string, string> = {
  explore: 'Исследование', propose: 'Предложение', new: 'Новое изменение', continue: 'Следующий артефакт',
  ff: 'Подготовка комплекта', update: 'Обновление', apply: 'Реализация', validate: 'Валидация спецификации', verify: 'Проверка реализации', sync: 'Синхронизация',
  archive: 'Архивация', 'bulk-archive': 'Групповая архивация', onboard: 'Знакомство с OpenSpec',
}
const order = Object.keys(operations)

function Catalog({ catalog }: { catalog: Resource[] }) {
  const [kind, setKind] = useState<Resource['kind'] | null>(null)
  const [search, setSearch] = useState('')
  const listId = useId()
  const group = catalog.filter(r => r.kind === kind)
  const label = (r: Resource) => operations[r.stage ?? ''] || r.name
  const matches = group.filter(r => (r.name + ' ' + label(r)).toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => (order.indexOf(a.stage ?? '') + 1 || 99) - (order.indexOf(b.stage ?? '') + 1 || 99) || a.name.localeCompare(b.name))
  return <div className="spec-catalog">
    <div className="spec-catalog-switches" role="group" aria-label="Каталог OpenSpec">
      {(['command', 'skill'] as const).map(type => {
        const n = catalog.filter(r => r.kind === type).length
        return <button type="button" key={type} disabled={!n} aria-expanded={kind === type} aria-controls={listId}
          onClick={() => { setKind(kind === type ? null : type); setSearch('') }}>
          {type === 'command' ? 'Команды' : 'Навыки'} <span className="num">{n}</span><ChevronDown aria-hidden />
        </button>
      })}
    </div>
    <div id={listId} hidden={!kind} className="spec-catalog-body">
      {group.length > 8 && <label className="spec-catalog-filter">
        <Search aria-hidden /><input type="search" value={search} aria-label="Поиск по названию или назначению"
          placeholder={kind === 'command' ? 'Найти команду' : 'Найти навык'} onChange={event => setSearch(event.currentTarget.value)} />
      </label>}
      {kind && (matches.length ? <ul className="spec-catalog-list" aria-label={kind === 'command' ? 'Команды OpenSpec' : 'Навыки OpenSpec'}>
        {matches.map(r => <li key={r.name}><details>
          <summary><span>{label(r)}</span><code>{kind === 'command' && '/'}{r.name}</code></summary>
          <div className="spec-catalog-source">Файл <code>{r.file}</code></div>
        </details></li>)}
      </ul> : <p className="muted" role="status">Совпадений нет.</p>)}
    </div>
  </div>
}
type Availability = {
  scopeLabel: string
  resources: Record<Stage, Resource | null>
  catalog: Resource[]
  facilities?: { commands: { names: string[] } | null }
}

export function WorkflowTools() {
  const preferred = useOrchestrationSkillAgent()
  const cwd = useActiveCwd()
  const tab = useStore(activeTabOfView)
  const chatId = tab?.startsWith('s:') ? tab.slice(2) : null
  const chatAgent = useStore(s => s.sessions.find(chat => chat.id === chatId && chat.kind === 'chat')?.agent)
  const missing = useStore(s => s.sessions.find(chat => chat.id === chatId)?.nativeWorkflow?.missingResource)
  const agent = useStore(s => chatAgent
    ? s.agents.find(profile => profile.id === chatAgent && profile.launcher === 'gigacode')?.id
    : preferred)
  const connected = useStore(s => s.conn === 'open')
  const canCheck = useFeature('workflow-tools')
  const query = chatId && chatAgent ? 'sessionId=' + encodeURIComponent(chatId) : cwd ? 'cwd=' + encodeURIComponent(cwd) : ''
  return <ScopedWorkflowTools key={JSON.stringify([agent, query, connected])} agent={agent ?? null}
    connected={connected} canCheck={canCheck} query={query} missing={missing} />
}

function ScopedWorkflowTools({ agent, connected, canCheck, query, missing }: {
  agent: string | null; connected: boolean; canCheck: boolean; query: string; missing?: Stage
}) {
  const meta = useAgentMeta(connected ? agent : null)
  const skill = meta?.skills?.['harness-orchestration']
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [result, setResult] = useState<Availability | null>(null)
  const [error, setError] = useState('')
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    if (!connected || !canCheck || !agent) return
    const controller = new AbortController()
    // Discard transient tabs before scanning the selected project's files.
    const timer = window.setTimeout(() => {
      api<Availability>('GET', '/agents/' + encodeURIComponent(agent) + '/workflow-tools?catalog=1&' + query,
        undefined, { signal: controller.signal }).then(value => {
          if (!controller.signal.aborted) setResult(value)
        }, cause => { if (!controller.signal.aborted) setError(errorText(cause)) })
    }, 150)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [agent, connected, canCheck, query, generation])
  const refresh = () => {
    setError(''); setResult(null); setGeneration(n => n + 1)
    if (agent && connected) loadAgentMeta(agent, true)
  }
  const catalog = result?.catalog ?? []
  const reported = result?.facilities?.commands?.names.filter(name => /^\/?(?:opsx|openspec)[:-]/i.test(name)) ?? []
  const stages = Object.keys(names) as Stage[]
  const suffix: Record<Stage, string> = { explore: 'explore', propose: 'propose', continue: 'continue-change', update: 'update-change',
    apply: 'apply-change', validate: 'validate-change', verify: 'verify-change' }
  const found = stages.filter(stage => result?.resources?.[stage]).length
  const loaded = useStore(st => st.loaded)
  const harnessLabel = skill === 'installed' ? 'Harness' : skill === 'missing' ? 'Навык оркестрации не установлен'
    : skill === 'different' ? 'Harness · другая версия' : 'Harness · нет данных'
  const opsxLabel = result ? catalog.length ? found + '/' + stages.length : reported.length ? 'сообщено CLI' : 'не найден'
    : error ? 'ошибка проверки' : canCheck ? 'проверяем…' : 'нет данных'
  const pending = connected && (!loaded || (agent && !skill && !result && canCheck && !error && meta === undefined))
  const common = !connected ? 'Нет связи' : pending ? 'Проверяем…' : !agent ? 'Нужен профиль GigaCode'
    : !skill && !result ? error ? 'Ошибка проверки' : 'Нет данных' : null
  const heading = common ? 'Harness и OPSX' : harnessLabel
  const detail = common ?? 'OPSX ' + opsxLabel
  const description = heading + ' ' + detail
  const warning = connected && (skill === 'missing' || skill === 'different' || result && !catalog.length && !reported.length)
  const specStatus = !canCheck ? 'Нет данных' : error ? 'Ошибка проверки' : !result ? 'Проверяем…'
    : found ? `Доступно ${found} из ${stages.length}` : catalog.length ? 'Нет этапов' : reported.length ? 'По данным CLI' : 'Не найдено'
  return <>
    <button type="button" ref={anchor} className="sb-mcp sb-skills" data-bad={warning || undefined}
      aria-haspopup="dialog" aria-expanded={open} aria-label={'Навыки и команды: ' + description}
      title={description}
      onClick={() => setOpen(v => !v)}>
      {pending ? <LoaderCircle className="spinner" aria-hidden /> : !common && warning ? <TriangleAlert className="sb-service-warning" aria-hidden />
        : !common && skill === 'installed' ? <Check aria-hidden /> : <BookOpen aria-hidden />}
      <span>{heading}</span>{' '}<span className="sb-skills-detail">{detail}</span>
    </button>
    <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} placement="top-start" label="Навыки и команды" className="sb-mcp-pop sb-skills-pop">
      <div className="sb-mcp-head"><strong>Навыки и команды</strong>
        {agent && connected && <IconButton label="Проверить навыки и команды снова" icon={<RefreshCw />} onClick={refresh} />}
        <IconButton label="Закрыть" icon={<X />} onClick={() => { setOpen(false); anchor.current?.focus() }} /></div>
      {!connected ? <p role="status">Нет связи с Harness.</p> : !agent ? <p role="status">В этой области нет профиля GigaCode.</p> : <>
        <HarnessSkillInstall id={agent} />
        <section className="sb-workflow-tools" aria-label="Инструменты OpenSpec">
          <div className="skill-heading">
            <strong>Спецификации OPSX</strong>
            <span className="skill-state" role="status" data-state={error ? 'error' : found === stages.length ? 'installed' : undefined}>
              {specStatus}
            </span>
          </div>
          {!canCheck ? <p className="skill-explanation">Этот сервер не поддерживает проверку OPSX.</p>
            : error ? <details className="skill-error"><summary>Подробности ошибки</summary><p>{error}</p></details>
            : result && <p className="skill-explanation">Команды OPSX помогают описать требования и проверить реализацию по спецификации.</p>}
          {!!catalog.length && <Catalog catalog={catalog} />}
          {result && found < stages.length && <details className="missing-opsx">
            <summary>Каких этапов не хватает ({stages.length - found})</summary>
            {stages.filter(stage => !result.resources[stage]).map(stage => <div key={stage}>
              <span>{names[stage]}</span><code>/opsx-{stage}</code><code>openspec-{suffix[stage]}</code>
            </div>)}
          </details>}
          {missing && result && !result.resources[missing] && <p className="field-warn">Для текущей задачи требуется «{names[missing]}».</p>}
          {reported.length > 0 && <details><summary>Команды, о которых сообщил CLI ({reported.length})</summary>
            <ul className="workflow-catalog">{reported.map(name => <li key={name}><code>/{name.replace(/^\//, '')}</code></li>)}</ul></details>}
          {result?.scopeLabel && <p className="spec-catalog-scope">Область поиска · {result.scopeLabel}</p>}
        </section>
      </>}
    </Popover>
  </>
}
