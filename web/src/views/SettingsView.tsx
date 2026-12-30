import { HarnessSkillInstall } from '../components/HarnessSkillInstall'
import { fetchHint, fetchModes } from '../lib/branchFreshness'
import { approvalOption, questionOptions } from '../components/AgentModes'
import { ModelCatalog } from '../components/settings/ModelCatalog'
import { ModelLoadDot } from '../components/pickers/ModelLoadDot'
import { Row, SaveError, SaveErrors } from '../components/settings/Row'
import { ProjectPath, ProjectPicker } from '../components/settings/ProjectPicker'
import { ProjectDirectory, ProjectPreferences, TerminalSettings } from '../components/settings/ProjectPreferences'
import { settingsProjects } from '../components/settings/projectSettings'
import { useSbPrefs } from '../components/WorkspaceParams'
import { Diagnostics } from '../components/settings/Diagnostics'
import { ScopePicker } from '../components/settings/ScopePicker'
import { ExtensionCatalog } from '../components/settings/ExtensionCatalog'
import type { McpEntry } from '../components/settings/McpAccessTable'
import { ResourcePreferences } from '../components/settings/ResourcePreferences'
import { OrchestrationPreferences } from '../components/settings/OrchestrationPreferences'
import { WorktreeCleanupSettings } from '../components/settings/WorktreeCleanupSettings'
import { SmartFeatureOptions } from '../components/settings/SmartFeatures'
import { matchesSettingSearch } from '../lib/settingsSearch'
import { createPortal } from 'react-dom'
import { Fragment, createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Modal } from '../components/ui/Dialog'
import { ChipsInput } from '../components/ChipsInput'
import { DEFAULT_REWORK } from '../components/board/Rework'
import { FolderPicker } from '../components/FolderPicker'
import { Activity, ArrowDown, ArrowLeft, ArrowUp, Bot, Cable, CircleCheck, Cpu, Folder, GitPullRequest, LoaderCircle, Pencil, PanelsTopLeft, Plus, Search, ShieldCheck, SquareKanban, TriangleAlert, Workflow, X } from 'lucide-react'
import { api, ApiError, errorText, tryApi } from '../api'
import { leaveSettings, openScreen, setState, toast, useFeature, useStore } from '../store'
import { loadWorktrees } from '../ws'
import { AgentStatus } from '../components/AgentConnection'
import { desktopNotifyOn, setDesktopNotify } from '../lib/notify'
import { ago, COLUMNS, plural } from '../lib/format'
import { useActionJob } from '../lib/jobs'
import { FULL_ACCESS, gradeLabel, GRADE_ROLES, GRADES, mainAgent, modeHint, modelRefreshKey, refreshModels, useAgentMeta } from '../lib/agents'
import { catalogModel, pickerModels, singleTeamCandidate, teamModelHint } from '../lib/models'
import { useNow } from '../lib/useNow'
import { isMac, modKey, shortcut } from '../lib/keys'
import type { AgentSettings, BoardColumn, BoardSettings, GitConventions, Grade, ProjectCheckRun, ProjectSettingsSummary, Settings, TaskStatus, Workspace } from '../types'
import { Skeleton } from '../components/bits'
import { RefreshButton } from '../components/ui/RefreshButton'
import { ModelPicker } from '../components/pickers/ModelPicker'
import { McpServers } from '../components/Connections'
import { fetchSettings, flushSettings, settingsTimeoutMs, updateSettings, useSettingsEdits } from '../lib/settingsAutosave'
import '../components/settings/SettingsNavigation.css'
import { withField } from '../lib/settingsQueue'
import { Button, Checkbox, Chip, Disclosure, IconButton, Input, Segmented, Select, SuggestInput, Switch, Textarea } from '../components/ui'

const MAIN = 'gigacode'
// `name` is the store id (StatusBar and lib/pr open «Подключения» by it); `label` is what the nav says
const CATEGORIES = [
  { group: 'Приложение', name: 'Рабочее место', label: 'Рабочее пространство', Icon: PanelsTopLeft },
  { name: 'Ресурсы', label: 'Ресурсы', Icon: Cpu },
  { group: 'Агенты', name: 'Агенты', label: 'GigaCode', Icon: Bot },
  { name: 'Субагенты', label: 'Оркестрация', Icon: Workflow },
  { name: 'MCP', label: 'Инструменты и расширения', Icon: Cable },
  { group: 'Работа', name: 'Проекты', label: 'Проекты', Icon: Folder },
  { name: 'Задачи и Git', label: 'Проекты и Git', Icon: SquareKanban },
  { name: 'tasks-connection', label: 'Интеграции', Icon: GitPullRequest },
  { group: 'Система', name: 'Безопасность', label: 'Безопасность', Icon: ShieldCheck },
  { name: 'Диагностика', label: 'Диагностика', Icon: Activity },
] as const
const VARS = ['{taskUrl}', '{notes}', '{key}', '{title}', '{description}', '{targets}', '{branch}', '{repo}']
const TIMEOUTS = [60, 120, 180, 300]
const SYNC = [{ v: 0, l: 'выключено' }, { v: 60, l: 'каждую минуту' }, { v: 300, l: 'каждые 5 мин' }, { v: 900, l: 'каждые 15 мин' }, { v: 1800, l: 'каждые 30 мин' }]
const CUSTOM = '__custom'

const GIT_TEMPLATES: { key: 'branchTemplate' | 'portBranchTemplate' | 'commitTitleTemplate' | 'prTitleTemplate'; label: string; presets: string[]; hint: string }[] = [
  { key: 'branchTemplate', label: 'Ветка задачи', presets: ['feature/{key}', 'bugfix/{key}', 'hotfix/{key}'], hint: 'Создаётся при «Взять в работу».' },
  { key: 'portBranchTemplate', label: 'Ветка портирования', presets: ['{branch}-{targetSlug}', '{branch}-{target}'], hint: 'Для cherry-pick в дополнительные целевые ветки.' },
  { key: 'commitTitleTemplate', label: 'Заголовок коммита', presets: ['{key} {title}', '{key}: {title}'], hint: 'Подставляется в поле коммита, его можно поправить.' },
  { key: 'prTitleTemplate', label: 'Заголовок PR', presets: ['{key} {title}', '{key}: {title}'], hint: 'Подставляется в диалог PR.' },
]

/** Sample task for template previews. */
const SAMPLE = { key: 'PROJ-1234', title: 'Пример задачи', target: 'release/1.54.0', branch: 'feature/PROJ-1234' }
const slug = (t: string) => { const m = /(\d+)\.(\d+)/.exec(t); return m ? `rel${m[1]}${m[2]}` : t.replace(/[^\w.-]+/g, '-') }
const render = (tpl: string) => tpl
  .replaceAll('{key}', SAMPLE.key).replaceAll('{title}', SAMPLE.title).replaceAll('{branch}', SAMPLE.branch)
  .replaceAll('{targetSlug}', slug(SAMPLE.target)).replaceAll('{target}', SAMPLE.target).replaceAll('{id}', 'T-12')

const FIELD_HINTS: [RegExp, string][] = [
  [/taskPromptTemplate/i, 'command'], [/refreshSec/i, 'sync'],
  [/urlTemplate/i, 'url'], [/^integrations\.tasks\.space$/, 'space'], [/defaultBase/i, 'base'],
]
const textControl = (target: EventTarget | null) => target instanceof HTMLTextAreaElement ||
  (target instanceof HTMLInputElement && ['text', 'number', 'url'].includes(target.type))
const controlLabel = (target: EventTarget | null) => target instanceof Element
  ? target.closest('.set-row')?.querySelector('.set-label > span')?.textContent ||
    target.closest('[aria-label]')?.getAttribute('aria-label') || ''
  : ''

export function SettingsView() {
  const labels = useStore((s) => s.agents)
  const category = useStore((s) => s.settingsCategory)
  const target = useStore(s => s.settingsProject)
  const workspace = useStore(s => target && s.workspaces.find(w => w.id === target.id && w.kind !== 'root'))
  const { projectNames } = useSbPrefs()
  const modelAgent = useStore((s) => s.settingsModelAgent)
  const scroll = useRef<HTMLDivElement>(null)
  const conn = useStore((s) => s.conn)
  const settings = useStore((s) => s.settings)
  const { edits, saving, savedAt } = useSettingsEdits()
  const form = useMemo(() => settings ? edits.reduce(withField, settings) : null, [settings, edits])
  const ready = !!form
  const [loadError, setLoadError] = useState<string | null>(null)
  const [attempt, retry] = useState(0)
  const [recentlySaved, setRecentlySaved] = useState(false)
  const [showFailures, setShowFailures] = useState(false)
  const input = useRef({ text: false, label: '' })
  const errors = edits.filter((edit) => edit.error)
  useEffect(() => { if (!errors.length) setShowFailures(false) }, [errors.length])
  useEffect(() => {
    if (!savedAt || Date.now() - savedAt >= 2400) return
    setRecentlySaved(true)
    const timer = window.setTimeout(() => setRecentlySaved(false), 2400)
    return () => window.clearTimeout(timer)
  }, [savedAt])
  useEffect(() => {
    if (!ready) return
    const target = category === 'pr-connection' ? 'set-pr' : category === 'tasks-connection' ? 'set-tracker' : null
    const heading = target && scroll.current?.querySelector<HTMLElement>('#' + target + ' .disclosure-toggle')
    if (heading) {
      heading.focus({ preventScroll: true })
      heading.scrollIntoView({ block: 'start' })
    } else scroll.current?.scrollTo(0, 0)
  }, [category, ready, target])
  const [query, setQuery] = useState('')
  const [projectFilter, setProjectFilter] = useState('')
  const [gitProject, setGitProject] = useState('')
  const [accessAgent, setAccessAgent] = useState('')
  const q = query.trim().toLowerCase()
  const searchRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || document.querySelector('dialog[open], :popover-open')) return
      if (e.key === 'Escape' && query && e.target instanceof Element && e.target.closest('.settings-view') &&
        (e.target === searchRef.current || !e.target.closest('input, textarea, [contenteditable="true"]'))) {
        e.preventDefault()
        setQuery('')
        searchRef.current?.focus()
        return
      }
      if (!modKey(e) || e.code !== 'KeyF' || e.shiftKey || e.altKey) return
      if (!searchRef.current) return
      e.preventDefault()
      searchRef.current?.focus()
      searchRef.current?.select()
    }
    // on document: before the window, where the page-wide find (App) takes what nobody claimed
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [query])
  const found = useSettingsFilter(scroll, q)
  const nav = useSectionNav(scroll, `${category}|${q}|${!!form}`)

  useEffect(() => {
    if (conn !== 'open') return
    let alive = true
    void fetchSettings().then(
      () => { if (alive) setLoadError(null) },
      (e) => {
        if (alive) setLoadError(e instanceof ApiError && e.status === 404 ? 'Эта версия сервера не поддерживает настройки в интерфейсе.' : errorText(e))
      },
    )
    return () => { alive = false }
  }, [conn, attempt])
  useEffect(() => flushSettings, [])
  useEffect(() => { flushSettings() }, [category, target])

  const retryLoad = <Button size="sm" disabled={conn !== 'open'} onClick={() => { setLoadError(null); retry(n => n + 1) }}>Повторить загрузку</Button>
  if (!form && loadError) return <Shell><div className="empty" role="alert"><h2>Настройки недоступны</h2><p>{loadError}</p>{retryLoad}</div></Shell>
  if (!form) return <Shell><div className="settings"><div className="settings-body"><Skeleton rows={10} label="Загрузка настроек…" /></div></div></Shell>

  const update = (next: Settings, settingLabel?: string) => {
    const { label, text } = input.current
    input.current = { label: '', text: false }
    updateSettings(form, next, settingLabel ?? label, !settingLabel && text)
  }
  const fieldError = (field: string, agent?: string) => errors.find((edit) => (!agent || edit.path[1] === agent) &&
    FIELD_HINTS.find(([pattern]) => pattern.test(edit.path.join('.')))?.[1] === field)?.error
  const main = mainAgent(form)
  const profileAgent = modelAgent && form.agents[modelAgent] ? modelAgent : main
  const giga = form.agents[MAIN] ? MAIN : Object.keys(form.agents).find(id => form.agents[id].launcher === 'gigacode') || ''
  const others = Object.keys(form.agents).filter((id) => id !== giga)
  const page = CATEGORIES.find((c) => c.name === (category === 'pr-connection' ? 'tasks-connection' : category)) ?? CATEGORIES[0]
  const projectName = workspace && (projectNames[workspace.id] || workspace.name)
  const toolOrigin = category === 'MCP' && target?.tool ? target : undefined
  const showCategory = (name: typeof CATEGORIES[number]['name'], id?: string) => {
    setQuery('')
    setState({ settingsCategory: name, settingsProject: id ? { id } : undefined })
  }
  const openProject = (id: string) => {
    setGitProject(id)
    if (q) setProjectFilter('')
    showCategory('Проекты', id)
  }
  const categoryLink = ({ name, label, Icon }: typeof CATEGORIES[number]) => (
    <button type="button" key={name} aria-label={label} aria-current={page.name === name ? 'page' : undefined}
      onClick={() => showCategory(name)}><Icon aria-hidden />{name === 'MCP' ? 'Инструменты' : label}</button>
  )
  const status = saving ? <><LoaderCircle className="spinner" aria-hidden />Сохраняем…</>
    : recentlySaved && !edits.length ? <><CircleCheck className="saved" aria-hidden />Настройки сохранены</> : null
  const failures = errors.length > 0 && <Button size="sm" variant="ghost" className="settings-failures" aria-expanded={showFailures}
    aria-controls="settings-failures" onClick={() => {
      if (!showFailures) scroll.current?.scrollTo(0, 0)
      setShowFailures(!showFailures)
    }}>Не сохранено ({errors.length})</Button>
  return (
    <Shell status={status} failures={failures} category={q ? 'Результаты поиска' : page.label}
      projectName={!q && category === 'Проекты' ? projectName : undefined}>
      <SaveErrors.Provider value={errors}>
        <form className="settings" onSubmit={(e) => { e.preventDefault(); flushSettings() }}
          onChangeCapture={(e) => {
            setRecentlySaved(false)
            input.current = { text: textControl(e.target), label: controlLabel(e.target) }
          }}
          onClickCapture={(e) => {
            setRecentlySaved(false)
            input.current = { text: false, label: controlLabel(e.target) }
          }}
          onBlurCapture={(e) => { if (textControl(e.target)) flushSettings() }}>
          <div className="settings-layout">
            <nav className="settings-nav" aria-label="Разделы настроек">
              <div className="settings-search">
                <Search aria-hidden />
                <input ref={searchRef} className="input" type="search" placeholder="Поиск настроек" aria-label="Поиск настроек" value={query}
                  aria-keyshortcuts={isMac ? 'Meta+F' : 'Control+F'}
                  onChange={(e) => { setQuery(e.target.value); scroll.current?.scrollTo(0, 0) }} onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return
                    if (e.key === 'Enter') { e.preventDefault(); if (q && found) nav.goFirst(q) }
                  }} />
                {query ? <button type="button" className="settings-clear" aria-label="Очистить поиск настроек"
                  onClick={() => { setQuery(''); searchRef.current?.focus() }}><X aria-hidden /></button> : <kbd>{shortcut('F')}</kbd>}
              </div>
              <div className="settings-links" onKeyDown={e => {
                if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
                const buttons = [...e.currentTarget.querySelectorAll('button')]
                const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
                const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1
                  : e.key === 'ArrowDown' ? index + 1 : e.key === 'ArrowUp' ? index - 1 : undefined
                if (next === undefined) return
                e.preventDefault()
                buttons[next]?.focus()
              }}>
              {q && found ? nav.titles.map((t, i) => <SectionLink key={t + i} title={t} current={i === nav.current} onClick={() => nav.go(i)} />)
                : CATEGORIES.map(item => <Fragment key={item.name}>
                  {!q && 'group' in item && <div className="settings-group">{item.group}</div>}
                  {categoryLink(item)}
                </Fragment>)}
              </div>
              <div className="settings-mobile-menu"><Select label="Раздел настроек" value={q ? '' : page.name} display={q ? 'Результаты поиска' : undefined}
                onChange={(name) => { if (name) showCategory(name) }}
                options={CATEGORIES.map(({ name, label, Icon }) => ({ value: name, label, icon: <Icon aria-hidden /> }))} /></div>
            </nav>
            <div ref={scroll} className="settings-body" id="settings-scroll">
              <div className="settings-fields">
              {loadError && <div className="settings-save-error" role="alert"><span>Не удалось обновить настройки. {loadError}</span>{retryLoad}</div>}
              {errors.length > 0 && <div className="settings-errors" id="settings-failures" hidden={!showFailures}>
                {errors.map((edit) => <SaveError key={edit.path.join('.')} edit={edit} showLabel />)}
              </div>}
              <Searching.Provider value={!!q}>
              {q && !found && <div className="empty settings-empty"><h2>Ничего не нашлось</h2><p>Нет настроек со словами «{query.trim()}». Попробуйте другое слово или очистите поиск клавишей Esc.</p></div>}

              {(q || category === 'Рабочее место') && <>
                <InterfaceSection />
                <TerminalSettings form={form} update={update} />
                <ChatsSection form={form} update={update} />
              </>}
              {(q || category === 'Ресурсы') && <ResourcePreferences form={form} update={update} />}
              {(q || category === 'Агенты') && <>
                {giga ? <><BasicSettings form={form} update={update} fieldError={fieldError} main={giga} />
                  <AgentSection id={giga} form={form} update={update} fieldError={fieldError} primary /></>
                  : <p className="settings-section-note">Профиль GigaCode не настроен.</p>}
              </>}
              {(q || category === 'Субагенты') && <>
                {form.orchestration?.smartFeatures && <SmartFeatureOptions value={form.orchestration.smartFeatures}
                  onChange={patch => update({ ...form, orchestration: { ...form.orchestration,
                    smartFeatures: { ...form.orchestration?.smartFeatures, ...patch } } })} />}
                <OrchestrationPreferences form={form} update={update} />
                <RecoverySettings form={form} update={update} />
                <OrchestrationSection form={form} update={update} />
                {!q && modelAgent && !form.agents[modelAgent] && <p className="set-note" role="status">Агент из уведомления больше не настроен.</p>}
                {profileAgent && <AgentProfiles key={profileAgent} id={profileAgent} form={form} update={update}
                  focusModels={!q && category === 'Субагенты' && modelAgent === profileAgent} />}
              </>}
              {!q && toolOrigin && <div className="project-tools-back">
                <Button size="sm" variant="ghost" icon={<ArrowLeft />} onClick={() => showCategory('Проекты', workspace?.id)}>
                  {projectName ? <span>К проекту «<bdi>{projectName}</bdi>»</span> : 'Все проекты'}
                </Button>
              </div>}
              {(q || page.name === 'MCP') && <ExtensionSettings key={toolOrigin?.id} defaultId={giga} query={q} form={form} update={update} openProject={openProject}
                fieldError={fieldError} initial={toolOrigin} />}
              {(q || page.name === 'tasks-connection') && <McpPage form={form} update={update} main={main} fieldError={fieldError} scope="services" onOpenGlobalMcp={() => showCategory('MCP')} />}
              {(q || page.name === 'tasks-connection') && <BoardSection form={form} update={update} />}
              {(q || category === 'Проекты') && (!q && workspace
                ? <ProjectPreferences key={workspace.id} workspace={workspace} form={form} update={update}>
                    {workspace.kind !== 'folder' && <ProjectGitSettings workspace={workspace} form={form} update={update} fieldError={fieldError} />}
                  </ProjectPreferences>
                : <ProjectDirectory open={openProject} filter={q ? undefined : projectFilter} onFilter={setProjectFilter} />)}
              {(q || category === 'Задачи и Git') && <>
                <ProjectGitSettings form={form} update={update} fieldError={fieldError} open={openProject}
                  selectedId={gitProject || workspace?.id} onSelect={setGitProject} />
                <WorktreeCleanupSettings />
              </>}
              {(q || category === 'Безопасность') && <SecuritySection form={form} update={update}
                main={accessAgent && form.agents[accessAgent] ? accessAgent : main} onSelect={setAccessAgent} />}
              {(q || category === 'Диагностика') && <>
                <Diagnostics />
                <section className="settings-section" data-search="mock demo тестовые профили мастер setup">
                  <h2>Профили запуска</h2>
                  {others.map((id) => <Disclosure key={id} className="agent-options" open={q ? true : undefined} summary={profileLabel(id, labels)}>
                    <AgentSection id={id} form={form} update={update} fieldError={fieldError} />
                  </Disclosure>)}
                  <Button size="sm" variant="ghost" className="settings-setup" onClick={() => openScreen('setup')}>Мастер первого запуска</Button>
                </section>
                {form.mcp && <section className="settings-section" data-search="mcp timeout таймаут канал оркестрации">
                  <Advanced id="mcp-timeouts" label="Время ожидания ответа MCP"><McpTimeoutsRows form={form} update={update} /></Advanced>
                </section>}
              </>}
              </Searching.Provider>
              </div>
            </div>
          </div>
        </form>
      </SaveErrors.Provider>
    </Shell>
  )
}

const Searching = createContext(false) // «Поиск настроек» is on: folded parts open, so their rows can match

function SectionLink({ title, current, onClick }: { title: string; current: boolean; onClick: () => void }) {
  return <button type="button" className="settings-nav-sub" aria-current={current ? 'location' : undefined} onClick={onClick}>{title}</button>
}

/** The visible sections (their h2) for the nav, the one at the top of the scroll, and a jump to one. */
function useSectionNav(body: RefObject<HTMLDivElement | null>, key: string) {
  const [titles, setTitles] = useState<string[]>([])
  const [current, setCurrent] = useState(0)
  const heads = () => [...(body.current?.querySelectorAll<HTMLElement>(
    '.settings-fields > .settings-section:not([data-unmatched])') ?? [])].flatMap(section => {
    const heading = section.querySelector<HTMLElement>(':scope > h2, :scope > .diag-header h2')
    return heading ? [heading] : [...section.querySelectorAll<HTMLElement>(
      ':scope > .disclosure:not([data-unmatched]) > .disclosure-head > .disclosure-toggle')]
  })
  // every render: sections come and go with the settings (a handful of nodes; an unchanged list does not re-render)
  useLayoutEffect(() => {
    const next = heads().map((h) => h.textContent ?? '')
    setTitles((t) => (t.join('\n') === next.join('\n') ? t : next))
  })
  useEffect(() => {
    const el = body.current
    if (!el) return
    const on = () => {
      const hs = heads()
      const top = el.getBoundingClientRect().top + 48
      let i = 0
      hs.forEach((h, j) => { if (sectionFor(h).getBoundingClientRect().top <= top) i = j })
      if (el.scrollTop > 0 && hs.length && el.scrollTop + el.clientHeight >= el.scrollHeight - 2) i = hs.length - 1
      setCurrent(i)
    }
    on()
    el.addEventListener('scroll', on, { passive: true })
    return () => el.removeEventListener('scroll', on)
  }, [body, key]) // eslint-disable-line react-hooks/exhaustive-deps
  const go = (i: number) => {
    const heading = heads()[i]
    if (!heading) return
    if (!(heading instanceof HTMLButtonElement)) heading.tabIndex = -1
    heading.focus({ preventScroll: true })
    sectionFor(heading).scrollIntoView({ block: 'start', behavior: document.documentElement.dataset.motion === 'smooth' ? 'smooth' : 'auto' })
  }
  const goFirst = (query: string) => {
    const anchors: Record<string, string> = {
      mcp: '#set-mcp', hooks: '#set-extensions', хуки: '#set-extensions', openspec: '.extension-methods > summary',
      ресурсы: '#set-resources', память: '#set-resources', озу: '#set-resources', ram: '#set-resources',
      opsx: '.extension-methods > summary', разрешения: '#set-access', permissions: '#set-access', права: '#set-access',
    }
    const anchor = anchors[query] && body.current?.querySelector<HTMLElement>(anchors[query])
    if (anchor && !anchor.closest('[data-unmatched]')) {
      anchor.tabIndex = -1
      anchor.focus({ preventScroll: true })
      anchor.scrollIntoView({ block: 'center' })
      return
    }
    const rows = [...(body.current?.querySelectorAll<HTMLElement>('.set-row') ?? [])]
    const row = rows.find(node => !node.closest('[data-unmatched]') && matchesRow(node, query))
    if (row) {
      for (let parent = row.parentElement; parent && parent !== body.current; parent = parent.parentElement) {
        if (parent instanceof HTMLDetailsElement) parent.open = true
      }
      const control = row.matches('button') ? row : row.querySelector<HTMLElement>(
        '.set-control :is(button:enabled, input:enabled, textarea:enabled):not([inert] *)') ?? row.querySelector<HTMLElement>('.set-label > span')
      if (control?.getClientRects().length) {
        if (control.tagName === 'SPAN') control.tabIndex = -1
        control.focus({ preventScroll: true })
        row.scrollIntoView({ block: 'center' })
        return
      }
    }
    const hs = heads()
    const direct = hs.findIndex((heading) => heading.textContent?.toLowerCase().includes(query))
    const alias = hs.findIndex((heading) => heading.closest<HTMLElement>('.settings-section')?.dataset.search?.toLowerCase().includes(query))
    go(Math.max(direct < 0 ? alias : direct, 0))
  }
  return { titles, current, go, goFirst }
}

function sectionFor(heading: HTMLElement) {
  return heading.closest('.disclosure, .settings-section') ?? heading
}

function matchesRow(row: Element, query: string) {
  return matchesSettingSearch([row.getAttribute('data-search'), row.textContent,
    ...Array.from(row.querySelectorAll('.set-control [aria-label]'), control => control.getAttribute('aria-label'))].join(' '), query)
}

/**
 * «Поиск настроек»: rows whose label or hint has the words stay, the rest (and sections, cards, «Расширенные» left
 * empty) are hidden by a data attribute; a section whose title matches keeps all its rows. Whether anything matched.
 */
function useSettingsFilter(body: RefObject<HTMLDivElement | null>, q: string): boolean {
  const [found, setFound] = useState(true)
  useLayoutEffect(() => {
    const el = body.current
    if (!el) return
    el.querySelectorAll('[data-unmatched]').forEach((n) => n.removeAttribute('data-unmatched'))
    if (!q) { setFound(true); return }
    const has = (n: Element | null | undefined) => !!n && matchesSettingSearch(n.textContent ?? '', q)
    const hide = (n: Element) => n.setAttribute('data-unmatched', '')
    let any = false
    for (const sec of el.querySelectorAll('.settings-section')) {
      if (sec.parentElement?.closest('.settings-section')) continue // another agent's section: rows of the outer one
      const head = has(sec.querySelector(':scope > h2, :scope > .diag-header h2, :scope > .connection-row h2, :scope > .connection-copy h2'))
        || Array.from(sec.querySelectorAll(':scope > h3')).some(has)
        || has(sec.querySelector('.agent-connection')) || matchesSettingSearch(sec.getAttribute('data-search') ?? '', q)
        || (sec.id === 'set-connections-services' && matchesSettingSearch('интеграции', q))
        || (sec.id === 'set-chats' && matchesSettingSearch('рабочее пространство', q))
      const rows = [...sec.querySelectorAll('.set-row, .smart-option')]
      const matches = head ? rows : rows.filter(r => matchesRow(r, q) ||
        has(r.closest('.disclosure')?.querySelector(':scope > .disclosure-head > .disclosure-toggle')))
      const hit = head || (rows.length ? matches.length > 0 : has(sec))
      if (!head) for (const r of rows) if (!matches.includes(r) && !r.hasAttribute('data-setting-scope')) hide(r)
      if (hit) any = true; else hide(sec)
    }
    for (const r of el.querySelectorAll('.set-row')) {
      if (r.closest('.settings-section')) continue // rows between sections (MCP timeouts)
      if (has(r)) any = true; else hide(r)
    }
    // boxes left with nothing in them
    for (const box of el.querySelectorAll('.set-rows, .set-card, .settings-adv, .agent-options, .connection-integration')) {
      const rows = box.querySelectorAll('.set-row')
      if (rows.length && [...rows].every((r) => r.closest('[data-unmatched]'))) hide(box)
    }
    setFound(any)
  })
  return found
}

function Shell({ children, status, failures, category, projectName }: {
  children: ReactNode; status?: ReactNode; failures?: ReactNode; category?: string; projectName?: string
}) {
  const back = () => { flushSettings(); leaveSettings() }
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || document.querySelector('dialog[open], :popover-open')) return
      if (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"]')) return
      event.preventDefault()
      back()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])
  return (
    <div className="settings-view">
      <header className="settings-head">
        <button type="button" className="settings-back" onClick={back}><ArrowLeft aria-hidden /><span>Вернуться в приложение</span></button>
        <div className="settings-head-main">
          <h1 className={projectName ? 'project-breadcrumb' : undefined} data-tip={projectName} data-tip-trunc>
            {category && <span>Настройки　/　</span>}
            {projectName ? <><span>{category}　/　</span><bdi>{projectName}</bdi></> : category ?? 'Настройки'}
          </h1>
          <span className="grow" /><span className="settings-status" role="status">{status}</span>
          {failures}
          <button type="button" className="icon-btn" aria-label="Закрыть настройки" title="Закрыть настройки" onClick={back}><X /></button>
        </div>
      </header>
      {children}
    </div>
  )
}

function BasicSettings({ form, update, main }: SectionProps & { main: string }) {
  const searching = useContext(Searching)
  const a = form.agents[main]
  const set = (patch: Partial<AgentSettings>) => update({ ...form, agents: { ...form.agents, [main]: { ...a, ...patch } } })
  if (!a) return null
  return (
    <section className="settings-section settings-basic" id="set-basic" data-search="GigaCode CLI подключение программа файл путь к программе команда запуска вход авторизация версия диагностика">
      <h2>Подключение и модель</h2>
      <div className="set-card">
        <AgentStatus id={main} searching={searching} />
        <div className="set-rows">
          <Row label="Модель для новых чатов" hint="В отдельном чате можно выбрать другую модель.">
            <ModelPicker variant="field" agentId={main} label="Модель по умолчанию" value={a.model} onChange={(m) => set({ model: m })} placement="bottom-start" emptyText="Выбирает GigaCode" />
            <CatalogStatus id={main} />
          </Row>
        </div>
      </div>
    </section>
  )
}

function ExtensionSettings({ defaultId, query, form, update, fieldError, initial, openProject }: SectionProps & {
  defaultId: string; query: string; initial?: { id: string; tool?: 'mcp' | 'hooks' }; openProject: (id: string) => void
}) {
  const workspaces = useStore(s => s.workspaces)
  const agents = useStore(s => s.agents)
  const configured = agents.filter(a => form.agents[a.id])
  const gigaProfiles = configured.filter(a => a.launcher === 'gigacode')
  const profiles = gigaProfiles.length ? gigaProfiles : configured
  const [picked, setPicked] = useState(defaultId)
  const agentId = profiles.find(a => a.id === picked)?.id ?? profiles.find(a => a.id === defaultId)?.id ??
    gigaProfiles[0]?.id ?? profiles.find(a => a.id === form.defaultAgent)?.id ?? ''
  const [selection, setSelection] = useState({ project: initial?.id ?? '', tree: '' })
  const { projectNames } = useSbPrefs()
  const projects = workspaces.filter(w => w.kind !== 'root')
  const project = projects.find(w => w.id === selection.project)
  const workspaceId = project?.id ?? ''
  const trees = useStore(s => s.worktrees[workspaceId])
  const linked = (trees ?? []).filter(tree => !tree.main && !tree.orphan && tree.available !== false)
  const treePath = linked.find(tree => tree.path === selection.tree)?.path
  const selectProject = (id: string) => setSelection({ project: id, tree: '' })
  useEffect(() => {
    if (project?.isGit) void loadWorktrees(project.id)
  }, [project?.id, project?.isGit])
  const policyRevision = useStore(s => JSON.stringify([
    s.settings?.agents[agentId]?.mcpExclude, s.settings?.orchestration?.subagentMcpExclude, s.settings?.agents[agentId]?.userHooks,
  ]))
  const profile = form.agents[agentId]
  const skillFile = useAgentMeta(profile?.launcher === 'gigacode' && !workspaceId ? agentId : null)?.orchestrationSkillPath
  const skillsDir = project ? (treePath || project.path).replace(/[\\/]+$/, '') + '/.gigacode/skills'
    : skillFile?.replace(/[\\/]harness-orchestration[\\/]SKILL\.md$/i, '')
  const startupSkills = !workspaceId && profile?.launcher === 'gigacode' && profile.enabled !== false &&
    form.orchestration?.smartFeatures?.skills !== false && Array.isArray(profile.startupSkills) ? {
      value: profile.startupSkills,
      onSave: (value: string[]) => update({
        ...form, agents: { ...form.agents, [agentId]: { ...profile, startupSkills: value } },
      }, 'Навыки для новых чатов'),
    } : undefined
  if (selection.project && !project) return <div className="git-empty" role="status">Проект недоступен.
    <Button size="sm" onClick={() => selectProject('')}>Открыть общие настройки</Button></div>
  return <section id="set-extensions" className="settings-section" data-search="skills commands agents профили hooks хуки плагины plugins openspec opsx sdd mcp инструменты и расширения доступ к MCP">
    <h2 className="sr-only">Каталог инструментов</h2>
    <ExtensionCatalog agentId={agentId} scope={workspaceId ? { workspaceId, treePath } : undefined} category={query ? undefined : initial?.tool} query={query} policyRevision={policyRevision}
      skillsDir={skillsDir}
      startupSkills={startupSkills}
      skillControls={gigaProfiles.some(a => a.id === agentId) && !workspaceId ? <details className="extension-methods">
        <summary>Навык оркестрации Harness</summary>
        <HarnessSkillInstall id={agentId} />
      </details> : undefined}
      scopeControls={<div className="extension-scope">
      {(profiles.length > 1 || !agentId && profiles.length > 0) &&
        <Select label="Профиль каталога" placeholder="Выберите профиль" value={agentId} onChange={setPicked}
          options={profiles.map(a => ({ value: a.id, label: a.label }))} />}
      {agentId && <ScopePicker label="Проект" value={workspaceId} onChange={selectProject}
        options={[{ value: '', label: 'Глобальные настройки' }, ...projects.map(w => ({ value: w.id,
          label: projectNames[w.id] || w.name, detail: w.path }))]} />}
      {agentId && project?.isGit && <ScopePicker label="Рабочее дерево" value={treePath ?? ''}
        onChange={tree => setSelection({ project: workspaceId, tree })}
        options={[{ value: '', label: 'Основное дерево' }, ...linked.map(tree => ({ value: tree.path,
          label: tree.branch ?? tree.path, detail: tree.path }))]} />}
    </div>}
      mcpControls={(entries, refreshCatalog, refreshing) => <McpPage form={form} update={update} main={agentId} fieldError={fieldError}
        scope="agents" entries={entries} refreshCatalog={refreshCatalog} refreshing={refreshing}
        onOpenGlobalMcp={workspaceId ? () => selectProject('') : undefined} />}
      hookControls={form.agents[agentId]?.launcher === 'gigacode' && <div className="set-rows">
        {project ? <Row label="Хуки проекта" hint={<>Доверие к папке и хуки проекта настраиваются в разделе «Доступ агента».</>}>
          <Button size="sm" onClick={() => openProject(project.id)}>Настройки проекта</Button>
          <Button size="sm" variant="ghost" onClick={() => selectProject('')}>К глобальным настройкам хуков</Button>
        </Row> : <Row label="Хуки GigaCode" hint={<>Изменение действует на все проекты этого профиля в Harness.</>}>
          <Select label="Хуки GigaCode" value={form.agents[agentId].userHooks === false ? 'off' : 'inherit'}
            options={[{ value: 'inherit', label: 'Наследовать' }, { value: 'off', label: 'Отключить в Harness' }]}
            onChange={v => update({ ...form, agents: { ...form.agents, [agentId]: { ...form.agents[agentId], userHooks: v !== 'off' } } })} />
        </Row>}
      </div>} />
  </section>
}

function SecuritySection({ form, update, main: id, onSelect }: Omit<SectionProps, 'fieldError'> & { main: string; onSelect: (id: string) => void }) {
  const accessRules = useFeature('agent-access-rules')
  const [checking, setChecking] = useState(false)
  const labels = useStore(s => s.agents)
  const a = form.agents[id]
  if (!a) return null
  const set = (patch: Partial<AgentSettings>) => update({ ...form, agents: { ...form.agents, [id]: { ...a, ...patch } } })
  return <>
  <section id="set-access" className="settings-section" data-search="permissions approval права безопасность доступ settings.json разрешены запрещены с подтверждением sandbox песочница">
    <h2>Доступ агента</h2>
    <div className="set-rows">
      {Object.keys(form.agents).length > 1 && <Row label="Профиль" scope hint={<>Изменения действуют для этого агента во всех проектах.</>}>
        <Select label="Профиль для настройки доступа" value={id} onChange={onSelect}
          options={Object.keys(form.agents).map(k => ({ value: k, label: profileLabel(k, labels) }))} />
      </Row>}
      {!!a.approvalModes.length && <Row label="Режим подтверждений" search={a.approvalModes.map(m => approvalOption(m, a.approvalModeLabels).label).join(' ')}
        hint={modeHint(a.approvalMode ?? '', a.approvalModeLabels ?? {})} field={['agents', id, 'approvalMode']}>
        <Select compactHints label="Режим подтверждений" value={a.approvalMode ?? ''} onChange={v => set({ approvalMode: v })}
          options={a.approvalModes.map(m => approvalOption(m, a.approvalModeLabels))} />
      </Row>}
      {a.launcher === 'gigacode' && a.autoSandbox !== undefined && a.approvalModes.some(m => FULL_ACCESS.has(m)) && <Row label="Изоляция рабочей папки"
        hint={a.sandboxBroken ? 'Последний запуск CLI сообщил об ошибке песочницы.' : 'В режиме полного доступа GigaCode попробует ограничить изменения рабочей папкой. Доступность зависит от компьютера.'}>
        <Switch label="Песочница для полного доступа" checked={!!a.autoSandbox} onChange={v => set({ autoSandbox: v ? 'workspace' : null })} />
        {a.sandboxBroken && <Button size="sm" busy={checking} onClick={async () => {
          setChecking(true)
          try {
            if (await tryApi('POST', '/agents/' + encodeURIComponent(id) + '/sandbox/recheck') !== undefined) {
              await fetchSettings()
              toast('Песочница будет проверена при следующем запуске', 'ok')
            }
          } finally { setChecking(false) }
        }}>Проверить при следующем запуске</Button>}
      </Row>}
      {a.allowedTools && <AllowedToolsRow key={id} a={a} set={set} />}
    </div>
    {accessRules && a.launcher === 'gigacode' && <ProfileRules key={id} id={id} />}
  </section>
  {(form.orchestration || form.permissions?.allowedToolsByWorkspace) && <section className="settings-section" data-search="безопасность права разрешения">
    <h2>Для всех профилей</h2>
    <div className="set-rows">
      {form.orchestration && <Row label="Когда задавать вопросы" hint={<>Для новых чатов. В открытом чате режим можно поменять отдельно.</>}>
        <Select compactHints label="Когда задавать вопросы" value={form.orchestration.defaultAutonomy ?? 'independent'} options={questionOptions}
          onChange={defaultAutonomy => update({ ...form, orchestration: { ...form.orchestration, defaultAutonomy } })} />
      </Row>}
      {form.permissions?.allowedToolsByWorkspace && <ProjectToolsRow form={form} update={update} />}
    </div>
  </section>}
  </>
}

const ruleLabels = {
  allow: 'Разрешены', ask: 'С подтверждением', deny: 'Запрещены', exclude: 'Исключённые инструменты',
}
type RuleKey = keyof typeof ruleLabels
type AccessRules = { state: 'missing' | 'unreadable' | 'unsupported' } |
  ({ state: 'ok' } & Record<RuleKey, { entries: string[]; hidden: number } | null>)

function ProfileRules({ id }: { id: string }) {
  const [data, setData] = useState<AccessRules>()
  const [revision, refresh] = useState(0)
  useEffect(() => {
    const request = new AbortController()
    setData(undefined)
    api<AccessRules>('GET', `/agents/${encodeURIComponent(id)}/access-rules`, undefined, { signal: request.signal, timeoutMs: settingsTimeoutMs })
      .then(result => { if (!request.signal.aborted) setData(result) },
        () => { if (!request.signal.aborted) setData({ state: 'unreadable' }) })
    return () => request.abort()
  }, [id, revision])
  return <>
    <h3 className="profile-rules-head">Правила из settings.json
      <RefreshButton compact busy={!data} tip="Перечитать правила профиля" onClick={() => refresh(n => n + 1)} />
    </h3>
    <p className="set-note">Только для чтения. На запуск также влияют режим подтверждений, проект и разрешения чата. Аргументы команд скрыты.</p>
    {data?.state === 'ok' ? <div className="set-rows">
      {(Object.keys(ruleLabels) as RuleKey[]).map(key => {
        const list = data[key]
        if (key === 'exclude' && !list) return null
        return <Row key={key} label={ruleLabels[key]} wide={!!list?.entries.length}>
          {!list ? <span className="set-hint">Нет данных в файле</span>
            : !list.entries.length && !list.hidden ? <span className="set-hint">Список пуст</span> : <>
              <div className="chips">{list.entries.map(rule => <Chip key={rule} mono>{rule}</Chip>)}</div>
              {list.hidden > 0 && <span className="set-hint">Нераспознанных или скрытых правил · {list.hidden}</span>}
            </>}
        </Row>
      })}
    </div> : <p className="set-note" role="status" data-feedback={data?.state === 'unreadable' ? 'error' : data ? 'info' : undefined}>{!data ? 'Читаем правила…'
      : data.state === 'missing' ? 'Файл настроек профиля не найден.'
        : data.state === 'unsupported' ? 'Этот профиль не передаёт правила.' : 'Не удалось прочитать правила. Проверьте доступность и формат файла.'}</p>}
  </>
}

function McpPage({ form, update, fieldError, main, scope, entries, refreshCatalog, refreshing, onOpenGlobalMcp }: SectionProps & { main: string; scope: 'all' | 'services' | 'agents'; entries?: McpEntry[]; refreshCatalog?: () => void; refreshing?: boolean; onOpenGlobalMcp?: () => void }) {
  const agentId = main
  const a = form.agents[agentId]
  const o = form.orchestration
  const searching = useContext(Searching)
  const label = useStore((s) => s.agents.find((agent) => agent.id === agentId)?.label) ?? agentId
  return <McpServers scope={scope} agentLabel={label} searching={searching} entries={entries} refreshCatalog={refreshCatalog} refreshing={refreshing}
    onOpenGlobalMcp={onOpenGlobalMcp}
    agents={a ? { off: a.mcpExclude ?? [], set: (list) => update({ ...form, agents: { ...form.agents, [agentId]: { ...a, mcpExclude: list } } }) } : undefined}
    subagents={o ? { off: o.subagentMcpExclude ?? [], set: (list) => update({ ...form, orchestration: { ...o, subagentMcpExclude: list } }) } : undefined}
    tasksEnabled={!!form.integrations?.tasks?.enabled} prEnabled={!!form.integrations?.pr?.active}
    tasks={<TrackerSection form={form} update={update} fieldError={fieldError} />}
    pr={<PrSection form={form} update={update} />} />
}

/** ACP start: the agent waits for every MCP server it is given before it answers session/new; these are the limits. */
function McpTimeoutsRows({ form, update }: Omit<SectionProps, 'fieldError'>) {
  if (form.mcp === undefined) return null
  const mcp = form.mcp
  const set = (patch: Partial<NonNullable<Settings['mcp']>>) => update({ ...form, mcp: { ...mcp, ...patch } })
  const pick = (cur: number | undefined, preset: number[]) =>
    [...new Set([...preset, cur ?? 0])].filter((x) => x > 0).sort((a, b) => a - b)
      .map((x) => ({ value: String(x), label: x >= 60000 ? `${x / 60000} мин` : `${x / 1000} с` }))
  return (
    <div className="set-rows">
      <Row label="Процесс на чат: подъём MCP-сервера" hint="Сколько ждать один MCP-сервер при запуске процесса чата. Не дождавшись, агент работает без него и пишет предупреждение в чат; сессия не падает. Действует на новые сообщения.">
        <Select label="Подъём MCP-сервера на чат" value={String(mcp.acpStartTimeoutMs ?? 30000)} onChange={(v) => set({ acpStartTimeoutMs: Number(v) })}
          options={pick(mcp.acpStartTimeoutMs, [15000, 30000, 60000, 120000])} />
      </Row>
      <Row label="Сервер harness: ожидание инструмента" hint="Сколько CLI ждёт ответа инструмента harness (worker_run ждёт целый прогон субагента). Менять стоит, только если в чате появляется «MCP tool timeout».">
        <Select label="Ожидание инструмента harness" value={String(mcp.harnessTimeoutMs ?? 3600000)} onChange={(v) => set({ harnessTimeoutMs: Number(v) })}
          options={pick(mcp.harnessTimeoutMs, [600000, 1800000, 3600000])} />
      </Row>
    </div>
  )
}

interface SectionProps { form: Settings; update: (s: Settings, label?: string) => void; fieldError: (f: string, agent?: string) => string | undefined }

// ---------- agent (GigaCode first) ----------

function profileLabel(id: string, agents: { id: string; label?: string }[]) {
  const label = agents.find(a => a.id === id)?.label
  return id === 'mock' && label === 'Mock agent (demo)' ? 'Демо-агент (mock)' : label ?? (id === MAIN ? 'GigaCode' : id)
}

function AgentSection({ id, form, update, fieldError, primary }: SectionProps & { id: string; primary?: boolean }) {
  const labels = useStore((s) => s.agents)
  const a = form.agents[id]
  const set = (patch: Partial<AgentSettings>) => update({ ...form, agents: { ...form.agents, [id]: { ...a, ...patch } } })
  const label = profileLabel(id, labels)
  const acpOn = useFeature('acp')
  const reworkOn = useFeature('rework')
  return (
    <section className="settings-section" data-search="Запуск GigaCode Headless ACP таймаут транспорт шаблоны сообщений для задач" id={primary ? 'set-gigacode' : `set-${id}`}>
      {primary && <h2>Новые чаты</h2>}
      {!primary && <div className="set-rows">
        <Row label="Модель по умолчанию" hint="Если модель не указана, её выберет агент.">
          <ModelPicker variant="field" agentId={id} label="Модель по умолчанию" value={a.model} onChange={(m) => set({ model: m })} placement="bottom-start" emptyText="Выбирает агент" />
        </Row>
      </div>}

      <div className="set-rows">
        {a.enabled !== undefined && (
          <Row label="Использовать в новых чатах" hint="Если выключить, агента нельзя будет выбрать для новых чатов и задач.">
            <Switch label={`${label} включён`} checked={a.enabled !== false} onChange={(v) => set({ enabled: v })} />
          </Row>
        )}
        {(primary || a.launcher === 'gigacode') && acpOn && (
          <Row label="Как запускать агента" hint="Отдельный запуск экономит память между сообщениями. Постоянное подключение помогает быстрее начать следующий ответ. Выбор действует только для новых чатов.">
            <Segmented label="Запуск новых чатов" value={a.transport ?? 'headless'} onChange={(v) => set({ transport: v })}
              options={[{ value: 'headless', label: 'На каждое сообщение', hint: 'Headless' }, { value: 'acp', label: 'Держать подключение', hint: 'ACP' }]} />
          </Row>
        )}
        {a.firstEventTimeoutMs != null && a.firstEventTimeoutMs > 0 && (
          <Row label="Ожидание первого ответа" field={['agents', id, 'firstEventTimeoutMs']} hint="Если агент часто не успевает подключить инструменты при запуске, увеличьте время ожидания.">
            <Select label="Ожидание первого ответа" value={String(a.firstEventTimeoutMs)} onChange={(v) => set({ firstEventTimeoutMs: Number(v) })}
              options={[...new Set([...TIMEOUTS.map(s => s * 1000), a.firstEventTimeoutMs])].sort((x, y) => x - y).map(ms => ({
                value: String(ms), label: (ms / 1000).toLocaleString('ru-RU') + ' с' + (TIMEOUTS.includes(ms / 1000) ? '' : ' · значение профиля'),
              }))} />
          </Row>
        )}
      </div>
      {a.startupInstructions !== undefined && <div className="set-rows">
        <Row label="Общие правила для агентов" field={['agents', id, 'startupInstructions']} wide hint="Для новых чатов и исполнителей этого профиля во всех проектах. Укажите, когда применять навыки и инструменты. Не добавляйте пароли и ключи.">
          <Textarea rows={4} maxLength={4096} aria-label="Общие правила для агентов"
            placeholder="Например, перед правкой сверяй правила проекта."
            value={a.startupInstructions} onChange={e => set({ startupInstructions: e.target.value })} />
        </Row>
      </div>}
      <Advanced id={`agent-${id}`} label="Шаблоны сообщений для задач">
      <div className="set-rows">
        <CommandRow id={id} a={a} set={set} error={fieldError('command', id)} />
        {a.freePromptTemplate !== undefined && <Row label="Задача без ссылки на трекер" wide>
          <Textarea mono rows={2} aria-label="Шаблон задачи по описанию" placeholder="{text}{notes}"
            value={effectiveTemplate(a.freePromptTemplate)} onChange={e => set({ freePromptTemplate: e.target.value || null })} />
          <PromptPreview value={effectiveTemplate(a.freePromptTemplate) || '{text}{notes}'} />
        </Row>}
        {primary && reworkOn && <ReworkRow a={a} set={set} />}
      </div>
      </Advanced>
    </section>
  )
}

function AgentProfiles({ id, form, update, focusModels }: { id: string; form: Settings; update: (next: Settings) => void; focusModels: boolean }) {
  const a = form.agents[id]
  const searching = useContext(Searching)
  const set = (patch: Partial<AgentSettings>) => update({ ...form, agents: { ...form.agents, [id]: { ...a, ...patch } } })
  // the live catalogue of /api/state (what the CLI really knows) + the labels of the settings
  const agents = useStore((s) => s.agents)
  const agent = agents.find((x) => x.id === id)
  const live = agent?.models
  const catalog = useMemo(() => pickerModels(live, a.models), [live, a.models])
  const [gradesOpen, setGradesOpen] = useState(focusModels)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (!focusModels) return
    setGradesOpen(true)
    const frame = requestAnimationFrame(() => {
      heading.current?.focus({ preventScroll: true })
      heading.current?.scrollIntoView({ block: 'start' })
    })
    return () => cancelAnimationFrame(frame)
  }, [focusModels])
  const idOf = (m: string | undefined) => m ? catalogModel(m, catalog)?.id ?? m : undefined
  const gone = (m: string | undefined) => catalogModel(m, catalog)?.available === false
  const affected = GRADES.filter((grade) => gone(a.modelGrades[grade] ?? undefined))
  const configured = GRADES.filter(grade => a.modelGrades[grade] || a.modelGradeFallbacks?.[grade]?.length).length
  const teamHint = teamModelHint(a, catalog)
  const candidate = agent?.enabled && !agent.catalog?.running && !agent.catalog?.error && !agent.catalog?.timedOut
    ? singleTeamCandidate(a, catalog) : null
  const removed = affected.length > 0 || gone(a.model ?? undefined)
  const change = agent?.catalog?.change
  const actual = agent?.defaultModel
  const available = catalog.filter((model) => model.available === true)
  const manualAvailable = [a.model, a.modelGrades.default].some((model) => catalogModel(model, catalog)?.available === true)
  const awaiting = actual === null && !manualAvailable && (removed || !!(change?.removed.length || change?.missing?.length))

  return <section className="settings-section">
      <h2>Модели команды</h2>
      <div className="set-rows">
          {Object.keys(form.agents).length > 1 && <Row label="Агент" scope>
            <Select value={id} label="Агент для настройки моделей" onChange={(agentId) => setState({ settingsModelAgent: agentId })}
              options={Object.keys(form.agents).map((agentId) => ({ value: agentId, label: profileLabel(agentId, agents) }))} />
          </Row>}
          <Row label="Уровни моделей" hint={<span>{candidate ? 'Назначение разрешит исполнителям использовать эту модель на базовом уровне.' :
            teamHint && !gradesOpen && !searching ? teamHint : 'Для разных видов работы можно назначить разные модели. Например, одну для разработки, другую для ревью.'}</span>}>
            <div className="auto-value">
              {candidate ? <Button size="sm" onClick={() => set({ modelGrades: { ...a.modelGrades, default: candidate.id },
                allowedGrades: a.allowedGrades.includes('default') ? a.allowedGrades : [...a.allowedGrades, 'default'] })}>
                Назначить {candidate.label || candidate.id}
              </Button> : <span className="auto-text">{configured ? `Назначено ${configured} из ${GRADES.length}` : 'Нет назначений'}</span>}
              {!searching && <Button size="sm" variant="ghost" aria-expanded={gradesOpen} onClick={() => setGradesOpen(!gradesOpen)}>
                {gradesOpen ? 'Скрыть уровни' : 'Показать уровни'}
              </Button>}
            </div>
          </Row>
      </div>
      {(gradesOpen || searching) && (
        <>
          <h3 ref={heading} tabIndex={-1} className="settings-model-heading">Модели · {agent?.label ?? id}</h3>
          {awaiting ? <p className="set-note" role="status">Ожидается выбор модели. {available.length ? 'Выберите доступную модель в списке ниже.' : 'Список доступных моделей пока пуст.'}</p>
            : removed && actual && !manualAvailable ? <p className="set-note" role="status">Для новых чатов сейчас используется {catalogModel(actual, catalog)?.label ?? actual}.</p> : null}
          <div className="set-rows">
            <Row label="Модель для новых чатов" error={gone(a.model ?? undefined) ? 'Назначенная модель недоступна' : undefined}>
              <ModelPicker variant="field" agentId={id} label="Модель для новых чатов" value={a.model}
                onChange={(model) => set({ model })} placement="bottom-start" emptyText={awaiting ? 'Выберите модель' : 'Выбирает агент'} />
            </Row>
          </div>
          <div className="set-rows">
            {GRADES.map((g) => {
              const reserves = a.modelGradeFallbacks?.[g] ?? []
              const save = (ids: string[]) => set({ modelGradeFallbacks: { ...a.modelGradeFallbacks, [g]: ids } })
              const remaining = catalog.filter(m => m.available !== false && m.id !== a.modelGrades[g] && !reserves.includes(m.id))
              return (
              <Row key={g} label={gradeLabel[g]} hint={<span>{GRADE_ROLES[g]}{!a.allowedGrades.includes(g) && ' · Автовыбор отключён'}</span>} error={gone(a.modelGrades[g] ?? undefined) ? 'Модель этого уровня недоступна' : undefined}>
                <ModelPicker grade variant="field" agentId={id} label={`Модель уровня ${gradeLabel[g]}`} value={a.modelGrades[g] ?? null} placement="bottom-start" emptyText={reserves.length ? 'Из резерва' : 'Не назначена'}
                  onChange={(m) => set({ modelGrades: { ...a.modelGrades, [g]: idOf(m ?? undefined) ?? null } })} />
                <details className="grade-reserves"><summary>Резервные модели{reserves.length ? ` (${reserves.length})` : ''}</summary>
                  {reserves.map((model, index) => <div key={model}>
                    <span>{index + 1}. <ModelLoadDot entry={catalogModel(model, catalog)} /> {catalogModel(model, catalog)?.label ?? model}{gone(model) && <small className="field-warn"> · недоступна</small>}</span>
                    <button type="button" className="icon-btn" disabled={!index} aria-label={`Поднять ${model}`}
                      onClick={() => { const next = [...reserves]; next.splice(index - 1, 0, ...next.splice(index, 1)); save(next) }}><ArrowUp /></button>
                    <button type="button" className="icon-btn" aria-label={`Убрать ${model} из резерва`} onClick={() => save(reserves.filter(id => id !== model))}><X /></button>
                  </div>)}
                  {remaining.length > 0 && <Select label={`Добавить резерв для ${gradeLabel[g]}`} placeholder="Добавить модель…" value=""
                    options={remaining.map(m => ({ value: m.id, label: m.label ?? m.id, icon: <ModelLoadDot entry={m} /> }))} onChange={model => save([...reserves, model])} />}
                </details>
              </Row>
            )})}
          </div>
          {teamHint && <p className="set-note" role="status">{teamHint}</p>}
          <Advanced id={`grades-${id}`} label="Ограничения выбора моделей">
            <div className="set-rows">
              <Row wide label="Разрешённые уровни" hint={<span>Снимите флажок, если нужно временно запретить запуск по этому уровню. Модель и резерв сохранятся. Если ограничений нет, оставьте уровни с доступными моделями включёнными.</span>}>
                <div className="allowed-grades" role="group" aria-label="Разрешённые уровни">
                  {GRADES.map(g => <Checkbox key={g} checked={a.allowedGrades.includes(g)}
                    onChange={on => set({ allowedGrades: on ? [...a.allowedGrades, g] : a.allowedGrades.filter(x => x !== g) })}>
                    {gradeLabel[g]}
                    <span className="set-hint">{GRADE_ROLES[g]}</span>
                  </Checkbox>)}
                </div>
              </Row>
            </div>
          </Advanced>
          <ModelCatalog catalog={catalog} settings={a} set={set} refresh={<CatalogStatus id={id} />} />
        </>
      )}
    </section>
}

/**
 * Where the model list comes from, under the model picker. A failed discovery with a list to offer anyway (the config's
 * or the last one) is a calm note — the server tries again within the hour; red only when there is nothing to pick.
 */
function CatalogStatus({ id }: { id: string }) {
  const meta = useAgentMeta(id)
  const agent = useStore((s) => s.agents.find((entry) => entry.id === id))
  const now = useNow()
  const refreshOn = useFeature('models-refresh')
  const refreshing = !!useActionJob(modelRefreshKey(id))
  if (!meta?.resolved.ok) return null
  const c = agent?.catalog ?? meta.catalog
  const hasList = (agent?.models?.length ?? meta.models?.length ?? 0) > 0
  const text = refreshing ? null : c?.running ? <span className="muted">Обновляем список моделей…</span>
    : c?.error ? <details className="agent-catalog-error">
        <summary>{hasList ? 'Показан сохранённый список. Обновить его не удалось.' : 'Не удалось получить список моделей.'}</summary>
        <pre className="agent-diagnostic">{c.error}</pre>
      </details>
      : c?.at ? <span className="muted">Список обновлён {ago(c.at, now)}</span> : null
  if (!text && !refreshOn) return null
  return (
    <div className="status-auth set-hint">
      {text}
      {refreshOn && <RefreshButton busy={refreshing} tip="Обновить список моделей" onClick={() => void refreshModels(id)} />}
    </div>
  )
}

/** Task command: a preset or a custom template with clickable variables; warns when the slash command is unknown. */
const effectiveTemplate = (s?: string | null) => (s ?? '').replace(/^\s*\/full-task(?:-harness)?(?=\s|$)\s*/i, '')
function PromptPreview({ value }: { value: string }) {
  const preview = render(value).replaceAll('{text}', 'Проверь чтение из кэша.').replaceAll('{description}', 'Исправь чтение из кэша.')
    .replaceAll('{notes}', ' Сохрани TTL.').replaceAll('{taskUrl}', 'https://tracker.example/PROJ-1234')
    .replaceAll('{targets}', 'main').replaceAll('{repo}', 'catalog')
  return <details className="settings-template-preview"><summary>Предпросмотр сообщения</summary><pre>{preview}</pre></details>
}

function CommandRow({ id, a, set, error }: { id: string; a: AgentSettings; set: (p: Partial<AgentSettings>) => void; error?: string }) {
  const presets = [...new Set((a.taskPromptPresets ?? []).map(effectiveTemplate).filter(Boolean))]
  const value = effectiveTemplate(a.taskPromptTemplate)
  const meta = useAgentMeta(value || presets.length ? id : null)
  const [custom, setCustom] = useState(!!value && !presets.includes(value))
  const searching = useContext(Searching)
  const area = useRef<HTMLTextAreaElement>(null)
  const known = meta?.seen?.slashCommands ?? []
  const cmd = /^\/([\w-]+)/.exec(value)?.[1]
  const unknown = cmd && known.length > 0 && !known.some((k) => k.replace(/^\//, '') === cmd)

  const insert = (v: string) => {
    const el = area.current
    const at = el ? el.selectionStart : value.length
    set({ taskPromptTemplate: value.slice(0, at) + v + value.slice(at) })
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(at + v.length, at + v.length) })
  }

  return (
    <Disclosure summary="Шаблон задачи" open={searching ? true : undefined} defaultOpen={!!error}>
    <Row label="Первое сообщение агенту" field={['agents', id, 'taskPromptTemplate']} error={error} wide>
      {presets.length > 0 && (
        <Select label="Команда для задачи" mono value={custom ? CUSTOM : value || CUSTOM}
          onChange={(v) => { if (v === CUSTOM) setCustom(true); else { setCustom(false); set({ taskPromptTemplate: v }) } }}
          options={[...presets.map((p) => ({ value: p, label: p.split('\n')[0], text: p })), { value: CUSTOM, label: 'Свой шаблон…', text: 'Свой шаблон' }]} />
      )}
      {(custom || !presets.length) && (
        <>
          <Textarea ref={area} mono rows={3} aria-label="Шаблон сообщения" placeholder="{description}{notes}" value={value} onChange={(e) => set({ taskPromptTemplate: e.target.value || null })} />
          <Disclosure summary="Вставить переменную"><div className="chips">
            {VARS.map((v) => <Chip key={v} mono onClick={() => insert(v)} tip="Вставить в шаблон">{v}</Chip>)}
          </div></Disclosure>
        </>
      )}
      <PromptPreview value={value || '{description}{notes}'} />
      {unknown && <span className="field-warn"><TriangleAlert aria-hidden />Команда /{cmd} не встречалась в сессиях GigaCode.</span>}
    </Row>
    </Disclosure>
  )
}

/** «Разрешённые команды по проектам»: what «Разрешать всегда в этом проекте» saved, per project; × takes one back. */
function ProjectToolsRow({ form, update }: { form: Settings; update: (s: Settings) => void }) {
  const workspaces = useStore((s) => s.workspaces)
  const by = form.permissions?.allowedToolsByWorkspace ?? {}
  const entries = Object.entries(by).filter(([, list]) => list.length)
  const set = (id: string, list: string[]) =>
    update({ ...form, permissions: { ...form.permissions, allowedToolsByWorkspace: { ...by, [id]: list } } })
  return (
    <Row label="Разрешённые команды по проектам" hint={entries.length ? "Действуют во всех чатах выбранного проекта." : "В запросе разрешения выберите «Разрешать всегда в этом проекте»."} wide>
      {entries.length ? (
        <dl className="project-tools">
          {entries.map(([id, list]) => (
            <div key={id} className="project-tools-row">
              <dt>{workspaces.find((w) => w.id === id)?.name ?? id}</dt>
              <dd className="chips">{list.map((t) => <Chip key={t} mono onRemove={() => set(id, list.filter((x) => x !== t))} removeLabel={`Убрать ${t}`}>{t}</Chip>)}</dd>
            </div>
          ))}
        </dl>
      ) : <span className="set-hint">Исключений пока нет.</span>}
    </Row>
  )
}

const QUICK_TOOLS = ['git', 'mvn', 'mvnw', 'gradle', 'gradlew', 'npm', 'npx', 'node', 'java', 'python', 'pytest'].map((c) => `run_shell_command(${c})`)

/** «Разрешённые команды»: tool patterns the CLI may run without asking (--allowed-tools), with quick-add for common ones. */
function AllowedToolsRow({ a, set }: { a: AgentSettings; set: (p: Partial<AgentSettings>) => void }) {
  const list = a.allowedTools ?? []
  const all = list.includes('*') // what «Полный доступ» passes when the sandbox is off
  const missing = QUICK_TOOLS.filter((t) => !list.includes(t))
  return (
    <Row label="Команды без подтверждения" hint={FULL_ACCESS.has(a.approvalMode ?? '') ? 'В режиме полного доступа список не ограничивает агента.' : 'Список действует для всех проектов этого профиля.'} wide>
      <Disclosure className="access-rules" summary={'Изменить список · ' + list.length}>
      {all && <span className="set-line">Шаблон <code>*</code> разрешает все команды. Уберите его, чтобы ограничить список.</span>}
      <ChipsInput label="шаблон" values={list} onChange={(v) => set({ allowedTools: v })} />
      {!all && missing.length > 0 && (
        <div className="chips quick-tools" aria-label="Быстро добавить">
          {missing.map((t) => <Chip key={t} mono onClick={() => set({ allowedTools: [...list, t] })} tip="Добавить">+ {t}</Chip>)}
        </div>
      )}
      </Disclosure>
    </Row>
  )
}


/** «Доработать»: the message the agent gets with the person's notes; presets (the default first) or a custom template. */
function ReworkRow({ a, set }: { a: AgentSettings; set: (p: Partial<AgentSettings>) => void }) {
  const all = useStore((s) => s.settings?.reworkPromptPresets)
  // unset = the server's default; then the presets it sends (per agent, else for all)
  const presets = [...new Set([DEFAULT_REWORK, ...(a.reworkPromptPresets ?? all ?? []).map(effectiveTemplate).filter(Boolean)])]
  const value = effectiveTemplate(a.reworkPromptTemplate) || DEFAULT_REWORK
  const [custom, setCustom] = useState(!presets.includes(value))
  return (
    <Row label="Команда доработки" hint="Сообщение агенту по кнопке «Доработать». {notes}: что поправить, {taskUrl}: ссылка на задачу." wide>
      <Select label="Команда доработки" mono value={custom ? CUSTOM : value}
        onChange={(v) => { if (v === CUSTOM) setCustom(true); else { setCustom(false); set({ reworkPromptTemplate: v === DEFAULT_REWORK ? null : v }) } }}
        options={[...presets.map((p) => ({ value: p, label: p.split('\n')[0], text: p, hint: p === DEFAULT_REWORK ? 'по умолчанию' : undefined })), { value: CUSTOM, label: 'Свой…', text: 'Свой шаблон' }]} />
      {custom && <Textarea mono rows={2} aria-label="Шаблон доработки" placeholder={DEFAULT_REWORK} value={value} onChange={(e) => set({ reworkPromptTemplate: e.target.value || null })} />}
      <PromptPreview value={value} />
    </Row>
  )
}

// ---------- tracker ----------

function TrackerSection({ form, update, fieldError }: SectionProps) {
  const t = form.integrations?.tasks
  const set = (patch: NonNullable<NonNullable<Settings['integrations']>['tasks']>) =>
    update({ ...form, integrations: { ...form.integrations, tasks: { ...t, ...patch } } })
  const refresh = form.tasks.refreshSec
  const spaces = Array.isArray(t?.space) ? t.space : t?.space ? [t.space] : []
  const sample = (t?.urlTemplate ?? '').replaceAll('{key}', `${spaces[0] || 'PROJ'}-1234`)
  return (
    <div>
      <div className="set-rows">
        {t && <>
            <Row label="Импорт задач на доску"><Switch label="Импорт задач из трекера" checked={!!t.enabled} onChange={(v) => set({ enabled: v })} /></Row>
            <Row label="Коды проектов" hint="Укажите код пространства из трекера. Несколько кодов можно ввести через запятую." error={fieldError('space')}>
              <ChipsInput label="пространство" example="Например, PROJ" values={spaces}
                onChange={(v) => { const up = [...new Set(v.map((x) => x.trim().toUpperCase()).filter(Boolean))]; set({ space: up.length === 1 ? up[0] : up }) }} />
            </Row>
        </>}
        <Row label="Обновлять задачи" hint="Синхронизация с трекером обновляет задачи на доске." error={fieldError('sync')}>
          <Select label="Интервал синхронизации" value={String(refresh)} onChange={(v) => update({ ...form, tasks: { ...form.tasks, refreshSec: Number(v) } })}
            options={[...SYNC, ...(SYNC.some((s) => s.v === refresh) ? [] : [{ v: refresh, l: `каждые ${refresh} с` }])].map((s) => ({ value: String(s.v), label: s.l }))} />
        </Row>
      </div>
      <Advanced id="tracker" label="Ссылки и статусы">
      <div className="set-rows">
        {t && (
          <Row label="Ссылка на задачу" hint={sample ? <>Пример: <span className="mono">{sample}</span></> : 'Шаблон с {key}; из него берётся {taskUrl}.'} error={fieldError('url')} wide>
            <Input mono aria-label="Ссылка на задачу" value={t.urlTemplate ?? ''} placeholder="https://tracker.example/unit/{key}" onChange={(e) => set({ urlTemplate: e.target.value })} />
          </Row>
        )}
        {t && <StartTransitionRow value={t.onStartTransition ?? ''} statuses={Object.keys(t.statusMap ?? {})} onChange={(v) => set({ onStartTransition: v || null })} />}
      </div>
      {/* With board columns the mapping lives in «Доска» (columns own their tracker statuses). */}
      {!form.board && t?.statusMap && Object.keys(t.statusMap).length > 0 && (
        <>
          <h3>Статусы трекера → колонки доски</h3>
          <div className="map-table" role="table" aria-label="Соответствие статусов">
            {Object.entries(t.statusMap).map(([ext, col]) => (
              <div key={ext} className="map-row" role="row">
                <span className="mono" role="cell">{ext}</span>
                <span className="map-arrow" aria-hidden>→</span>
                <span role="cell">
                  <Select size="sm" label={`Колонка для статуса ${ext}`} value={col} onChange={(v) => set({ statusMap: { ...t.statusMap, [ext]: v } })}
                    options={COLUMNS.map((c) => ({ value: c.id, label: c.label }))} />
                </span>
              </div>
            ))}
          </div>
        </>
      )}
      </Advanced>
    </div>
  )
}

// ---------- git ----------

function useProjectSettings(workspace?: Workspace, selected?: string) {
  const workspaces = useStore(s => s.workspaces)
  const { projectNames } = useSbPrefs()
  const projects = (workspace ? [workspace] : settingsProjects(workspaces)).map(w => ({
    id: w.id, name: projectNames[w.id] || w.name, cwd: w.path,
  }))
  const [state, setState] = useState<{ project?: ProjectSettingsSummary; error?: string }>({})
  const [revision, retry] = useState(0)
  const current = projects.find(p => p.id === selected) ?? projects[0]
  const id = current?.id
  const cwd = current?.cwd
  useEffect(() => {
    if (!id) return
    const request = new AbortController()
    const { signal } = request
    setState({})
    api<{ projects: ProjectSettingsSummary[] }>('GET', '/projects/settings?workspaceId=' + encodeURIComponent(id), undefined, { signal, timeoutMs: settingsTimeoutMs }).then(
      ({ projects }) => {
        const project = projects.find(p => p.id === id && p.cwd === cwd)
        if (!signal.aborted) setState(project ? { project } : { error: 'Проект больше не доступен.' })
      },
      (error: unknown) => { if (!signal.aborted) setState({ error: errorText(error) }) },
    )
    return () => request.abort()
  }, [revision, id, cwd])
  const project = state.project?.id === id && state.project?.cwd === cwd ? state.project : undefined
  return { projects, project, selected: id, error: state.error, retry: () => retry(n => n + 1) }
}

function ProjectGitSettings({ workspace, open, selectedId, onSelect, ...props }: SectionProps & {
  workspace?: Workspace; open?: (id: string) => void; selectedId?: string; onSelect?: (id: string) => void
}) {
  const { projects, project, selected, error, retry } = useProjectSettings(workspace, selectedId)
  const g = props.form.git
  const branch = project && g.baseByWorkspace?.[project.id]
  const base = project?.base.detected || g.defaultBase || project?.base.effective
  const setBase = (value: string | null) => project && props.update({
    ...props.form, git: { ...g, baseByWorkspace: { ...g.baseByWorkspace, [project.id]: value } },
  })
  return <>
    {!workspace && <GitSection {...props} />}
    <section className="settings-section git-scope" data-search="проект Git репозиторий путь папки и правила проекта базовая ветка проекта команда проверки переопределение последний запуск проверка рабочие деревья хранилище SDD инструкции расширения ревью соглашения шаблоны ветка задачи заголовок описание коммита пулл-реквеста PR разделение коммитов">
      <h2>{workspace ? (workspace.isGit ? 'Git и проверки' : 'Проверки проекта') : 'Для выбранного проекта'}</h2>
      {onSelect && <ProjectPicker projects={projects} selected={selected} onSelect={onSelect} />}
      {open && selected && <div><Button size="sm" onClick={() => open(selected)}>Настройки проекта</Button></div>}
      {projects.length > 0 && error && <div className="git-empty" role="status">
        <div>Не удалось обновить настройки проекта.<details><summary>Подробности</summary>{error}</details></div>
        <Button size="sm" onClick={retry}>Повторить</Button>
      </div>}
      {projects.length > 0 && !project && !error && <div className="git-pending"><Skeleton rows={3} label="Загрузка настроек проекта…" /></div>}
      {project && <>
        <div className="set-rows">
          {project.isGit ? <Row label="Базовая ветка проекта" field={['git', 'baseByWorkspace', project.id]} hint={project.base.detected
            ? `Git определил ветку ${base}. Укажите другую, если задачи нужно начинать от неё.`
            : `Если оставить поле пустым, проект использует общую ветку ${base}.`}>
            <div className="git-edit">
              <Input key={project.id} mono aria-label={`Базовая ветка ${project.name}`} value={branch ?? ''} placeholder={base}
                onChange={e => setBase(e.target.value || null)} />
              {branch && <Button size="sm" variant="ghost" onClick={() => setBase(null)}>Сбросить</Button>}
            </div>
          </Row> : !workspace && <p className="git-folder-note">В этой папке нет репозитория Git. Выбор ветки недоступен.</p>}
          {props.form.checks && <ChecksCard form={props.form} update={props.update} project={project} />}
        </div>
        {project.isGit && g.conventionsByWorkspace && <ProjectConventions key={project.id} id={project.id} form={props.form} update={props.update} />}
        {(project.isGit || project.sddStorage || project.instructions.length > 0 || project.extensions.length > 0 || project.reviewMode) &&
        <Advanced id="project-info" label="Папки и правила проекта">
          <div className="set-rows">
            {project.isGit && <Row label="Репозиторий Git">{project.repository
              ? <ProjectPath path={project.repository} /> : <span className="muted">Адрес не определён</span>}</Row>}
            {project.worktreeRoot && <Row label="Рабочие деревья" hint="Здесь создаются отдельные копии проекта для задач."><ProjectPath path={project.worktreeRoot} /></Row>}
            {project.sddStorage && <Row label="Планы задач" hint="Папка SDD из профиля основного агента."><ProjectPath path={project.sddStorage} /></Row>}
            {project.instructions.length > 0 && <Row label="Инструкции для агента"><span className="mono">{project.instructions.join(', ')}</span></Row>}
            {project.extensions.length > 0 && <Row label="Расширения проекта"><span>{project.extensions.join(', ')}</span></Row>}
            {project.reviewMode && <Row label="Проверка изменений" hint="Задаётся в разделе «Оркестрация».">
              <span>{project.reviewMode === 'harness' ? 'Отдельный агент' : 'Команда задачи'}</span>
            </Row>}
          </div>
        </Advanced>}
      </>}
    </section>
  </>
}

const PROJECT_TEMPLATES = [
  ['branchTemplate', 'Ветка задачи', 'feature/{key}'],
  ['commitTitleTemplate', 'Заголовок коммита', '{key}: {title}'],
  ['commitBodyTemplate', 'Описание коммита', '{summary}'],
  ['prTitleTemplate', 'Заголовок PR', '[{key}] {title}'],
  ['prBodyTemplate', 'Описание PR', '{description}\n\n{summary}'],
] as const

function ProjectConventions({ id, form, update }: { id: string; form: Settings; update: (next: Settings) => void }) {
  const all = form.git.conventionsByWorkspace
  const rules = all?.[id] ?? {}
  const adviceEnabled = form.orchestration?.smartFeatures?.advice !== false
  const set = (patch: GitConventions) => update({ ...form, git: { ...form.git,
    conventionsByWorkspace: { ...all, [id]: { ...rules, ...patch } } } })
  return <>
    <h3>Ветки, коммиты и пулл-реквесты</h3>
    <div className="set-rows">
      <Row label="Правила оформления" hint="В режиме «Авто» Harness сверяет шаблоны проекта и недавние примеры. Если общего стиля нет, действуют общие настройки.">
        <Segmented label="Правила оформления проекта" value={rules.mode ?? 'auto'} onChange={mode => set({ mode })}
          options={[{ value: 'auto', label: 'Авто' }, { value: 'manual', label: 'Вручную' }]} />
      </Row>
      {rules.mode === 'manual' && <>
        <p className="set-note">Заполните только нужные шаблоны. Пустые поля используют общие настройки.</p>
        {PROJECT_TEMPLATES.map(([field, label, example]) => {
          const body = field.endsWith('BodyTemplate')
          const hint = field === 'branchTemplate' ? 'Используйте {key} для номера задачи или {id} для локального номера.'
            : body ? 'Доступны {summary} — результат, {description} — описание задачи, {files} — файлы, {key}, {id}, {title}, {branch} и {target}.'
            : 'Доступны {key} — номер задачи, {id} — локальный номер, {title} — заголовок, {branch} и {target} — ветки.'
          const input = { 'aria-label': label + ' для проекта', value: rules[field] ?? '', placeholder: example,
            onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => set({ [field]: e.target.value || null }) }
          return <Row key={field} label={label} field={['git', 'conventionsByWorkspace', id, field]} hint={hint} wide={body}>
            {body ? <Textarea {...input} rows={2} maxLength={2000} mono /> :
              <Input {...input} maxLength={field === 'branchTemplate' ? 160 : 240} mono />}
          </Row>
        })}
      </>}
      <Row label="Подсказывать, когда разделить коммит" hint={adviceEnabled ? 'При генерации сообщения агент оценит, какие изменения лучше сохранить отдельно. Вы сами выбираете файлы для коммита.' : <>Выключено в разделе «Умные функции»</>}>
        <Switch label="Подсказывать, когда разделить коммит" disabled={!adviceEnabled} checked={adviceEnabled && rules.commitAdvice !== false} onChange={commitAdvice => set({ commitAdvice })} />
      </Row>
    </div>
  </>
}

function GitSection({ form, update, fieldError }: SectionProps) {
  const viaOn = useFeature('git-via-agent')
  const g = form.git
  const set = (patch: Partial<Settings['git']>) => update({ ...form, git: { ...g, ...patch } })
  const checks = form.checks
  return (
    <section className="settings-section git-scope" id="set-git" data-search="глобальные параметры Git шаблоны названия веток ветка портирования коммит push PR проверки попыток исправить автофетч auto fetch origin">
      <h2>Общие правила Git для всех проектов</h2>
      <p className="settings-section-note">Если в проекте заданы свои шаблоны или базовая ветка, они имеют приоритет.</p>
      <div className="set-rows">
        <Row label="Резервная ветка" hint="Используется, если Git не определил базовую ветку и вы не выбрали её в проекте." error={fieldError('base')}>
          <Input mono aria-label="Резервная базовая ветка" value={g.defaultBase ?? ''} onChange={e => set({ defaultBase: e.target.value })} />
        </Row>
        {g.autoFetch != null && <Row label="Автофетч Git" hint={fetchHint}>
          <Select label="Автофетч Git" value={g.autoFetch} options={[...fetchModes]} onChange={autoFetch => set({ autoFetch })} />
        </Row>}
        {viaOn && <Row label="Коммиты, отправка и PR" hint="В обоих режимах работают проверки Git. Агент дополнительно применяет свои навыки и правила GigaCode.">
          <Segmented label="Коммит, push и PR" value={g.via ?? 'agent'} onChange={v => set({ via: v })}
            options={[{ value: 'agent', label: 'Через агента' }, { value: 'harness', label: 'Напрямую' }]} />
        </Row>}
        {checks && <Row label="Попытки исправления" hint="Сколько раз агент может повторить проверку при ошибке. Лимит общий для всех проектов.">
          <Select label="Попытки исправления" value={String(checks.maxRounds)}
            onChange={v => update({ ...form, checks: { ...checks, maxRounds: Number(v) } })}
            options={[1, 2, 3, 4, 5].map(n => ({ value: String(n), label: String(n) }))} />
        </Row>}
      </div>
      <Advanced id="git" label="Названия веток, коммитов и PR">
        <div className="set-rows">
          {GIT_TEMPLATES.map(f => <TemplateRow key={f.key} f={f} value={g[f.key] ?? ''}
            onChange={v => set({ [f.key]: v })} />)}
        </div>
      </Advanced>
    </section>
  )
}

function TemplateRow({ f, value, onChange }: { f: (typeof GIT_TEMPLATES)[number]; value: string; onChange: (v: string) => void }) {
  const [custom, setCustom] = useState(!f.presets.includes(value))
  const port = f.key === 'portBranchTemplate'
  const label = port ? 'Ветка для переноса изменений' : f.label
  return (
    <Row label={label} hint={<>{port ? 'Для переноса изменений в другую целевую ветку.' : f.hint}
      {value && <span className="git-example">Пример <code>{render(value)}</code></span>}</>} field={['git', f.key]}>
      <Select label={label} mono value={custom ? CUSTOM : value || CUSTOM}
        onChange={(v) => { if (v === CUSTOM) setCustom(true); else { setCustom(false); onChange(v) } }}
        options={[...f.presets.map((p) => ({ value: p, label: p, hint: render(p) })), { value: CUSTOM, label: 'Свой шаблон…', text: 'Свой' }]} />
      {custom && <Input mono aria-label={`${label}: свой шаблон`} value={value} placeholder={f.presets[0]} onChange={(e) => onChange(e.target.value)} />}
    </Row>
  )
}

// ---------- PR ----------

function PrSection({ form, update }: Omit<SectionProps, 'fieldError'>) {
  const pr = form.integrations?.pr
  if (!pr) return null
  const lim = pr.limits ?? {}
  return (
    <div className="set-rows">
        <Row label="Создание пулл-реквестов" hint="В режиме «Авто» публикация доступна, когда настроено подключение к репозиторию.">
          <Segmented label="PR-интеграция" value={String(pr.enabled ?? 'auto') as 'auto' | 'true' | 'false'}
            onChange={(v) => update({ ...form, integrations: { ...form.integrations, pr: { ...pr, enabled: v === 'auto' ? 'auto' : v === 'true' } } })}
            options={[
              { value: 'auto', label: 'Авто' },
              { value: 'true', label: 'Вкл' },
              { value: 'false', label: 'Выкл' },
            ]} />
        </Row>
        <Row label="Ваш логин" hint="Для фильтра «Мои». Без логина Harness запросит имя у сервера репозитория. Если сервер не ответит, возьмёт имя пользователя компьютера.">
          <input className="input mono" aria-label="Ваш логин на сервере репозитория" placeholder="Определять автоматически" value={pr.me ?? ''}
            onChange={(e) => update({ ...form, integrations: { ...form.integrations, pr: { ...pr, me: e.target.value || null } } })} />
        </Row>
        <Advanced id="pr-text" label="Ограничения на текст">
          <p className="set-note">Заголовок до {lim.titleBytes ?? 100} байт, описание до {lim.bodyBytes ?? 512} байт. Русская буква занимает 2 байта.</p>
        </Advanced>
    </div>
  )
}

// ---------- orchestration ----------

function OrchestrationSection({ form, update }: Omit<SectionProps, 'fieldError'>) {
  const o = form.orchestration ?? {}
  const mode = o.reviewMode ?? 'builtin'
  return (
    <section className="settings-section" id="set-orchestration" data-search="оркестрация делегирование исполнители ревью ревьюер Native Workflow субагенты глубина план CLI кто проверяет изменения">
      <Advanced id="team-chats" label="Чаты и роли исполнителей">
      <div className="set-rows">
        <Row label="Отдельный чат для каждого исполнителя"
          hint="Вы сможете следить за работой каждого агента и отвечать на вопросы в его чате. Если выключить, помощниками управляет сам агент.">
          <Switch label="Отдельный чат для каждого исполнителя" checked={(o.subagents ?? 'harness') === 'harness'}
            onChange={(v) => update({ ...form, orchestration: { ...o, subagents: v ? 'harness' : 'builtin' } })} />
        </Row>
        {!o.smartFeatures && o.planCheck !== undefined && (
          <Row label="Напоминать о незавершённых шагах" hint="Агент получит одно напоминание, если в плане останутся открытые пункты. Обязательные проверки сохранятся.">
            <Switch label="Напоминать о незавершённых шагах" checked={o.planCheck !== false} onChange={(v) => update({ ...form, orchestration: { ...o, planCheck: v } })} />
          </Row>
        )}

        {o.maxSubagentDepth !== undefined && (
            <Row label="Уровни команды" hint="При одном уровне только координатор назначает исполнителей. При двух исполнители тоже могут привлекать помощников.">
              <Select label="Уровни команды" value={String(o.maxSubagentDepth)} onChange={(v) => update({ ...form, orchestration: { ...o, maxSubagentDepth: Number(v) } })}
                options={[...new Set([1, 2, 3, o.maxSubagentDepth])].sort((a, b) => a - b).map(n => ({ value: String(n), label: String(n) }))} />
            </Row>
        )}
      </div>
      </Advanced>
      <Advanced id="orchestration" label="Кто проверяет изменения">
        <div className="set-rows">
          <Row label="Проверка обычных задач" wide hint="Для задач с обязательными проверками действуют правила проекта. В остальных случаях можно поручить проверку отдельному агенту.">
            <Segmented label="Кто проверяет изменения" value={mode} onChange={(v) => update({ ...form, orchestration: { ...o, reviewMode: v } })}
              options={[{ value: 'builtin', label: 'Команда задачи' }, { value: 'harness', label: 'Отдельный агент' }]} />
          </Row>
        </div>
        {mode === 'harness' && <div className="set-rows"><ReviewRows form={form} update={update} /></div>}
      </Advanced>
    </section>
  )
}

/** Tracker transition on «Взять в работу»: none, a known status, or a custom one. */
function StartTransitionRow({ value, statuses, onChange }: { value: string; statuses: string[]; onChange: (v: string) => void }) {
  const known = [...new Set(statuses)]
  const [custom, setCustom] = useState(!!value && !known.includes(value))
  return (
    <Row label="Переводить при взятии в работу" hint="Статус задачи в трекере, когда агент её берёт. По умолчанию не переводить.">
      <Select label="Переход при взятии в работу" mono value={custom ? CUSTOM : value}
        onChange={(v) => { if (v === CUSTOM) setCustom(true); else { setCustom(false); onChange(v) } }}
        options={[{ value: '', label: 'Не переводить', text: 'Не переводить' }, ...known.map((k) => ({ value: k, label: k })), { value: CUSTOM, label: 'Свой…', text: 'Свой' }]} />
      {custom && <Input mono aria-label="Свой статус" value={value} placeholder="development" onChange={(e) => onChange(e.target.value.trim())} />}
    </Row>
  )
}

const REVIEW_VARS = ['{key}', '{title}', '{description}', '{branch}', '{base}', '{cwd}', '{round}', '{previous}']

/** Harness-run review: which model grade reviews, in which mode, how many rounds, with what prompt. */
function ReviewRows({ form, update }: Omit<SectionProps, 'fieldError'>) {
  const o = form.orchestration ?? {}
  const r = o.review ?? {}
  const set = (patch: Partial<NonNullable<typeof r>>) => update({ ...form, orchestration: { ...o, review: { ...r, ...patch } } })
  const agentId = r.agent ?? mainAgent(form)
  const agent = form.agents[agentId]
  const live = useStore((s) => s.agents.find((x) => x.id === agentId)?.models)
  const catalog = useMemo(() => pickerModels(live, agent?.models), [live, agent?.models])
  const grade = (r.grade ?? 'review') as Grade
  const resolved = agent?.modelGrades[grade]
  const entry = catalogModel(resolved, catalog)
  const area = useRef<HTMLTextAreaElement>(null)
  const tpl = r.promptTemplate ?? ''
  const insert = (v: string) => {
    const at = area.current?.selectionStart ?? tpl.length
    set({ promptTemplate: tpl.slice(0, at) + v + tpl.slice(at) })
  }
  return (
    <>
      <p className="set-note set-row-note">Агент проверит изменения в отдельном чате и отправит замечания исполнителю.</p>
      <Row label="Модель для проверки" hint={resolved ? <>{gradeLabel[grade]} · <span className="mono">{entry?.label ?? resolved}</span>{entry?.available === false && <span className="field-warn"> · модель недоступна, проверку выполнит модель по умолчанию</span>}</> : 'Используется модель по умолчанию.'}>
        <Select label="Уровень модели для проверки" value={grade} onChange={(v) => set({ grade: v })} options={GRADES.map((g) => ({ value: g, label: gradeLabel[g], hint: agent?.modelGrades[g] ?? 'По умолчанию' }))} />
      </Row>
      <Row label="Права при проверке" hint="В режиме «План» агент читает файлы без изменений.">
        <Select label="Права при проверке" value={r.approvalMode ?? 'plan'} onChange={(v) => set({ approvalMode: v })}
          options={(agent?.approvalModes ?? ['plan']).map(m => approvalOption(m, agent?.approvalModeLabels))} />
      </Row>
      <Row label="Сколько раз проверять" hint="Если после последней проверки останутся замечания, вы получите уведомление.">
        <Select label="Максимум раундов" value={String(r.maxRounds ?? 2)} onChange={(v) => set({ maxRounds: Number(v) })} options={[1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: String(n) }))} />
      </Row>
      <Row label="Инструкция для проверки" wide hint="Оставьте поле пустым, чтобы агент сравнил изменения с исходной веткой и оценил важность замечаний.">
        <Textarea ref={area} mono rows={5} aria-label="Инструкция для проверки" value={tpl} onChange={(e) => set({ promptTemplate: e.target.value })} />
        <div className="chips">{REVIEW_VARS.map((v) => <Chip key={v} mono onClick={() => insert(v)} tip="Вставить в инструкцию">{v}</Chip>)}</div>
      </Row>
    </>
  )
}

const SEMANTIC: { value: TaskStatus; label: string }[] = [
  { value: 'backlog', label: 'бэклог' }, { value: 'todo', label: 'к работе' }, { value: 'in_progress', label: 'в работе' },
  { value: 'review', label: 'на проверке' }, { value: 'done', label: 'готово' },
]

/** Board columns of the team workflow and how they talk to the tracker. */
function BoardSection({ form, update }: Omit<SectionProps, 'fieldError'>) {
  const tasks = useStore((s) => s.tasks)
  useEffect(() => { void import('./BoardSection.css') }, [])
  const searching = useContext(Searching)
  const hasError = useContext(SaveErrors).some(edit => edit.path[0] === 'board')
  const [expanded, setExpanded] = useState(false)
  const [filter, setFilter] = useState('')
  const [drag, setDrag] = useState<{ from: TaskStatus; to: TaskStatus } | null>(null)
  const [announcement, announce] = useState('')
  const root = useRef<HTMLElement>(null)
  const b = form.board
  if (!b) return null
  const set = (patch: Partial<BoardSettings>) => update({ ...form, board: { ...b, ...patch } })
  const cols = b.columns
  const setCol = (i: number, patch: Partial<BoardColumn>) => set({ columns: cols.map((c, j) => (j === i ? { ...c, ...patch } : c)) })
  const move = (from: number, to: number) => {
    if (!cols[from] || !cols[to] || from === to) return
    const next = [...cols]
    const [column] = next.splice(from, 1)
    next.splice(to, 0, column)
    set({ columns: next })
    announce(`«${column.label}» теперь на месте ${to + 1} из ${cols.length}`)
    requestAnimationFrame(() => root.current?.querySelector<HTMLButtonElement>(`[data-move="${column.status}"]`)?.focus())
  }
  const known = [...new Set([...tasks.map((t) => t.externalStatus).filter((x): x is string => !!x), ...cols.flatMap((c) => c.trackerStatuses), ...Object.keys(form.integrations?.tasks?.statusMap ?? {})])].sort()
  const reviewCol = cols.find((c) => c.status === 'review')
  const free = SEMANTIC.filter((s) => !cols.some((c) => c.status === s.value))
  const assign = (external: string, value: string) => set({ columns: cols.map((col) => ({ ...col,
    trackerStatuses: col.status === value ? [...new Set([...col.trackerStatuses, external])] : col.trackerStatuses.filter((status) => status !== external),
  })) })
  const names: Record<string, string> = {
    created: 'Создана', new: 'Новая', open: 'Открыта', todo: 'К работе', development: 'Разработка',
    to_code_review: 'Ожидает проверки кода', code_review: 'Проверка кода', qa: 'Тестирование', discover_issue: 'Выявление проблемы',
    ready_for_ift: 'Готова к ИФТ', ift: 'ИФТ', ready_for_uat: 'Готова к приёмочному тестированию',
    done: 'Готово', closed: 'Закрыта', cancelled: 'Отменена', canceled: 'Отменена', resolved: 'Решена',
  }
  const rules = known.map(external => {
    const name = Object.hasOwn(names, external) ? names[external] : external.replaceAll('_', ' ')
    const assigned = cols.filter(c => c.trackerStatuses.includes(external))
    const fallback = form.integrations?.tasks?.statusMap?.[external]
    const fallbackLabel = cols.find(c => c.status === fallback)?.label || SEMANTIC.find(item => item.value === fallback)?.label
    return { external, name, assigned, fallbackLabel }
  })
  const visible = rules.filter(r => searching || matchesSettingSearch(
    [r.name, r.external, r.assigned[0]?.label || r.fallbackLabel, !r.assigned.length && 'авто по правилам интеграции'].filter(Boolean).join(' '), filter))
  const groups = [...cols.map(c => ({ id: c.status, label: c.label || c.status })), { id: '', label: 'По правилам интеграции' }]
  return (
    <section ref={root} className="settings-section" id="set-board" data-search={`доска канбан колонки порядок название статусы трекера по колонкам соответствие сопоставление перенос карточек синхронизация с трекером mapping statusMap ${cols.map(c => c.label).join(' ')}`}>
      <Disclosure className="board-editor" summary="Колонки и правила доски" open={searching || hasError ? true : undefined}>
      <p className="set-note">Перетащите строку за ручку или выберите ручку и нажмите ↑ или ↓.</p>
      <span className="sr-only" role="status">{announcement}</span>
      <div className="be-columns" role="list" aria-label="Колонки доски">
        <div className="be-head" aria-hidden="true"><span>Название на доске</span><span>Статус задачи</span></div>
        {cols.map((c, i) => (
          <div key={c.status} className="be-column" role="listitem" data-source={drag?.from === c.status || undefined}
            data-drop={drag && drag.from !== c.status && drag.to === c.status ? (cols.findIndex(col => col.status === drag.from) < i ? 'after' : 'before') : undefined}
            onDragOver={e => {
              if (!drag) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
              if (drag.to !== c.status) setDrag({ ...drag, to: c.status })
            }}
            onDrop={e => {
              if (!drag) return
              e.preventDefault()
              move(cols.findIndex(col => col.status === drag.from), i)
              setDrag(null)
            }}>
            <button type="button" className="icon-btn be-grip" draggable={cols.length > 1} disabled={cols.length === 1}
              data-move={c.status} aria-label={`Переместить колонку «${c.label}», ${i + 1} из ${cols.length}`}
              aria-keyshortcuts="ArrowUp ArrowDown" data-tip="Перетащите или нажмите ↑ / ↓"
              onDragStart={e => {
                e.dataTransfer.setData('application/x-board-column', c.status)
                e.dataTransfer.effectAllowed = 'move'
                e.dataTransfer.setDragImage(e.currentTarget.parentElement!, 14, 18)
                setDrag({ from: c.status, to: c.status })
              }}
              onDragEnd={() => setDrag(null)}
              onKeyDown={e => {
                if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
                e.preventDefault()
                e.stopPropagation()
                move(i, i + (e.key === 'ArrowUp' ? -1 : 1))
              }}><span aria-hidden /></button>
            <Input aria-label={`Название колонки ${i + 1}`} value={c.label} placeholder="Введите название" invalid={!c.label.trim()} onChange={(e) => setCol(i, { label: e.target.value })} />
            <Select size="sm" label={`Статус колонки «${c.label}»`} value={c.status} onChange={(v) => setCol(i, { status: v as TaskStatus })}
              options={SEMANTIC.filter((s) => s.value === c.status || !cols.some((x) => x.status === s.value)).map((s) => ({ value: s.value, label: s.label }))} />
            <div className="be-tools">
              <IconButton size="sm" label={`Выше · ${c.label}`} icon={<ArrowUp />} disabled={!i} onClick={() => move(i, i - 1)} />
              <IconButton size="sm" label={`Ниже · ${c.label}`} icon={<ArrowDown />} disabled={i === cols.length - 1} onClick={() => move(i, i + 1)} />
              <IconButton size="sm" label={`Убрать колонку «${c.label}»`} icon={<X />} disabled={cols.length <= 1} onClick={() => set({ columns: cols.filter(col => col !== c) })} />
            </div>
          </div>
        ))}
      </div>
      {free.length > 0 && (
        <Button size="sm" variant="ghost" icon={<Plus />} onClick={() => {
          const { value, label } = free[0]
          set({ columns: [...cols, { status: value, label: label[0].toUpperCase() + label.slice(1), trackerStatuses: [] }] })
          requestAnimationFrame(() => root.current?.querySelector<HTMLInputElement>('.be-column:last-child input')?.select())
        }}>Добавить колонку</Button>
      )}
      <Disclosure className="be-mapping" open={expanded || searching} onToggle={setExpanded}
        summary={<><strong>Статусы трекера по колонкам</strong><span className="muted num">{known.length}</span></>}>
        <p className="set-note">При загрузке задачи её статус в трекере определяет колонку. Здесь можно выбрать другую. Статус в самом трекере при этом не меняется.</p>
        {!known.length ? <p className="set-note">Статусы появятся после загрузки задач из трекера.</p> : <>
          {!searching && <div className="be-filter">
            <div className="search"><Search aria-hidden /><Input type="search" aria-label="Фильтр статусов и колонок"
              placeholder="Статус или колонка" value={filter} onChange={e => setFilter(e.target.value)} /></div>
            <span className="muted num" role="status">{filter.trim() ? `Найдено ${visible.length} из ${known.length}` : `По правилам интеграции · ${rules.filter(r => !r.assigned.length).length}`}</span>
          </div>}
          <div className="be-rules">
            {!visible.length && <Button size="sm" variant="ghost" onClick={() => setFilter('')}>Сбросить фильтр</Button>}
            {groups.map(group => {
              const rows = visible.filter(rule => (rule.assigned[0]?.status ?? '') === group.id)
              if (!rows.length) return null
              return <div key={group.id} className="be-group">
                <h3>{group.label}</h3>
                {rows.map(({ external, name, assigned, fallbackLabel }) => {
                  const legacy = assigned.length > 1
                  return <div key={external} data-rule={external}>
                    <Row label={name} hint={<>{name !== external && <code>{external}</code>}
                      {legacy && <span> Несколько правил. Действует первая колонка «{assigned[0].label}».</span>}</>}>
                      <Select size="sm" label={`Колонка для статуса ${external}`} value={legacy ? '__legacy' : assigned[0]?.status ?? ''}
                        onChange={value => {
                          if (value === '__legacy') return
                          assign(external, value)
                          requestAnimationFrame(() => {
                            const target = root.current?.querySelector<HTMLButtonElement>(`[data-rule="${CSS.escape(external)}"] button`)
                            if (target) target.focus()
                            else root.current?.querySelector<HTMLInputElement>('.be-filter input')?.focus()
                          })
                        }} options={[
                          ...(legacy ? [{ value: '__legacy', label: `Первая · ${assigned[0].label}` }] : []),
                          { value: '', label: fallbackLabel ? `Авто · ${fallbackLabel}` : 'По правилу интеграции' },
                          ...cols.map(col => ({ value: col.status, label: col.label || col.status })),
                        ]} />
                    </Row>
                  </div>
                })}
              </div>
            })}
          </div>
        </>}
      </Disclosure>
      <Advanced id="board" label="Перенос карточек и синхронизация с трекером">
      <div className="set-rows">
        <Row label="Когда агент закончил" hint={reviewCol ? 'Выберите, куда попадёт карточка после успешного завершения работы.' : 'Чтобы видеть задачи на проверке, добавьте колонку со статусом «на проверке».'}>
          <Segmented label="Когда агент закончил" value={b.onWorkerDone ?? 'stay'} onChange={(v) => set({ onWorkerDone: v })}
            options={[{ value: 'stay' as const, label: 'Оставить в колонке' }, ...(reviewCol || b.onWorkerDone === 'review' ? [{ value: 'review' as const, label: reviewCol ? `Перенести в «${reviewCol.label}»` : 'На проверку (колонка скрыта)' }] : [])]} />
        </Row>
        <Row label="Двигать задачу в трекере" hint="При переносе карточки или начале работы агентом приложение попробует изменить статус задачи в трекере.">
          <Switch label="Двигать задачу в трекере при переносе карточки" checked={!!b.moveSyncsTracker} onChange={(v) => set({ moveSyncsTracker: v })} />
        </Row>
        {b.moveSyncsTracker && cols.map(c => <Row key={c.status} label={`Переход в «${c.label}»`} hint="Оставьте поле пустым для автоматического выбора.">
          <SuggestInput mono label={`Переход для «${c.label}»`} placeholder="ID перехода" value={b.columnTransitions?.[c.status] ?? ''}
            suggestions={c.trackerStatuses} onChange={v => set({ columnTransitions: { ...b.columnTransitions, [c.status]: v } })} />
        </Row>)}
      </div>
      </Advanced>
      </Disclosure>
    </section>
  )
}

/** Explicit path, or «Авто: <the detected projects folder>»; changed with the folder picker. */
function ProjectsFolder({ value, onChange }: { value: string | null; onChange: (v: string | null) => void }) {
  const auto = useStore((s) => s.workspaces.find((w) => w.kind === 'root')?.path ?? null)
  const [picking, setPicking] = useState(false)
  return (
    <div className="projects-path">
      <Folder aria-hidden />
      {value
        ? <span className="auto-text mono">{value}</span>
        : <span className="auto-text"><span className="muted">Авто: </span><span className="mono">{auto ?? 'Выберите папку или добавьте два проекта'}</span></span>}
      <Button size="sm" variant="ghost" icon={<Pencil />} onClick={() => setPicking(true)}>Изменить</Button>
      {value && <Button size="sm" variant="ghost" onClick={() => onChange(null)}>Определять автоматически</Button>}
      {picking && <FolderPicker title="Папка с проектами" initial={value ?? auto} onClose={() => setPicking(false)} onPick={(p) => { setPicking(false); onChange(p) }} />}
    </div>
  )
}

/** «Чаты»: where projects live, how long chats stay, what happens after an interruption. */
function ChatsSection({ form, update }: Omit<SectionProps, 'fieldError'>) {
  const foldersOn = useFeature('folders')
  const labels = useStore(s => s.agents)
  const queueFollowups = useStore(s => s.queueFollowups === true)
  const [purge, setPurge] = useState<number | null>(null)
  const purgeDays = form.sessions?.purgeArchivedDays ?? 0
  const savePurge = (days: number) => update({ ...form, sessions: { ...form.sessions, purgeArchivedDays: days } })
  return (
    <section className="settings-section" id="set-chats">
      <h2>Папки и чаты</h2>
      <div className="set-rows">
        <Row label="Агент по умолчанию" hint="Профиль для новых чатов. У открытых чатов агент останется прежним.">
          <Select label="Профиль новых чатов" value={form.defaultAgent} onChange={v => update({ ...form, defaultAgent: v })}
            options={Object.keys(form.agents).filter(k => form.agents[k].enabled !== false || k === form.defaultAgent)
              .map(k => ({ value: k, label: profileLabel(k, labels) }))} />
        </Row>
        <Row label="Сообщения во время ответа" hint="«Сразу» передаёт уточнение при первой возможности, не прерывая агента. «После ответа» оставляет его в очереди этого чата. Ctrl+Enter отправляет разово другим способом.">
          <Segmented label="Сообщения во время ответа" value={queueFollowups ? 'queue' : 'steer'}
            options={[{ value: 'steer', label: 'Сразу' }, { value: 'queue', label: 'После ответа' }]}
            onChange={mode => setState({ queueFollowups: mode === 'queue' })} />
        </Row>
        {foldersOn && form.workspaces !== undefined && (
          <Row wide label="Общая папка" search="папка проектов корневая директория микросервисы" hint={<>Отсюда начинаются общие чаты для работы с несколькими проектами.</>}>
            <ProjectsFolder value={form.workspaces?.root ?? null} onChange={(root) => update({ ...form, workspaces: { ...form.workspaces, root } })} />
          </Row>
        )}
        {(form.orchestration?.showFinishedSubagents !== undefined || form.orchestration?.subagentRetention !== undefined) && (
          <Row label="Показывать завершённых исполнителей" search="автоматически закрывать скрывать чаты автозакрытие"
            hint={(form.orchestration.showFinishedSubagents ?? form.orchestration.subagentRetention === 'keep')
              ? <>Автозакрытие выключено. Чаты исполнителей остаются в боковой панели.</>
              : <>Автозакрытие скрывает временный чат через 2 минуты после успешного отчёта или приёмки шага. История сохраняется. Для отдельного чата нажмите «Оставить».</>}>
            <Switch label="Показывать завершённых исполнителей" checked={form.orchestration.showFinishedSubagents ?? (form.orchestration.subagentRetention === 'keep')}
              onChange={(v) => update({ ...form, orchestration: { ...form.orchestration, showFinishedSubagents: v } })} />
          </Row>
        )}
      </div>
      {form.sessions !== undefined && <Advanced id="chat-retention" label="Хранение истории чатов">
        <div className="set-rows">
          <Row label="Архивировать неактивные чаты через" hint="Вернуть чат из архива можно на экране «Агенты».">
            <Select label="Автоархив неактивных чатов" value={!form.sessions.autoArchiveDays ? 'off' : String(form.sessions.autoArchiveDays)}
              onChange={(v) => update({ ...form, sessions: { ...form.sessions, autoArchiveDays: v === 'off' ? 0 : Number(v) } })}
              options={[{ value: 'off', label: 'выкл' }, { value: '1', label: '1 день' }, { value: '3', label: '3 дня' }, { value: '5', label: '5 дней' }, { value: '7', label: '7 дней' }, { value: '30', label: '30 дней' }]} />
          </Row>
          <Row label="Удалять архив через" hint="Чаты в архиве дольше этого удаляются вместе с историей и логами. Закреплённые и привязанные к незакрытой задаче остаются.">
            <Select label="Удалять архив через" value={!(form.sessions.purgeArchivedDays ?? 0) ? 'off' : String(form.sessions.purgeArchivedDays ?? 0)}
              onChange={(v) => {
                const days = v === 'off' ? 0 : Number(v)
                if (days && (!purgeDays || days < purgeDays)) setPurge(days)
                else savePurge(days)
              }}
              options={[{ value: 'off', label: 'никогда' }, { value: '7', label: '7 дней' }, { value: '30', label: '30 дней' }, { value: '90', label: '90 дней' }]} />
          </Row>
        </div>
      </Advanced>}
      {purge !== null && createPortal(<Modal title="Удалять архивные чаты раньше?" submitLabel="Подтвердить удаление" danger
        onClose={() => setPurge(null)} onSubmit={() => { savePurge(purge); setPurge(null) }}>
        <p>Архивные чаты старше {plural(purge, 'дня', 'дней', 'дней')} будут удалены вместе с историей и логами. Восстановить их нельзя.</p>
      </Modal>, document.body)}

    </section>
  )
}

/** «Интерфейс»: kept in this browser, saved at once (no «Сохранить»). */
function RecoverySettings({ form, update }: Omit<SectionProps, 'fieldError'>) {
  return <section className="settings-section" data-search="восстановление recovery таймаут timeout зависание тишина повторные попытки и уведомления">
    <h2>Восстановление</h2>
    <div className="set-rows">
        {form.recovery !== undefined && (
          <Row label="Продолжать работу после сбоя" hint="После перезапуска агент вернётся к задаче. Если неизвестно, успел ли он записать изменения, приложение попросит подтверждение.">
            <Switch label="Продолжать работу после сбоя" checked={!!form.recovery.autoResume} onChange={(v) => update({ ...form, recovery: { ...form.recovery, autoResume: v } })} />
          </Row>
        )}
    </div>
      <Advanced id="recovery" label="Повторные попытки и уведомления">
      <div className="set-rows">
        {form.recovery !== undefined && (
          <Row label="Сообщение для продолжения" hint="Агент получит этот текст при возобновлении работы." wide>
            <Textarea rows={2} aria-label="Сообщение для продолжения" value={form.recovery.message ?? ''} onChange={(e) => update({ ...form, recovery: { ...form.recovery, message: e.target.value } })} />
          </Row>
        )}
        {form.session?.revive && (
          <>
            <Row label="Попытки после ошибки" hint="Если вы сами остановили агента, он не запустится снова.">
              <Select label="Попытки после ошибки" value={String(form.session.revive.attempts)} onChange={(v) => update({ ...form, session: { ...form.session, revive: { ...form.session!.revive!, attempts: Number(v) } } })}
                options={[...new Set([0, 1, 3, 5, 10, form.session.revive.attempts])].map((n) => ({ value: String(n), label: n === 0 ? 'не продолжать, сразу уведомить' : n === 1 ? 'продолжить 1 раз' : `продолжить до ${n} раз` }))} />
            </Row>
            <Row label="Когда прислать уведомление" hint="Вы получите уведомление, если от агента долго нет новостей. Ожидание команды или вашего ответа учитывается отдельно.">
              <Select label="Когда прислать уведомление" value={String(form.session.revive.stallWakeMin)} onChange={(v) => update({ ...form, session: { ...form.session, revive: { ...form.session!.revive!, stallWakeMin: Number(v) } } })}
                options={[{ value: '0', label: 'Не уведомлять' }, ...[...new Set([10, 15, 30, 60, form.session.revive.stallWakeMin])].filter(Boolean).map((m) => ({ value: String(m), label: `${m} мин` }))]} />
            </Row>
          </>
        )}
        {form.session?.stallSec !== undefined && (
            <Row label="Когда показать предупреждение" hint="Если от агента нет новых сообщений или действий, в чате появится статус «Нет вывода».">
              <Select label="Когда показать предупреждение" value={String(form.session.stallSec)} onChange={(v) => update({ ...form, session: { ...form.session, stallSec: Number(v) } })}
                options={[...new Set([30, 60, 120, 300, 600, 900, form.session.stallSec])].sort((x, y) => x - y).map((s) => ({ value: String(s), label: s < 60 ? `${s} с` : `${s / 60} мин` }))} />
            </Row>
        )}
      </div>
      </Advanced>
  </section>
}

function InterfaceSection() {
  const theme = useStore((s) => s.theme)
  const motion = useStore(s => s.motion)
  const [on, setOn] = useState(desktopNotifyOn)
  const desktop = useStore(s => s.desktop)
  const [close, setClose] = useState('ask')
  const [draining, setDraining] = useState(false)
  const showError = (e: unknown) => toast(errorText(e), 'error')
  useEffect(() => {
    void desktop?.preferences?.().then(p => { setClose(p.close); setOn(p.notifications) }).catch(showError)
    void desktop?.runtimeMode?.().then(mode => setDraining(mode === 'draining')).catch(showError)
  }, [desktop?.preferences])
  const supported = !!desktop?.preferences || 'Notification' in window
  const denied = !desktop?.preferences && supported && Notification.permission === 'denied'
  return (
    <section className="settings-section" id="set-ui">
      <h2>Тема</h2>
      <div className="set-rows">
        <div className="theme-choices" role="radiogroup" aria-label="Тема">
          {(['system', 'light', 'dark'] as const).map(key => (
            <label key={key} className="theme-choice" data-preview={key}>
              <span className="theme-window" aria-hidden>
                <span className="theme-nav"><i /><i /><i /><i /></span>
                <span className="theme-code"><i /><i /><i /><i /><i /><i /></span>
              </span>
              <span><input type="radio" name="theme" value={key} checked={(theme ?? 'system') === key}
                onChange={() => setState({ theme: key === 'system' ? null : key })} />
                {{ system: 'Системная', light: 'Светлая', dark: 'Тёмная' }[key]}</span>
            </label>
          ))}
        </div>
        <Row label="Анимации" hint="Авто снижает частоту кадров, если в системе включено уменьшение движения.">
          <Select label="Анимации" value={motion} onChange={(v: typeof motion) => setState({ motion: v })}
            options={[{ value: 'auto', label: 'Авто' }, { value: 'economy', label: 'Экономный' }, { value: 'smooth', label: 'Плавный' }, { value: 'off', label: 'Без анимации' }]} />
        </Row>
        {desktop?.preferences && <Row label="При закрытии последнего окна" hint={close === 'stop' ? 'Перед остановкой агентов появится подтверждение.' : 'Сменить действие можно здесь в любой момент.'}>
          <Select label="При закрытии последнего окна" value={close} onChange={v => void desktop.preferences!({ close: v }).then(p => setClose(p.close)).catch(showError)}
            options={[{ value: 'ask', label: 'Спрашивать каждый раз' }, { value: 'background', label: 'Продолжать в фоне' }, { value: 'tray', label: 'Сворачивать в трей' }, { value: 'drain', label: 'Завершить очередь и выйти' }, { value: 'stop', label: 'Остановить работу и выйти' }]} />
        </Row>}
        {draining && <Row label="Сервер завершает очередь"><Button onClick={() => void desktop?.cancelDrain?.().then(() => setDraining(false)).catch(showError)}>Отменить завершение</Button></Row>}
        <Row label="Уведомления на рабочем столе" hint={denied ? 'Браузер запретил уведомления для этой страницы: разрешите их в настройках сайта.' : 'Сообщать о вопросах, завершённых задачах и ошибках.'}>
          <Switch label="Уведомления на рабочем столе" checked={on} disabled={!supported || denied}
            onChange={(v) => desktop?.preferences ? void desktop.preferences({ notifications: v }).then(p => setOn(p.notifications)).catch(showError) : void setDesktopNotify(v).then((res) => { setOn(res); if (v && !res) toast('Браузер не разрешил уведомления', 'error') })} />
        </Row>
      </div>
    </section>
  )
}


/**
 * «Проверка перед «готово»»: the project's own command (tests, lint) that the harness runs in the agent's worktree once it
 * reports — a failure goes back to the agent with the output. One per project; «Проверить сейчас» runs it on the project.
 */
function ChecksCard({ form, update, project }: { form: Settings; update: (s: Settings) => void; project: ProjectSettingsSummary }) {
  const c = form.checks!
  const setCmd = (id: string, v: string | null) => update({ ...form, checks: { ...c, byWorkspace: { ...c.byWorkspace, [id]: v } } })
  const [runs, setRuns] = useState<Record<string, { busy?: boolean; result?: ProjectCheckRun; error?: string }>>({})
  const tryNow = async (id: string, command: string) => {
    setRuns((r) => ({ ...r, [id]: { ...r[id], busy: true, error: undefined } }))
    try {
      const result = await api<ProjectCheckRun>('POST', '/checks/run', { workspaceId: id, command })
      setRuns((r) => ({ ...r, [id]: { result } }))
    } catch (error) {
      setRuns((r) => ({ ...r, [id]: { result: r[id]?.result, error: errorText(error) } }))
    }
  }
  const run = runs[project.id]
  const result = run?.result ?? project.check.lastRun
  const command = c.byWorkspace[project.id]
  const { inherited, discovered } = project.check
  const required = command?.trim() || inherited?.trim()
  const effective = required || discovered || ''
  const hint = required
    ? <>{command?.trim() ? 'Обязательная команда' : 'Обязательная команда из настроек проекта'} · <code>{required}</code></>
    : <>Агент выберет по изменениям и правилам проекта</>
  const runButton = effective && <div className="git-run">
    <Button size="sm" disabled={run?.busy} onClick={() => void tryNow(project.id, effective)}>
      {run?.busy ? 'Проверяем…' : 'Запустить проверку'}
    </Button>
    <span className="set-hint">В папке проекта</span>
  </div>
  return <>
    <Row label="Проверки" field={['checks', 'byWorkspace', project.id]} hint={hint} error={run?.error}>
      {required && runButton}
      <Disclosure key={project.id} className="check-result" summary={required ? 'Изменить команду' : 'Задать команду'}>
        <p className="set-note">Указанная команда станет обязательной для задач проекта.</p>
        <div className="git-edit">
          <Input mono aria-label={`Проверка ${project.name}`} value={command ?? ''}
            placeholder={inherited || discovered || 'Например, npm test'} onChange={e => setCmd(project.id, e.target.value || null)} />
          {command && <Button size="sm" variant="ghost" onClick={() => setCmd(project.id, null)}>Сбросить</Button>}
        </div>
        {discovered && !required && <>
          <p className="set-note">Можно проверить вручную · <code>{discovered}</code></p>
          {runButton}
        </>}
        {discovered && required && discovered !== effective && <span className="set-hint">В проекте также найдена команда <code>{discovered}</code></span>}
      </Disclosure>
    </Row>
    {result && <Row label="Последняя проверка" hint={<>{new Date(result.at).toLocaleString('ru-RU')} · {result.scope === 'worktree' ? 'Рабочая копия задачи' : 'Папка проекта'}
      {result.head && <> · <code>{result.head.slice(0, 8)}</code></>}</>}>
      <span role="status" className={result.ok ? 'ok-text' : 'field-error'}>
        {result.ok ? 'Пройдена' : result.state === 'stale' ? 'Файлы изменились, повторите проверку' : result.state === 'cancelled' ? 'Прервана' : `Не пройдена${result.code == null ? '' : ` (код ${result.code})`}`} · {Math.round(result.ms / 1000)} с
      </span>
      <code>{result.command}</code>
      {result.output?.trim() && <Disclosure key={project.id} className="check-result" summary="Вывод команды"><pre className="mono">{result.output}</pre></Disclosure>}
    </Row>}
  </>
}

/** Per-section «Расширенные»: closed by default, remembered in this browser. */
function Advanced({ id, children, label = 'Расширенные настройки' }: { id: string; children: ReactNode; label?: string }) {
  const key = `harness.settings.adv.${id}`
  const [open, setOpen] = useState(() => { try { return localStorage.getItem(key) === '1' } catch { return false } })
  const searching = useContext(Searching)
  return (
    <Disclosure className="settings-adv" open={open || searching} onToggle={(v) => { setOpen(v); try { localStorage.setItem(key, v ? '1' : '0') } catch { /* not remembered */ } }}
      summary={<span>{label}</span>}>
      {children}
    </Disclosure>
  )
}
