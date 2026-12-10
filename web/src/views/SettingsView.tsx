import { createPortal } from 'react-dom'
import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Modal } from '../components/ui/Dialog'
import { ChipsInput } from '../components/ChipsInput'
import { DEFAULT_REWORK } from '../components/board/Rework'
import { FolderPicker } from '../components/FolderPicker'
import { ArrowDown, ArrowLeft, ArrowUp, Bot, Cable, Check, ChevronRight, CircleCheck, GitPullRequest, Pencil, CircleX, LogIn, PanelsTopLeft, Plus, RefreshCw, Search, SquareKanban, TriangleAlert, Workflow, X } from 'lucide-react'
import { api, ApiError, errorText, qs, tryApi } from '../api'
import { leaveSettings, openScreen, setState, toast, useFeature, useStore } from '../store'
import { adoptSession } from '../lib/actions'
import { desktopNotifyOn, setDesktopNotify } from '../lib/notify'
import { ago, COLUMNS, plural } from '../lib/format'
import { runAction, useActionJob } from '../lib/jobs'
import { FULL_ACCESS, GRADE_ROLES, GRADES, mainAgent, loadAgentMeta, modeHint, modeShort, modelRefreshKey, normMeta, refreshModels, sameModel, useAgentMeta, useOrchestrationSkillAgent } from '../lib/agents'
import { pickerModels } from '../lib/models'
import { useNow } from '../lib/useNow'
import { isMac, modKey, shortcut } from '../lib/keys'
import type { AgentSettings, BoardColumn, BoardSettings, GitBranches, Grade, Session, Settings, TaskStatus } from '../types'
import { Skeleton } from '../components/bits'
import { RefreshButton } from '../components/ui/RefreshButton'
import { ModelPicker } from '../components/pickers/ModelPicker'
import { McpServers } from '../components/Connections'
import { fetchSettings, flushSettings, retrySetting, updateSettings, useSettingsEdits } from '../lib/settingsAutosave'
import { withField, type Edit } from '../lib/settingsQueue'
import { Button, Chip, Disclosure, IconButton, Input, Segmented, Select, SuggestInput, Switch, Textarea } from '../components/ui'

const MAIN = 'gigacode'
// `name` is the store id (StatusBar and lib/pr open «Подключения» by it); `label` is what the nav says
const CATEGORIES = [
  { name: 'Рабочее место', label: 'Рабочее место', Icon: PanelsTopLeft, desc: 'Папка проектов, чаты и внешний вид.' },
  { name: 'Агенты', label: 'GigaCode', Icon: Bot, desc: 'Модель, права и вход в аккаунт.' },
  { name: 'Субагенты', label: 'Команда', Icon: Workflow, desc: 'Профили моделей, лимиты запуска и правила работы субагентов.' },
  { name: 'tasks-connection', label: 'Задачи и PR', Icon: GitPullRequest, desc: 'Подключения OneWork и SourceControl.' },
  { name: 'MCP', label: 'MCP агентов', Icon: Cable, desc: 'Инструменты, доступные GigaCode и его исполнителям.' },
  { name: 'Задачи и Git', label: 'Доска и Git', Icon: SquareKanban, desc: 'Колонки доски, проверки проектов, ветки и коммиты.' },
] as const
const VARS = ['{taskUrl}', '{notes}', '{key}', '{title}', '{description}', '{targets}', '{branch}', '{repo}']
const TIMEOUTS = [60, 120, 180, 300]
const SYNC = [{ v: 0, l: 'выключено' }, { v: 60, l: 'каждую минуту' }, { v: 300, l: 'каждые 5 мин' }, { v: 900, l: 'каждые 15 мин' }, { v: 1800, l: 'каждые 30 мин' }]
const CUSTOM = '__custom'

const GIT_TEMPLATES: { key: Exclude<keyof Settings['git'], 'generateMessages' | 'via'>; label: string; presets: string[]; hint: string }[] = [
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
  [/approvalMode/i, 'mode'], [/taskPromptTemplate/i, 'command'], [/refreshSec/i, 'sync'],
  [/urlTemplate/i, 'url'], [/space/i, 'space'], [/defaultBase/i, 'base'], [/branchTemplate|portBranch|TitleTemplate/i, 'git'],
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
  const scroll = useRef<HTMLDivElement>(null)
  const conn = useStore((s) => s.conn)
  const settings = useStore((s) => s.settings)
  const { edits, saving, savedAt } = useSettingsEdits()
  const form = useMemo(() => settings ? edits.reduce(withField, settings) : null, [settings, edits])
  const ready = !!form
  const [loadError, setLoadError] = useState<string | null>(null)
  const [recentlySaved, setRecentlySaved] = useState(false)
  const [showFailures, setShowFailures] = useState(false)
  const input = useRef({ text: false, label: '' })
  const errors = edits.filter((edit) => edit.error)
  useEffect(() => {
    if (!savedAt || Date.now() - savedAt >= 2400) return
    setRecentlySaved(true)
    const timer = window.setTimeout(() => setRecentlySaved(false), 2400)
    return () => window.clearTimeout(timer)
  }, [savedAt])
  useEffect(() => {
    if (!ready) return
    const target = category === 'pr-connection' ? 'set-pr' : category === 'tasks-connection' ? 'set-tracker' : null
    const heading = target && scroll.current?.querySelector<HTMLElement>('#' + target + ' h3')
    if (heading) {
      heading.tabIndex = -1
      heading.focus({ preventScroll: true })
      heading.scrollIntoView({ block: 'start' })
    } else scroll.current?.scrollTo(0, 0)
  }, [category, ready])
  const [query, setQuery] = useState('')
  const q = query.trim().toLowerCase()
  const searchRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!modKey(e) || e.code !== 'KeyF' || e.shiftKey || e.altKey) return
      e.preventDefault()
      searchRef.current?.focus()
      searchRef.current?.select()
    }
    // on document: before the window, where the page-wide find (App) takes what nobody claimed
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])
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
  }, [conn])
  useEffect(() => flushSettings, [])
  useEffect(() => { flushSettings() }, [category])

  if (!form && loadError) return <Shell><div className="empty" role="alert"><h2>Настройки недоступны</h2><p>{loadError}</p></div></Shell>
  if (!form) return <Shell><div className="settings"><div className="settings-body"><Skeleton rows={10} label="Загрузка настроек…" /></div></div></Shell>

  const update = (next: Settings) => {
    const { label, text } = input.current
    input.current = { label: '', text: false }
    updateSettings(form, next, label, text)
  }
  const fieldError = (field: string) => errors.find((edit) => FIELD_HINTS.find(([pattern]) => pattern.test(edit.path.join('.')))?.[1] === field)?.error
  const main = mainAgent(form)
  const giga = form.agents[MAIN] && form.agents[MAIN].enabled !== false ? MAIN : main
  const others = Object.keys(form.agents).filter((id) => id !== giga)
  const page = CATEGORIES.find((c) => c.name === (category === 'pr-connection' ? 'tasks-connection' : category)) ?? CATEGORIES[0]
  const status = saving ? 'Сохраняется…' : recentlySaved && !edits.length ? 'Сохранено' : ''
  const failures = errors.length > 0 && <Button size="sm" variant="ghost" className="settings-failures" aria-expanded={showFailures}
    aria-controls="settings-failures" onClick={() => {
      if (!showFailures) scroll.current?.scrollTo(0, 0)
      setShowFailures(!showFailures)
    }}>Не сохранено ({errors.length})</Button>
  return (
    <Shell status={status} failures={failures} category={q ? 'Поиск' : page.label}>
      <SaveErrors.Provider value={errors}>
        <form className="settings" onSubmit={(e) => { e.preventDefault(); flushSettings() }}
          onChangeCapture={(e) => { input.current = { text: textControl(e.target), label: controlLabel(e.target) } }}
          onClickCapture={(e) => { input.current = { text: false, label: controlLabel(e.target) } }}
          onBlurCapture={(e) => { if (textControl(e.target)) flushSettings() }}>
          <div className="settings-layout">
            <nav className="settings-nav" aria-label="Разделы настроек">
              <div className="settings-search">
                <Search aria-hidden />
                <input ref={searchRef} className="input" type="search" placeholder="Поиск настроек" aria-label="Поиск настроек" value={query}
                  aria-keyshortcuts={isMac ? 'Meta+F' : 'Control+F'}
                  onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return
                    if (e.key === 'Escape' && query) { e.preventDefault(); setQuery('') }
                    if (e.key === 'Enter' && q && found) { e.preventDefault(); nav.goFirst(q) }
                  }} />
                {!query && <kbd>{shortcut('F')}</kbd>}
              </div>
              <div className="settings-links">
              {q ? (found ? nav.titles.map((t, i) => <SectionLink key={t + i} title={t} current={i === nav.current} onClick={() => nav.go(i)} />)
                : <p className="settings-nav-empty">Ничего не найдено</p>)
                : CATEGORIES.map(({ name, label, Icon }) => (
                  <Fragment key={name}>
                    <button type="button" aria-current={page.name === name ? 'page' : undefined}
                      onClick={() => setState({ settingsCategory: name })}><Icon aria-hidden />{label}</button>
                  </Fragment>
                ))}
              </div>
              <div className="settings-mobile-menu"><Select label="Раздел настроек" value={page.name} onChange={(name) => { setQuery(''); setState({ settingsCategory: name }) }}
                options={CATEGORIES.map(({ name, label, Icon }) => ({ value: name, label, icon: <Icon aria-hidden /> }))} /></div>
            </nav>
            <div ref={scroll} className="settings-body" id="settings-scroll">
              <div className="settings-fields">
              {errors.length > 0 && <div className="settings-errors" id="settings-failures" hidden={!showFailures}>
                {errors.map((edit) => <SaveError key={edit.path.join('.')} edit={edit} showLabel />)}
              </div>}
              <Searching.Provider value={!!q}>
              {q && !found && <div className="empty settings-empty"><h2>Ничего не нашлось</h2><p>Нет настроек со словами «{query.trim()}». Попробуйте другое слово или очистите поиск клавишей Esc.</p></div>}
              {!q && <div className="settings-category">
                <h2>{page.label}</h2>
                <p>{page.desc}</p>
              </div>}
              {(q || category === 'Рабочее место') && <>
                <InterfaceSection />
                <ChatsSection form={form} update={update} />
                <Button size="sm" variant="ghost" className="settings-setup" onClick={() => openScreen('setup')}>Мастер первого запуска</Button>
              </>}
              {(q || category === 'Агенты') && <>
                <BasicSettings form={form} update={update} fieldError={fieldError} main={giga} />
                {giga && <AgentSection id={giga} form={form} update={update} fieldError={fieldError} primary />}
                {others.length > 0 && <section className="settings-section">
                  <h2>Другие агенты</h2>
                  {others.map((id) => <Disclosure key={id} className="agent-options" open={q ? true : undefined} summary={labels.find((a) => a.id === id)?.label ?? id}>
                    <AgentSection id={id} form={form} update={update} fieldError={fieldError} />
                  </Disclosure>)}
                </section>}
              </>}
              {(q || category === 'Субагенты') && <>
                {main && <AgentProfiles id={main} form={form} update={update} />}
                <OrchestrationSection form={form} update={update} />
              </>}
              {(q || page.name === 'MCP' || page.name === 'tasks-connection') && <McpPage form={form} update={update} main={main} fieldError={fieldError} scope={q ? 'all' : page.name === 'MCP' ? 'agents' : 'services'} />}
              {(q || category === 'Задачи и Git') && <TasksAndGit form={form} update={update} fieldError={fieldError} />}
              </Searching.Provider>
              </div>
            </div>
          </div>
        </form>
      </SaveErrors.Provider>
    </Shell>
  )
}

const SaveErrors = createContext<Edit[]>([])
const Searching = createContext(false) // «Поиск настроек» is on: folded parts open, so their rows can match

function SectionLink({ title, current, onClick }: { title: string; current: boolean; onClick: () => void }) {
  return <button type="button" className="settings-nav-sub" aria-current={current ? 'location' : undefined} onClick={onClick}>{title}</button>
}

/** The visible sections (their h2) for the nav, the one at the top of the scroll, and a jump to one. */
function useSectionNav(body: RefObject<HTMLDivElement | null>, key: string) {
  const [titles, setTitles] = useState<string[]>([])
  const [current, setCurrent] = useState(0)
  const heads = () => [...(body.current?.querySelectorAll<HTMLElement>('.settings-section > h2, .connection-service > .connection-row h2, .connection-service > .connection-copy > h2') ?? [])]
    .filter((h) => !h.closest('.agent-options, [data-unmatched]'))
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
      hs.forEach((h, j) => { if ((h.closest('.settings-section')?.getBoundingClientRect().top ?? Infinity) <= top) i = j })
      if (hs.length && el.scrollTop + el.clientHeight >= el.scrollHeight - 2) i = hs.length - 1 // a short last section never reaches the top
      setCurrent(i)
    }
    on()
    el.addEventListener('scroll', on, { passive: true })
    return () => el.removeEventListener('scroll', on)
  }, [body, key]) // eslint-disable-line react-hooks/exhaustive-deps
  const go = (i: number) => {
    const heading = heads()[i]
    if (!heading) return
    heading.tabIndex = -1
    heading.focus({ preventScroll: true })
    heading.closest('.settings-section')?.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  }
  const goFirst = (query: string) => {
    const hs = heads()
    const direct = hs.findIndex((heading) => heading.textContent?.toLowerCase().includes(query))
    const alias = hs.findIndex((heading) => heading.closest<HTMLElement>('.settings-section')?.dataset.search?.toLowerCase().includes(query))
    go(Math.max(direct < 0 ? alias : direct, 0))
  }
  return { titles, current, go, goFirst }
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
    const has = (n: Element | null | undefined) => !!n?.textContent?.toLowerCase().includes(q)
    const hide = (n: Element) => n.setAttribute('data-unmatched', '')
    let any = false
    for (const sec of el.querySelectorAll('.settings-section')) {
      if (sec.parentElement?.closest('.settings-section')) continue // another agent's section: rows of the outer one
      const head = has(sec.querySelector(':scope > h2, :scope > .connection-row h2, :scope > .connection-copy h2')) || sec.getAttribute('data-search')?.toLowerCase().includes(q)
      const rows = [...sec.querySelectorAll('.set-row')]
      // the whole row: its label, hint and the choices on it («На каждое сообщение» is an option of «Запуск»)
      for (const r of rows) if (!head && !has(r)) hide(r)
      const hit = rows.length ? head || rows.some((r) => !r.hasAttribute('data-unmatched')) : has(sec)
      if (hit) any = true; else hide(sec)
    }
    for (const r of el.querySelectorAll('.set-row')) {
      if (r.closest('.settings-section')) continue // rows between sections (MCP timeouts)
      if (has(r)) any = true; else hide(r)
    }
    // boxes left with nothing in them
    for (const box of el.querySelectorAll('.set-rows, .set-card, .settings-adv, .agent-options')) {
      const rows = box.querySelectorAll('.set-row')
      if (rows.length && [...rows].every((r) => r.closest('[data-unmatched]'))) hide(box)
    }
    setFound(any)
  })
  return found
}

function Shell({ children, status, failures, category }: { children: ReactNode; status?: string; failures?: ReactNode; category?: string }) {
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
        <button type="button" className="settings-back" onClick={back}><ArrowLeft aria-hidden />Вернуться в приложение</button>
        <div className="settings-head-main">
          <h1>Настройки</h1>{category && <><ChevronRight aria-hidden /><span>{category}</span></>}
          <span className="grow" /><span className="settings-status" role="status">{status}</span>
          {failures}
          <button type="button" className="icon-btn" aria-label="Закрыть настройки" title="Закрыть настройки" onClick={back}><X /></button>
        </div>
      </header>
      {children}
    </div>
  )
}

function BasicSettings({ form, update, fieldError, main }: SectionProps & { main: string }) {
  const labels = useStore((s) => s.agents)
  const a = form.agents[main]
  const set = (patch: Partial<AgentSettings>) => update({ ...form, agents: { ...form.agents, [main]: { ...a, ...patch } } })
  const modeLabels = a?.approvalModeLabels ?? {}
  if (!a) return null
  return (
    <section className="settings-section settings-basic" id="set-basic">
      <h2>Агент для новых чатов</h2>
      {/* one card: the default-agent choice heads it, because it decides whose status, model and mode follow */}
      <div className="set-card">
        <div className="set-rows">
          <Row label="Агент по умолчанию" hint="Используется в новых чатах и при действии «Взять в работу».">
            <Select label="Агент по умолчанию" value={form.defaultAgent} placeholder="Выберите агента" onChange={(v) => update({ ...form, defaultAgent: v })}
              options={Object.keys(form.agents).filter((k) => form.agents[k].enabled !== false || k === form.defaultAgent)
                .map((k) => ({ value: k, label: labels.find((x) => x.id === k)?.label ?? k, hint: k }))} />
          </Row>
        </div>
        <AgentStatus id={main} />
        <div className="set-rows">
          <Row label="Модель">
            <ModelPicker variant="field" agentId={main} label="Модель по умолчанию" value={a.model} onChange={(m) => set({ model: m })} placement="bottom-start" emptyText="как в CLI" />
            <CatalogStatus id={main} />
          </Row>
          {a.approvalModes.length > 0 && (
            <Row label="Режим" hint={modeHint(a.approvalMode ?? '', modeLabels)} error={fieldError('mode')} wide>
              <Segmented label="Режим подтверждений" value={a.approvalMode ?? ''} onChange={(m) => set({ approvalMode: m })}
                options={a.approvalModes.map((m) => ({ value: m, label: modeShort(m), tone: FULL_ACCESS.has(m) ? 'access' : undefined }))} />
            </Row>
          )}
        </div>
      </div>
    </section>
  )
}

function McpPage({ form, update, fieldError, main, scope }: SectionProps & { main: string; scope: 'all' | 'services' | 'agents' }) {
  const agentId = form.agents[MAIN] && form.agents[MAIN].enabled !== false ? MAIN : main
  const a = form.agents[agentId]
  const o = form.orchestration
  const searching = useContext(Searching)
  const label = useStore((s) => s.agents.find((agent) => agent.id === agentId)?.label) ?? agentId
  return <McpServers scope={scope} agentId={agentId || null} agentLabel={label} searching={searching}
    agents={a ? { off: a.mcpExclude ?? [], set: (list) => update({ ...form, agents: { ...form.agents, [agentId]: { ...a, mcpExclude: list } } }) } : undefined}
    subagents={o ? { off: o.subagentMcpExclude ?? [], set: (list) => update({ ...form, orchestration: { ...o, subagentMcpExclude: list } }) } : undefined}
    tasksEnabled={!!form.integrations?.tasks?.enabled} prEnabled={!!form.integrations?.pr?.active}
    tasks={<TrackerSection form={form} update={update} fieldError={fieldError} />}
    pr={<PrSection form={form} update={update} />}
    system={<McpTimeoutsRows form={form} update={update} />} />
}

function TasksAndGit(props: SectionProps) {
  return <>
    <BoardSection form={props.form} update={props.update} />
    {props.form.checks && <ChecksCard form={props.form} update={props.update} />}
    <GitSection {...props} />
  </>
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

function SaveError({ edit, showLabel }: { edit: Edit; showLabel?: boolean }) {
  return <div className="settings-save-error">
    <span role="alert">{showLabel && <><strong>{edit.label || edit.path.at(-1)}.</strong> </>}{edit.error}</span>
    <Button size="sm" onClick={() => retrySetting(edit)}>Повторить</Button>
  </div>
}

function Row({ label, hint, error, children, wide }: { label: ReactNode; hint?: ReactNode; error?: string; children: ReactNode; wide?: boolean }) {
  const edits = useContext(SaveErrors).filter((edit) => typeof label === 'string' && label === edit.label)
  return (
    <div className="set-row" data-wide={wide || undefined}>
      <div className="set-label">
        <span>{label}</span>
        {hint && <span className="set-hint">{hint}</span>}
      </div>
      <div className="set-control">
        {children}
        {edits.map((edit) => <SaveError key={edit.path.join('.')} edit={edit} />)}
        {error && !edits.length && <span className="field-error" role="alert">{error}</span>}
      </div>
    </div>
  )
}

interface SectionProps { form: Settings; update: (s: Settings) => void; fieldError: (f: string) => string | undefined }

// ---------- agent (GigaCode first) ----------

function AgentSection({ id, form, update, fieldError, primary }: SectionProps & { id: string; primary?: boolean }) {
  const labels = useStore((s) => s.agents)
  const a = form.agents[id]
  const set = (patch: Partial<AgentSettings>) => update({ ...form, agents: { ...form.agents, [id]: { ...a, ...patch } } })
  const label = labels.find((x) => x.id === id)?.label ?? (id === MAIN ? 'GigaCode' : id)
  const modeLabels = a.approvalModeLabels ?? {}
  const acpOn = useFeature('acp')
  const reworkOn = useFeature('rework')
  return (
    <section className="settings-section" id={primary ? 'set-gigacode' : `set-${id}`}>
      {primary && <h2>{label}</h2>}
      {!primary && <div className="set-rows">
        <Row label="Модель по умолчанию" hint="Если пусто, модель выбирает сам CLI.">
          <ModelPicker variant="field" agentId={id} label="Модель по умолчанию" value={a.model} onChange={(m) => set({ model: m })} placement="bottom-start" emptyText="как в CLI" />
        </Row>
        {a.approvalModes.length > 0 && (
          <Row label="Режим подтверждений" hint={modeLabels[a.approvalMode ?? ''] ?? 'Что агенту можно делать без вопроса.'} error={fieldError('mode')} wide>
            <Segmented label="Режим подтверждений" value={a.approvalMode ?? ''} onChange={(m) => set({ approvalMode: m })}
              options={a.approvalModes.map((m) => ({ value: m, label: modeShort(m), hint: modeLabels[m] ?? m, tone: FULL_ACCESS.has(m) ? 'access' : undefined }))} />
          </Row>
        )}
      </div>}

      <div className="set-rows">
        <CommandRow id={id} a={a} set={set} error={fieldError('command')} />
        {primary && reworkOn && <ReworkRow a={a} set={set} />}
        {primary && acpOn && (
            <Row label="Запуск" hint={a.transport === 'acp'
              ? 'Один процесс GigaCode на чат (режим ACP): быстрее, но GigaCode 26.11+ ждёт в нём вход от GigaCode Desktop — тогда переключите на «На каждое сообщение». Экспериментально.'
              : 'Новый запуск GigaCode на каждое сообщение, как gigacode -p: CLI входит сам, как в консоли. Рекомендуется.'} wide>
              <Segmented label="Как запускать агента" value={a.transport ?? 'headless'} onChange={(v) => set({ transport: v })}
                options={[{ value: 'headless', label: 'На каждое сообщение' }, { value: 'acp', label: 'Процесс на чат (ACP)' }]} />
            </Row>
        )}
        {primary && acpOn && a.transport === 'acp' && (
          <Row label="Простой выгружает процесс через" hint="Неактивный чат освобождает память; следующее сообщение снова запустит процесс.">
            <Select label="Простой выгружает процесс через" value={!a.acpIdleMin ? 'never' : String(a.acpIdleMin)}
              onChange={(v) => set({ acpIdleMin: v === 'never' ? 0 : Number(v) })}
              options={[{ value: '15', label: '15 мин' }, { value: '30', label: '30 мин' }, { value: '60', label: '60 мин' }, { value: 'never', label: 'никогда' }]} />
          </Row>
        )}
        {primary && a.allowedTools !== undefined && <AllowedToolsRow a={a} set={set} />}
        {primary && a.autoSandbox !== undefined && (
          <Row label="Песочница для «Полного доступа»"
            hint="Выключено (быстрее): «Полный доступ» работает как авто-правки без разрешающего списка, команды не спрашиваются. Включено: настоящий auto в песочнице рабочей папки GigaCode, запуск бывает медленнее.">
            <Switch label="Песочница для «Полного доступа»" checked={!!a.autoSandbox} onChange={(v) => set({ autoSandbox: v ? 'workspace' : null })} />
          </Row>
        )}
        {primary && form.permissions?.allowedToolsByWorkspace !== undefined && <ProjectToolsRow form={form} update={update} />}
      </div>
      <Advanced id={`agent-${id}`}>
      <div className="set-rows">
        {a.enabled !== undefined && (
          <Row label="Включён" hint="Выключенный агент не предлагается для новых чатов и задач.">
            <Switch label={`${label} включён`} checked={a.enabled !== false} onChange={(v) => set({ enabled: v })} />
          </Row>
        )}
        {a.firstEventTimeoutMs !== undefined && (
          <Row label="Таймаут запуска" hint="Сколько ждать первого ответа CLI (холодный старт с MCP занимает 30–60 с).">
            <Select label="Таймаут запуска" value={String(Math.round(a.firstEventTimeoutMs / 1000))} onChange={(v) => set({ firstEventTimeoutMs: Number(v) * 1000 })}
              options={[...new Set([...TIMEOUTS, Math.round(a.firstEventTimeoutMs / 1000)])].sort((x, y) => x - y).map((s) => ({ value: String(s), label: `${s} с` }))} />
          </Row>
        )}
        {a.userHooks !== undefined && (a.launcher ?? 'gigacode') === 'gigacode' && (
          <Row label="Хуки GigaCode" hint="Хуки из ~/.gigacode/settings.json в запусках харнесса. Выключите, если какой-то хук зависает и мешает ходам.">
            <Switch label="Хуки GigaCode" checked={a.userHooks !== false} onChange={(v) => set({ userHooks: v })} />
          </Row>
        )}
      </div>
      </Advanced>
    </section>
  )
}

function AgentProfiles({ id, form, update }: { id: string; form: Settings; update: (next: Settings) => void }) {
  const a = form.agents[id]
  const searching = useContext(Searching)
  const set = (patch: Partial<AgentSettings>) => update({ ...form, agents: { ...form.agents, [id]: { ...a, ...patch } } })
  // the live catalogue of /api/state (what the CLI really knows) + the labels of the settings
  const live = useStore((s) => s.agents.find((x) => x.id === id)?.models)
  const catalog = useMemo(() => pickerModels(live, a.models), [live, a.models])
  const [gradesOpen, setGradesOpen] = useState(false)
  const idOf = (m: string | undefined) => m ? catalog.find((x) => sameModel(x.id, m))?.id ?? m : undefined
  const gone = (m: string | undefined) => !!m && catalog.find((x) => sameModel(x.id, m))?.available === false

  return <section className="settings-section">
      <h2>Профили и лимиты</h2>
      <div className="set-rows">
          <Row label="Уровни моделей" hint="Какая модель стоит за каждым уровнем у внутренних агентов harness.">
            <AutoValue value={GRADES.filter((g) => a.modelGrades[g]).map((g) => `${g}: ${catalog.find((m) => sameModel(m.id, a.modelGrades[g]))?.label ?? a.modelGrades[g]}`).join(' · ') || 'как в CLI'}
              open={gradesOpen} onToggle={() => setGradesOpen(!gradesOpen)} />
          </Row>
      </div>
      {(gradesOpen || searching) && (
        <>
          <h3>Уровни моделей</h3>
          <p className="set-note">Субагенты просят модель по уровню; здесь задано, какая модель стоит за каждым. Без указанной модели harness берёт уровень по типу субагента: ревьюер review, разведка fast, остальные strong.</p>
          <div className="set-rows">
            {GRADES.map((g) => (
              <Row key={g} label={g} hint={GRADE_ROLES[g]} error={gone(a.modelGrades[g] ?? undefined) ? 'Модели нет в каталоге сервера: субагенты этого уровня запустятся с моделью по умолчанию' : undefined}>
                <ModelPicker variant="field" agentId={id} label={`Модель уровня ${g}`} value={a.modelGrades[g] ?? null} placement="bottom-start" emptyText="не задана"
                  onChange={(m) => set({ modelGrades: { ...a.modelGrades, [g]: idOf(m ?? undefined) ?? null } })} />
              </Row>
            ))}
            <Row label="Разрешённые уровни" hint="Какие уровни агенту можно запрашивать.">
              <div className="chips">
                {GRADES.map((g) => {
                  const on = a.allowedGrades.includes(g)
                  return <Chip key={g} pressed={on} onClick={() => set({ allowedGrades: on ? a.allowedGrades.filter((x) => x !== g) : [...a.allowedGrades, g] })}>{on && <Check aria-hidden />}{g}</Chip>
                })}
              </div>
            </Row>
          </div>
          {catalog.length > 0 && (
            <Disclosure className="settings-catalog" summary={<h3>Каталог моделей <span className="muted num">{catalog.length}</span></h3>}>
              <p className="set-note">Список приходит от CLI; здесь только подписи, которые видны в выборе модели.</p>
              <div className="catalog-list">
                {catalog.map((m, i) => (
                  <div key={m.id} className="catalog-row" data-off={m.available === false || undefined}>
                    <span className="mono ellipsis" data-tip={m.id}>{m.id}</span>
                    {m.context && <span className="muted">{m.context}</span>}
                    {m.available === false && <span className="field-warn">недоступна</span>}
                    <Input aria-label={`Подпись ${m.id}`} value={m.label ?? ''} placeholder={m.id}
                      onChange={(e) => set({ models: catalog.map((x, j) => (j === i ? { ...x, label: e.target.value || undefined } : x)) })} />
                  </div>
                ))}
              </div>
            </Disclosure>
          )}
        </>
      )}

      <div className="set-rows">
        {a.maxStarting !== undefined && (
          <Row label="Одновременных запусков" hint="Сколько процессов агента могут одновременно стартовать (загружать MCP). Работающих агентов это не ограничивает: следующий стартует, как только предыдущий ответил.">
            <Select label="Одновременных запусков" value={String(a.maxStarting)} onChange={(v) => set({ maxStarting: Number(v) })}
              options={[...new Set([1, 2, 3, 4, 6, 8, 12, 0, a.maxStarting])].map((n) => ({ value: String(n), label: n === 0 ? 'без предела' : String(n) }))} />
          </Row>
        )}
      </div>
    </section>
}

/** Is the CLI there and signed in: one line; paths, commands and model names in agent files fold under «Подробнее». */
function AgentStatus({ id }: { id: string }) {
  const meta = useAgentMeta(id)
  const now = useNow()
  const [checking, setChecking] = useState(false)
  const [editPath, setEditPath] = useState(false)
  const agentLabel = useStore((s) => s.agents.find((agent) => agent.id === id)?.label ?? id)
  const login = async () => {
    const s = await tryApi<Session>('POST', '/sessions', { kind: 'terminal', agent: id, title: 'Вход в ' + agentLabel })
    if (s) adoptSession(s)
  }
  const recheck = async () => {
    setChecking(true)
    try {
      const m = await api<NonNullable<typeof meta>>('GET', `/agents/${encodeURIComponent(id)}/info`)
      setState((s) => ({ agentMeta: { ...s.agentMeta, [id]: normMeta(m) } }))
    } catch { /* keep the last answer */ }
    setChecking(false)
  }
  if (meta === undefined) return <div className="status-card"><Skeleton rows={2} label="Проверяем CLI…" /></div>
  if (meta === null) return <p className="set-note">Состояние CLI недоступно в этой версии сервера.</p>
  const r = meta.resolved
  const seen = meta.seen
  const signedIn = meta.auth === 'ok' || (meta.auth === undefined && r.identity)
  const needsLogin = meta.auth === 'required' || (meta.auth === undefined && !r.identity)
  const badRefs = meta.modelRefs?.filter((m) => m.available === false).length ?? 0
  const Ok = ({ ok }: { ok: boolean }) => (ok ? <CircleCheck className="ok" aria-label="да" /> : <CircleX className="bad" aria-label="нет" />)
  return (
    <div className="status-card" data-bad={!r.ok || undefined}>
      <div className="status-head status-auth">
        <Ok ok={r.ok} />
        <strong>{r.ok ? 'CLI найден' : 'CLI не найден'}</strong>
        {seen?.version && <span className="mono muted">v{seen.version}</span>}
        {r.ok && (signedIn ? <span className="muted">· вход выполнен</span>
          : needsLogin ? <><TriangleAlert className="warn" aria-hidden />нужен вход</>
            : <span className="muted">· вход проверится при первом запуске</span>)}
        {r.ok && !signedIn && <Button size="sm" variant={needsLogin ? undefined : 'ghost'} icon={<LogIn />} onClick={() => void login()}>Войти в {agentLabel}</Button>}
        <span className="grow" />
        {/* not found: the path field below has the one «Проверить» */}
        {r.ok && <Button size="sm" variant="ghost" icon={<RefreshCw />} onClick={() => void recheck()} busy={checking}>{checking ? 'Проверяем…' : 'Проверить'}</Button>}
      </div>
      {!r.ok && <CliPathFix id={id} error={r.error ?? ''} onChecked={() => void recheck()} />}
      {/* not found: the path fix is the whole story — no details repeating the same error */}
      {r.ok && (
        <Disclosure summary={<span>Подробнее{badRefs > 0 && <span className="field-warn"> · {badRefs} {plural(badRefs, 'модель', 'модели', 'моделей')} в файлах агентов недоступны</span>}</span>}>
          <dl className="status-grid">
            {r.command && <><dt>Путь к CLI</dt><dd>{editPath ? <CliPathFix id={id} error="" initial={r.command} onChecked={() => { setEditPath(false); void recheck() }} /> : <AutoValue value={r.command} mono open={false} onToggle={() => setEditPath(true)} />}</dd></>}
            {r.node && <><dt>Node</dt><dd className="mono">{r.node}</dd></>}
            {r.entry && <><dt>Точка входа</dt><dd className="mono">{r.entry}</dd></>}
            {seen && <><dt>Команды</dt><dd>{seen.slashCommands.length ? `${seen.slashCommands.length} slash-команд` : <span className="muted">не сообщались</span>}</dd></>}
            {!!meta.modelRefs?.length && (
              <>
                <dt>Модели в агентах и командах</dt>
                <dd className="model-refs">
                  {meta.modelRefs.map((m) => (
                    <span key={`${m.file}:${m.model}`} className="model-ref" data-bad={m.available === false || undefined}>
                      {m.available === false ? <TriangleAlert className="warn" aria-hidden /> : <Ok ok />}
                      <span className="mono">{m.model}</span>
                      <span className="muted mono ellipsis" data-tip={m.file}>{m.file}</span>
                      {m.available === false && <span className="field-warn">недоступна: переименуйте модель в файле агента</span>}
                    </span>
                  ))}
                </dd>
              </>
            )}
          </dl>
          {seen && <p className="set-note">По данным последней сессии, {ago(seen.at, now)}.</p>}
        </Disclosure>
      )}
    </div>
  )
}

/**
 * Where the model list comes from, under the model picker. A failed discovery with a list to offer anyway (the config's
 * or the last one) is a calm note — the server tries again within the hour; red only when there is nothing to pick.
 */
function CatalogStatus({ id }: { id: string }) {
  const meta = useAgentMeta(id)
  const now = useNow()
  const refreshOn = useFeature('models-refresh')
  const refreshing = !!useActionJob(modelRefreshKey(id))
  if (!meta?.resolved.ok) return null
  const c = meta.catalog
  const hasList = (meta.models?.length ?? 0) > 0
  const from = c?.at ? `список от ${ago(c.at, now)}` : 'список из настроек'
  const text = refreshing ? null : c?.running ? <span className="muted">список моделей обновляется…</span>
    : c?.error && hasList ? <span className="muted" data-tip={c.error}>{from}; {c.timedOut ? c.error : 'CLI не отдал список'}, повторим позже</span>
      : c?.error ? <span className="field-error">Список моделей не получен: {c.error}</span>
        : c?.at ? <span className="muted">список моделей обновлён {ago(c.at, now)}</span> : null
  if (!text && !refreshOn) return null
  return (
    <span className="status-auth set-hint">
      {text}
      {refreshOn && <RefreshButton busy={refreshing} tip="Обновить список моделей" onClick={() => void refreshModels(id)} />}
    </span>
  )
}

/** Task command: a preset or a custom template with clickable variables; warns when the slash command is unknown. */
const oldTaskCommand = (s?: string | null) => /^\s*\/full-task(?:-harness)?(?=\s|$)/i.test(s ?? '')

function CommandRow({ id, a, set, error }: { id: string; a: AgentSettings; set: (p: Partial<AgentSettings>) => void; error?: string }) {
  const presets = (a.taskPromptPresets ?? []).filter((p) => !oldTaskCommand(p))
  const value = oldTaskCommand(a.taskPromptTemplate) ? '' : a.taskPromptTemplate ?? ''
  const meta = useAgentMeta(value || presets.length ? id : null)
  const [custom, setCustom] = useState(!!value && !presets.includes(value))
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
    <Disclosure summary="Свой шаблон задачи" defaultOpen={!!value || !!error}>
    <Row label="Первое сообщение агенту" error={error} wide>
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
      {unknown && <span className="field-warn"><TriangleAlert aria-hidden />Команда /{cmd} не встречалась в сессиях GigaCode. Проверьте, что она установлена.</span>}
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
    <Row label="Разрешённые команды по проектам" hint="Добавляются кнопкой «Разрешать всегда в этом проекте» в карточке разрешения; действуют во всех чатах проекта." wide>
      {entries.length ? (
        <dl className="project-tools">
          {entries.map(([id, list]) => (
            <div key={id} className="project-tools-row">
              <dt>{workspaces.find((w) => w.id === id)?.name ?? id}</dt>
              <dd className="chips">{list.map((t) => <Chip key={t} mono onRemove={() => set(id, list.filter((x) => x !== t))} removeLabel={`Убрать ${t}`}>{t}</Chip>)}</dd>
            </div>
          ))}
        </dl>
      ) : <span className="set-hint">Пока нет: появятся из карточек разрешений.</span>}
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
    <Row label="Разрешённые команды" hint="Что CLI выполняет без вопроса в любом чате (шаблон вида run_shell_command(git)). Остальное агент попросит разрешить. «Полный доступ» этот список не спрашивает." wide>
      {all
        ? <span className="set-line">Список не используется: в наборе есть <code>*</code>, то есть разрешено всё без вопроса.</span>
        : <ChipsInput label="шаблон" values={list} onChange={(v) => set({ allowedTools: v })} />}
      {!all && missing.length > 0 && (
        <div className="chips quick-tools" aria-label="Быстро добавить">
          {missing.map((t) => <Chip key={t} mono onClick={() => set({ allowedTools: [...list, t] })} tip="Добавить">+ {t}</Chip>)}
        </div>
      )}
    </Row>
  )
}


/** «Доработать»: the message the agent gets with the person's notes; presets (the default first) or a custom template. */
function ReworkRow({ a, set }: { a: AgentSettings; set: (p: Partial<AgentSettings>) => void }) {
  const all = useStore((s) => s.settings?.reworkPromptPresets)
  // unset = the server's default; then the presets it sends (per agent, else for all)
  const presets = [...new Set([DEFAULT_REWORK, ...(a.reworkPromptPresets ?? all ?? [])])].filter((p) => !oldTaskCommand(p))
  const value = oldTaskCommand(a.reworkPromptTemplate) ? DEFAULT_REWORK : a.reworkPromptTemplate || DEFAULT_REWORK
  const [custom, setCustom] = useState(!presets.includes(value))
  return (
    <Row label="Команда доработки" hint="Сообщение агенту по кнопке «Доработать». {notes}: что поправить, {taskUrl}: ссылка на задачу." wide>
      <Select label="Команда доработки" mono value={custom ? CUSTOM : value}
        onChange={(v) => { if (v === CUSTOM) setCustom(true); else { setCustom(false); set({ reworkPromptTemplate: v === DEFAULT_REWORK ? null : v }) } }}
        options={[...presets.map((p) => ({ value: p, label: p.split('\n')[0], text: p, hint: p === DEFAULT_REWORK ? 'по умолчанию' : undefined })), { value: CUSTOM, label: 'Свой…', text: 'Свой шаблон' }]} />
      {custom && <Textarea mono rows={2} aria-label="Шаблон доработки" placeholder={DEFAULT_REWORK} value={a.reworkPromptTemplate ?? ''} onChange={(e) => set({ reworkPromptTemplate: e.target.value || null })} />}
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
            <Row label="Импорт задач"><Switch label="Импорт задач из трекера" checked={!!t.enabled} onChange={(v) => set({ enabled: v })} /></Row>
            <Row label="Пространства" hint="Enter или запятая: добавить." error={fieldError('space')}>
              <ChipsInput label="пространство" values={spaces}
                onChange={(v) => { const up = [...new Set(v.map((x) => x.trim().toUpperCase()).filter(Boolean))]; set({ space: up.length === 1 ? up[0] : up }) }} />
            </Row>
        </>}
        <Row label="Синхронизация" hint="Как часто перечитывать задачи из трекера." error={fieldError('sync')}>
          <Select label="Интервал синхронизации" value={String(refresh)} onChange={(v) => update({ ...form, tasks: { ...form.tasks, refreshSec: Number(v) } })}
            options={[...SYNC, ...(SYNC.some((s) => s.v === refresh) ? [] : [{ v: refresh, l: `каждые ${refresh} с` }])].map((s) => ({ value: String(s.v), label: s.l }))} />
        </Row>
      </div>
      <Advanced id="tracker">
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

function GitSection({ form, update, fieldError }: SectionProps) {
  const workspaces = useStore((s) => s.workspaces)
  const [branches, setBranches] = useState<string[]>([])
  const ws = workspaces.find((w) => w.isGit)
  const branchesOn = useFeature('branches')
  const viaOn = useFeature('git-via-agent')
  useEffect(() => {
    if (!ws || !branchesOn) return
    api<GitBranches>('GET', `/git/branches${qs({ cwd: ws.path })}`).then((r) => setBranches((Array.isArray(r?.branches) ? r.branches : []).filter((b) => !b.remote).map((b) => b.name)), () => setBranches([]))
  }, [ws, branchesOn])
  const g = form.git
  const [editBase, setEditBase] = useState(false)
  const set = (patch: Partial<Settings['git']>) => update({ ...form, git: { ...g, ...patch } })
  const bases = [...new Set(['develop', 'main', 'master', ...branches, ...(g.defaultBase ? [g.defaultBase] : [])])]
  return (
    <section className="settings-section" id="set-git">
      <h2>Git</h2>
      <div className="set-rows">
        <Row label="Базовая ветка" hint="От неё создаются ветки задач." error={fieldError('base')}>
          {editBase || !g.defaultBase
            ? <Select label="Базовая ветка" mono value={g.defaultBase ?? ''} onChange={(v) => set({ defaultBase: v })} options={bases.map((b) => ({ value: b, label: b }))} />
            : <AutoValue value={g.defaultBase} mono open={false} onToggle={() => setEditBase(true)} />}
        </Row>
        <TemplateRow f={GIT_TEMPLATES[0]} value={g[GIT_TEMPLATES[0].key] ?? ''} onChange={(v) => set({ [GIT_TEMPLATES[0].key]: v })} error={fieldError('git')} />
        {viaOn && (
          <Row label="Коммит, push и PR" hint="Через агента работают хуки и навыки GigaCode (например, проверки перед коммитом), но это медленнее. Напрямую: git и sourcecontrol из harness. Тексты коммитов и PR агент пишет только по кнопке у поля «Сообщение» и в окне «Создать PR».">
            <Segmented label="Коммит, push и PR" value={g.via ?? 'agent'} onChange={(v) => set({ via: v })}
              options={[{ value: 'agent', label: 'Через агента' }, { value: 'harness', label: 'Напрямую' }]} />
          </Row>
        )}
      </div>
      <Advanced id="git">
        <div className="set-rows">
          {GIT_TEMPLATES.slice(1).map((f) => <TemplateRow key={f.key} f={f} value={g[f.key] ?? ''} onChange={(v) => set({ [f.key]: v })} error={fieldError('git')} />)}
        </div>
      </Advanced>
      <p className="set-note">Превью на примере задачи <span className="mono">{SAMPLE.key}</span> «{SAMPLE.title}», цель <span className="mono">{SAMPLE.target}</span>.</p>
    </section>
  )
}

function TemplateRow({ f, value, onChange, error }: { f: (typeof GIT_TEMPLATES)[number]; value: string; onChange: (v: string) => void; error?: string }) {
  const [custom, setCustom] = useState(!!value && !f.presets.includes(value))
  return (
    <Row label={f.label} hint={<>{f.hint} <span className="set-preview">→ <span className="mono">{value ? render(value) : 'не задано'}</span></span></>} error={error}>
      <Select label={f.label} mono value={custom ? CUSTOM : value || CUSTOM}
        onChange={(v) => { if (v === CUSTOM) setCustom(true); else { setCustom(false); onChange(v) } }}
        options={[...f.presets.map((p) => ({ value: p, label: p, hint: render(p) })), { value: CUSTOM, label: 'Свой…', text: 'Свой' }]} />
      {custom && <Input mono aria-label={`${f.label}: свой шаблон`} value={value} placeholder={f.presets[0]} onChange={(e) => onChange(e.target.value)} />}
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
        <Row label="Создание пулл-реквестов" hint="В режиме «Авто» Harness использует настроенный сервер хостинга кода.">
          <Segmented label="PR-интеграция" value={String(pr.enabled ?? 'auto') as 'auto' | 'true' | 'false'}
            onChange={(v) => update({ ...form, integrations: { ...form.integrations, pr: { ...pr, enabled: v === 'auto' ? 'auto' : v === 'true' } } })}
            options={[
              { value: 'auto', label: 'Авто' },
              { value: 'true', label: 'Вкл' },
              { value: 'false', label: 'Выкл' },
            ]} />
        </Row>
        <Row label="Ваш логин" hint="Для «Мои PR». Если пусто, логин берётся из sourcecontrol (git_get_user), а если он не ответил, имя пользователя ОС.">
          <input className="input mono" aria-label="Ваш логин в sourcecontrol" placeholder="авто" value={pr.me ?? ''}
            onChange={(e) => update({ ...form, integrations: { ...form.integrations, pr: { ...pr, me: e.target.value || null } } })} />
        </Row>
        <Row label="Ограничения" hint="Лимиты сервера sourcecontrol в байтах UTF-8: буква кириллицы занимает 2 байта.">
          <span className="set-readonly">заголовок до <span className="num">{lim.titleBytes ?? 100}</span> байт, описание до <span className="num">{lim.bodyBytes ?? 512}</span> байт</span>
        </Row>
    </div>
  )
}

// ---------- orchestration ----------

function OrchestrationSection({ form, update }: Omit<SectionProps, 'fieldError'>) {
  const o = form.orchestration ?? {}
  const mode = o.reviewMode ?? 'builtin'
  const skillAgent = useOrchestrationSkillAgent()
  return (
    <section className="settings-section" id="set-orchestration">
      <h2>Субагенты</h2>
      <div className="set-rows">
        <Row label="Делегировать через харнесс"
          hint="У каждого исполнителя свой чат. В нём можно посмотреть работу и ответить на вопрос.">
          <Switch label="Показывать субагентов отдельными чатами" checked={(o.subagents ?? 'harness') === 'harness'}
            onChange={(v) => update({ ...form, orchestration: { ...o, subagents: v ? 'harness' : 'builtin' } })} />
          {skillAgent ? <InstallFile id={skillAgent} kind="skills" name="harness-orchestration" target="~/.gigacode/skills/harness-orchestration/SKILL.md" title="Навык оркестрации" action="Установить навык" />
            : <span className="set-hint">Навык оркестрации недоступен. Включите профиль GigaCode для установки.</span>}
        </Row>
        {o.planCheck !== undefined && (
          <Row label="Проверять, доделан ли план" hint="Агент закончил ход, а в его плане остались незакрытые пункты: harness один раз просит доделать их или объяснить, почему он остановился.">
            <Switch label="Проверять, доделан ли план" checked={o.planCheck !== false} onChange={(v) => update({ ...form, orchestration: { ...o, planCheck: v } })} />
          </Row>
        )}
        {o.subagentMcpExclude !== undefined && (
          <Row label="MCP-серверы субагентов" hint="Какие серверы получают субагенты — столбец «Субагенты» в разделе «MCP-серверы».">
            <Button size="sm" onClick={() => setState({ settingsCategory: 'MCP' })}>Открыть подключения</Button>
          </Row>
        )}
        {o.subagentRetention !== undefined && (
          <Row label="Оставлять закончивших субагентов в боковой панели" hint="Иначе закончивший субагент уходит в архив; его чат открывается по ссылке в чате агента.">
            <Switch label="Оставлять закончивших субагентов" checked={o.subagentRetention === 'keep'}
              onChange={(v) => update({ ...form, orchestration: { ...o, subagentRetention: v ? 'keep' : 'archive' } })} />
          </Row>
        )}
        <Row label="Ревью готовой задачи" wide hint={mode === 'builtin'
          ? 'Агент проверяет свою работу сам (или его команда для задач, если она это умеет).'
          : 'Когда агент сдал задачу, её проверяет отдельный агент-ревьюер другой моделью, в своём чате; замечания уходят обратно агенту.'}>
          <Segmented label="Ревью готовой задачи" value={mode} onChange={(v) => update({ ...form, orchestration: { ...o, reviewMode: v } })}
            options={[{ value: 'builtin', label: 'Агент сам' }, { value: 'harness', label: 'Отдельный ревьюер' }]} />
        </Row>
      </div>
      <Advanced id="orchestration">
        {o.maxSubagentDepth !== undefined && (
          <div className="set-rows">
            <Row label="Глубина субагентов" hint="Может ли субагент запускать своих субагентов. При 1 субагентов запускает только сам агент.">
              <Select label="Глубина субагентов" value={String(o.maxSubagentDepth)} onChange={(v) => update({ ...form, orchestration: { ...o, maxSubagentDepth: Number(v) } })}
                options={[{ value: '1', label: '1' }, { value: '2', label: '2' }, { value: '3', label: '3' }]} />
            </Row>
          </div>
        )}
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
  const entry = resolved ? catalog.find((m) => sameModel(m.id, resolved)) : undefined
  const area = useRef<HTMLTextAreaElement>(null)
  const tpl = r.promptTemplate ?? ''
  const insert = (v: string) => {
    const at = area.current?.selectionStart ?? tpl.length
    set({ promptTemplate: tpl.slice(0, at) + v + tpl.slice(at) })
  }
  return (
    <>
      <p className="set-note set-row-note">Ревьюер проверяет изменения в отдельном чате. Замечания возвращаются исполнителю.</p>
      <Row label="Модель ревьюера" hint={resolved ? <>уровень {grade}: <span className="mono">{entry?.label ?? resolved}</span>{entry?.available === false && <span className="field-warn"> · модели нет в каталоге, ревью пойдёт с моделью по умолчанию</span>}</> : 'Уровень не настроен: модель по умолчанию CLI.'}>
        <Select label="Уровень модели ревьюера" mono value={grade} onChange={(v) => set({ grade: v })} options={GRADES.map((g) => ({ value: g, label: g, hint: agent?.modelGrades[g] ?? 'не задан' }))} />
      </Row>
      <Row label="Режим ревьюера" hint="По умолчанию «План»: ревьюер только читает.">
        <Select label="Режим ревьюера" value={r.approvalMode ?? 'plan'} onChange={(v) => set({ approvalMode: v })}
          options={(agent?.approvalModes ?? ['plan']).map((m) => ({ value: m, label: modeShort(m), hint: agent?.approvalModeLabels?.[m] }))} />
      </Row>
      <Row label="Раундов ревью, не больше" hint="После последнего раунда придёт уведомление с замечаниями.">
        <Select label="Максимум раундов" value={String(r.maxRounds ?? 2)} onChange={(v) => set({ maxRounds: Number(v) })} options={[1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: String(n) }))} />
      </Row>
      <Row label="Промпт ревьюера" wide hint="Пусто: встроенный (ревью diff с базовой веткой, находки CRITICAL/HIGH/MEDIUM/LOW, VERDICT в конце).">
        <Textarea ref={area} mono rows={5} aria-label="Промпт ревьюера" value={tpl} onChange={(e) => set({ promptTemplate: e.target.value })} />
        <div className="chips">{REVIEW_VARS.map((v) => <Chip key={v} mono onClick={() => insert(v)} tip="Вставить в промпт">{v}</Chip>)}</div>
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
  const b = form.board
  if (!b) return null
  const set = (patch: Partial<BoardSettings>) => update({ ...form, board: { ...b, ...patch } })
  const cols = b.columns
  const setCol = (i: number, patch: Partial<BoardColumn>) => set({ columns: cols.map((c, j) => (j === i ? { ...c, ...patch } : c)) })
  const move = (i: number, d: -1 | 1) => { const next = [...cols]; [next[i], next[i + d]] = [next[i + d], next[i]]; set({ columns: next }) }
  const known = [...new Set([...tasks.map((t) => t.externalStatus).filter((x): x is string => !!x), ...cols.flatMap((c) => c.trackerStatuses), ...Object.keys(form.integrations?.tasks?.statusMap ?? {})])].sort()
  const reviewCol = cols.find((c) => c.status === 'review')
  const free = SEMANTIC.filter((s) => !cols.some((c) => c.status === s.value))
  return (
    <section className="settings-section" id="set-board">
      <h2>Доска</h2>
      <p className="set-note">Колонки и их порядок; у каждой свой внутренний статус и статусы трекера, которые в неё попадают при импорте.</p>
      <div className="board-cols">
        {cols.map((c, i) => (
          <div key={`${c.status}-${i}`} className="board-col-row">
            <div className="board-col-order">
              <IconButton size="sm" label="Выше" icon={<ArrowUp />} disabled={i === 0} onClick={() => move(i, -1)} />
              <IconButton size="sm" label="Ниже" icon={<ArrowDown />} disabled={i === cols.length - 1} onClick={() => move(i, 1)} />
            </div>
            <Input aria-label="Название колонки" value={c.label} invalid={!c.label.trim()} onChange={(e) => setCol(i, { label: e.target.value })} />
            <Select label="Статус колонки" value={c.status} onChange={(v) => setCol(i, { status: v as TaskStatus })}
              options={SEMANTIC.filter((s) => s.value === c.status || !cols.some((x) => x.status === s.value)).map((s) => ({ value: s.value, label: s.label }))} />
            <IconButton size="sm" label="Убрать колонку" icon={<X />} disabled={cols.length <= 1} onClick={() => set({ columns: cols.filter((_, j) => j !== i) })} />
            <div className="chips board-col-statuses" aria-label="Статусы трекера">
              {known.map((k) => (
                <Chip key={k} mono pressed={c.trackerStatuses.includes(k)}
                  onClick={() => setCol(i, { trackerStatuses: c.trackerStatuses.includes(k) ? c.trackerStatuses.filter((x) => x !== k) : [...c.trackerStatuses, k] })}>{k}</Chip>
              ))}
            </div>
            {b.moveSyncsTracker && (
              <div className="board-col-transition">
                <SuggestInput mono label={`Переход для «${c.label}»`} placeholder="переход: подбирается автоматически" value={b.columnTransitions?.[c.status] ?? ''}
                  suggestions={c.trackerStatuses} onChange={(v) => set({ columnTransitions: { ...b.columnTransitions, [c.status]: v } })} />
              </div>
            )}
          </div>
        ))}
      </div>
      {free.length > 0 && (
        <Button size="sm" icon={<Plus />} onClick={() => set({ columns: [...cols, { status: free[0].value, label: free[0].label[0].toUpperCase() + free[0].label.slice(1), trackerStatuses: [] }] })}>Добавить колонку</Button>
      )}
      <Advanced id="board">
      <div className="set-rows">
        <Row label="Когда агент закончил" hint="Карточка получает отметку агента в любом случае.">
          <Segmented label="Когда агент закончил" value={b.onWorkerDone ?? 'stay'} onChange={(v) => set({ onWorkerDone: v })}
            options={[{ value: 'stay' as const, label: 'Оставить в колонке' }, ...(reviewCol ? [{ value: 'review' as const, label: `Перенести в «${reviewCol.label}»` }] : [])]} />
        </Row>
        <Row label="Двигать задачу в трекере" hint="При переносе карточки (и при «Взять в работу»): переход подбирается автоматически из доступных в трекере.">
          <Switch label="Двигать задачу в трекере при переносе карточки" checked={!!b.moveSyncsTracker} onChange={(v) => set({ moveSyncsTracker: v })} />
        </Row>
      </div>
      </Advanced>
    </section>
  )
}

/** Explicit path, or «Авто: <the detected projects folder>»; changed with the folder picker. */
function ProjectsFolder({ value, onChange }: { value: string | null; onChange: (v: string | null) => void }) {
  const auto = useStore((s) => s.workspaces.find((w) => w.kind === 'root')?.path ?? null)
  const [picking, setPicking] = useState(false)
  return (
    <div className="auto-value">
      {value
        ? <span className="auto-text mono">{value}</span>
        : <span className="auto-text"><span className="muted">Авто: </span><span className="mono">{auto ?? 'не определена (нужно ≥ 2 проектов)'}</span></span>}
      <Button size="sm" variant="ghost" icon={<Pencil />} onClick={() => setPicking(true)}>Изменить</Button>
      {value && <Button size="sm" variant="ghost" onClick={() => onChange(null)}>Авто</Button>}
      {picking && <FolderPicker title="Папка с проектами" initial={value ?? auto} onClose={() => setPicking(false)} onPick={(p) => { setPicking(false); onChange(p) }} />}
    </div>
  )
}

/** «Чаты»: where projects live, how long chats stay, what happens after an interruption. */
function ChatsSection({ form, update }: Omit<SectionProps, 'fieldError'>) {
  const foldersOn = useFeature('folders')
  const [purge, setPurge] = useState<number | null>(null)
  const purgeDays = form.sessions?.purgeArchivedDays ?? 30
  const savePurge = (days: number) => update({ ...form, sessions: { ...form.sessions, purgeArchivedDays: days } })
  return (
    <section className="settings-section" id="set-chats">
      <h2>Папки и чаты</h2>
      <div className="set-rows">
        {foldersOn && form.workspaces !== undefined && (
          <Row label="Папка с проектами" hint="Стартовая папка агента: её чаты видны над списком проектов. Подойдёт и обычная папка без Git.">
            <ProjectsFolder value={form.workspaces?.root ?? null} onChange={(root) => update({ ...form, workspaces: { ...form.workspaces, root } })} />
          </Row>
        )}
        {form.sessions !== undefined && (
          <Row label="Автоархив неактивных чатов через" hint="Чаты без активности дольше этого уходят в архив. История сохраняется, вернуть чат можно на экране «Агенты».">
            <Select label="Автоархив неактивных чатов" value={!form.sessions.autoArchiveDays ? 'off' : String(form.sessions.autoArchiveDays)}
              onChange={(v) => update({ ...form, sessions: { ...form.sessions, autoArchiveDays: v === 'off' ? 0 : Number(v) } })}
              options={[{ value: 'off', label: 'выкл' }, { value: '1', label: '1 день' }, { value: '3', label: '3 дня' }, { value: '7', label: '7 дней' }, { value: '30', label: '30 дней' }]} />
          </Row>
        )}
        {form.sessions !== undefined && (
          <Row label="Удалять архив через" hint="Чаты в архиве дольше этого удаляются вместе с историей и логами. Закреплённые и привязанные к незакрытой задаче остаются.">
            <Select label="Удалять архив через" value={!(form.sessions.purgeArchivedDays ?? 30) ? 'off' : String(form.sessions.purgeArchivedDays ?? 30)}
              onChange={(v) => {
                const days = v === 'off' ? 0 : Number(v)
                if (days && (!purgeDays || days < purgeDays)) setPurge(days)
                else savePurge(days)
              }}
              options={[{ value: 'off', label: 'никогда' }, { value: '7', label: '7 дней' }, { value: '30', label: '30 дней' }, { value: '90', label: '90 дней' }]} />
          </Row>
        )}
        {form.recovery !== undefined && (
          <Row label="Продолжать прерванные сессии сами" hint="Включено: после перезапуска harness или компьютера прерванные ходы и сообщения, ждавшие в очереди, продолжаются без вопроса, окно восстановления не открывается. Выключено (по умолчанию): ничего не стартует само — откроется окно «Восстановление сессий» только с теми чатами, что работали в момент перезапуска.">
            <Switch label="Продолжать прерванные сессии автоматически" checked={!!form.recovery.autoResume} onChange={(v) => update({ ...form, recovery: { ...form.recovery, autoResume: v } })} />
          </Row>
        )}
      </div>
      {purge !== null && createPortal(<Modal title="Удалять архивные чаты раньше?" submitLabel="Подтвердить удаление" danger
        onClose={() => setPurge(null)} onSubmit={() => { savePurge(purge); setPurge(null) }}>
        <p>Архивные чаты старше {plural(purge, 'дня', 'дней', 'дней')} будут удалены вместе с историей и логами. Восстановить их нельзя.</p>
      </Modal>, document.body)}
      {/* rarely changed: what happens to an interrupted or silent agent */}
      <Advanced id="general">
      <div className="set-rows">
        {form.recovery !== undefined && (
          <Row label="Сообщение для продолжения" hint="Что получает агент, когда его прерванный ход продолжают." wide>
            <Textarea rows={2} aria-label="Сообщение для продолжения" value={form.recovery.message ?? ''} onChange={(e) => update({ ...form, recovery: { ...form.recovery, message: e.target.value } })} />
          </Row>
        )}
        {form.session?.revive && (
          <>
            <Row label="Если агент оборвался" hint="Ошибка или обрыв связи посреди работы: harness продолжает ту же сессию с того же места после пауз 30 с, 2, 5, 15 и 30 мин. После третьей неудачи придёт уведомление, попытки продолжатся; кончились — уведомление с кнопкой «Повторить».">
              <Select label="Если агент оборвался" value={String(form.session.revive.attempts)} onChange={(v) => update({ ...form, session: { ...form.session, revive: { ...form.session!.revive!, attempts: Number(v) } } })}
                options={[...new Set([0, 1, 3, 5, 10, form.session.revive.attempts])].map((n) => ({ value: String(n), label: n === 0 ? 'не продолжать, сразу уведомить' : n === 1 ? 'продолжить 1 раз' : `продолжить до ${n} раз` }))} />
            </Row>
            <Row label="Будить молчащего агента через" hint="Агент ничего не пишет и не выполняет команду. Долгая сборка или тесты считаются нормальной тишиной. Процесс останавливается, сессия продолжается с того же места.">
              <Select label="Будить молчащего агента через" value={String(form.session.revive.stallWakeMin)} onChange={(v) => update({ ...form, session: { ...form.session, revive: { ...form.session!.revive!, stallWakeMin: Number(v) } } })}
                options={[{ value: '0', label: 'не будить' }, ...[10, 15, 30, 60].map((m) => ({ value: String(m), label: `${m} мин` }))]} />
            </Row>
          </>
        )}
        {form.session?.stallSec !== undefined && (
            <Row label="«Нет вывода» через" hint="Работающий агент без единого события дольше этого считается зависшим: в боковой панели он попадёт в «Ждут вас», в чате появится предложение остановить.">
              <Select label="«Нет вывода» через" value={String(form.session.stallSec)} onChange={(v) => update({ ...form, session: { ...form.session, stallSec: Number(v) } })}
                options={[...new Set([30, 60, 120, 300, 600, 900, form.session.stallSec])].sort((x, y) => x - y).map((s) => ({ value: String(s), label: s < 60 ? `${s} с` : `${s / 60} мин` }))} />
            </Row>
        )}
      </div>
      </Advanced>
    </section>
  )
}

/** «Интерфейс»: kept in this browser, saved at once (no «Сохранить»). */
function InterfaceSection() {
  const scheme = useStore((s) => s.scheme)
  const [on, setOn] = useState(desktopNotifyOn)
  const supported = 'Notification' in window
  const denied = supported && Notification.permission === 'denied'
  return (
    <section className="settings-section" id="set-ui">
      <h2>Оформление и уведомления</h2>
      <p className="settings-section-note">Тема и уведомления меняются сразу в этом окне.</p>
      <div className="set-rows">
        <Row label="Тема">
          <Segmented label="Тема" value={scheme} onChange={(v) => setState({ theme: v })} options={[{ value: 'dark', label: 'Тёмная' }, { value: 'light', label: 'Светлая' }]} />
        </Row>
        <Row label="Уведомления на рабочем столе" hint={denied ? 'Браузер запретил уведомления для этой страницы: разрешите их в настройках сайта.' : 'Вопросы агентов, готовые задачи и ошибки, пока вкладка в фоне.'}>
          <Switch label="Уведомления на рабочем столе" checked={on} disabled={!supported || denied}
            onChange={(v) => void setDesktopNotify(v).then((res) => { setOn(res); if (v && !res) toast('Браузер не разрешил уведомления', 'error') })} />
        </Row>
      </div>
    </section>
  )
}

/** A file shipped with the harness (skill or command): written into ~/.gigacode only on an explicit, confirmed click. */
export function InstallFile({ id, kind, name, target, title, action, confirmOnOpen = false, onCancel }: { id: string; kind: 'skills' | 'commands'; name: string; target: string; title: string; action: string; confirmOnOpen?: boolean; onCancel?: () => void }) {
  const meta = useAgentMeta(id)
  const [confirm, setConfirm] = useState(confirmOnOpen)
  const key = `install:${id}:${kind}:${name}`
  const busy = !!useActionJob(key)
  const [error, setError] = useState<string | null>(null)
  const installOn = useFeature('skills-install')
  const state = meta?.[kind]?.[name]
  if (!installOn) return <span className="set-hint">Установка из интерфейса недоступна в этой версии сервера.</span>
  if (!meta || !state) return null
  const install = () => runAction(key, 'Устанавливаем файл', async () => {
    setError(null)
    await api('POST', `/agents/${encodeURIComponent(id)}/${kind}/install`, { name, force: state === 'different' || undefined })
    setConfirm(false)
    toast(`Установлено: ${title}`, 'ok')
    loadAgentMeta(id, true)
  }, { inline: true, onError: setError })
  return (
    <div className="install-cmd">
      {state === 'installed' ? <span className="ok-text"><CircleCheck className="ok" aria-hidden />{title}: установлен в GigaCode</span>
        : state === 'different' ? <span className="field-warn"><TriangleAlert aria-hidden />{title}: в GigaCode другая версия</span>
          : <span className="field-warn"><TriangleAlert aria-hidden />{title}: не установлен в GigaCode</span>}
      {state !== 'installed' && !confirm && <Button size="sm" onClick={() => setConfirm(true)}>{state === 'different' ? 'Обновить' : action}</Button>}
      {confirm && state !== 'installed' && (
        <div className="install-confirm" role="alertdialog" aria-label="Подтверждение установки">
          <span>Записать файл <span className="mono">{kind === 'skills' && name === 'harness-orchestration' ? meta.orchestrationSkillPath || target : target}</span>?{state === 'different' && ' Текущий файл будет перезаписан.'}</span>
          <Button size="sm" variant={state === 'different' ? 'danger' : 'primary'} className={state === 'different' ? 'btn-primary' : undefined} busy={busy} onClick={() => void install()}>
            {busy ? 'Записываем…' : state === 'different' ? 'Перезаписать' : 'Установить'}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setConfirm(false); setError(null); onCancel?.() }}>Отмена</Button>
          {error && <span className="field-error" role="alert">{error}</span>}
        </div>
      )}
    </div>
  )
}

/** «CLI не найден»: the path in plain words, a field to fix it and a check; the raw message under «Подробности». */
export function CliPathFix({ id, error, onChecked, initial }: { id: string; error: string; onChecked: () => void; initial?: string }) {
  const quoted = /"([^"]+)"/.exec(error)?.[1] ?? initial ?? ''
  const exe = quoted ? quoted.split(/[\\/]/).pop() : id
  const [path, setPath] = useState(quoted)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const check = async () => {
    setBusy(true)
    setErr(null)
    try {
      const saved = await api<Settings>('PUT', '/settings', { agents: { [id]: { command: path.trim() } } })
      if (saved) setState({ settings: saved })
      onChecked()
    } catch (e) {
      setErr(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="cli-fix">
      {error && <p className="status-error">{/not found|не найден/i.test(error) ? <>Не найден {exe}. Укажите, где он лежит, и нажмите «Проверить»:</> : 'Агент не запускается: проверьте путь и нажмите «Проверить».'}</p>}
      <div className="cli-fix-row">
        <Input mono aria-label="Путь к агенту" value={path} placeholder="Полный путь к исполняемому файлу" onChange={(e) => setPath(e.target.value)} />
        <Button disabled={busy || !path.trim()} onClick={() => void check()}>{busy ? 'Проверяем…' : 'Проверить'}</Button>
      </div>
      {err && <p className="field-error">{err}</p>}
      {error && <Disclosure className="cli-raw" summary={<span className="muted">Подробности</span>}><pre className="mono">{error}</pre></Disclosure>}
    </div>
  )
}

/**
 * «Проверка перед «готово»»: the project's own command (tests, lint) that the harness runs in the agent's worktree once it
 * reports — a failure goes back to the agent with the output. One per project; «Проверить сейчас» runs it on the project.
 */
function ChecksCard({ form, update }: { form: Settings; update: (s: Settings) => void }) {
  const workspaces = useStore((s) => s.workspaces).filter((w) => !w.kind)
  const c = form.checks!
  const setCmd = (id: string, v: string) => update({ ...form, checks: { ...c, byWorkspace: { ...c.byWorkspace, [id]: v } } })
  const [runs, setRuns] = useState<Record<string, { busy?: boolean; ok?: boolean; code?: number | null; output?: string; ms?: number }>>({})
  const tryNow = async (id: string) => {
    setRuns((r) => ({ ...r, [id]: { busy: true } }))
    const res = await tryApi<{ ok: boolean; code: number | null; output: string; ms: number }>('POST', '/checks/run', { workspaceId: id, command: c.byWorkspace[id] })
    setRuns((r) => ({ ...r, [id]: res ?? {} }))
  }
  return (
    <section className="settings-section project-checks">
      <h2>Проверки проектов</h2>
      <p className="set-note">Укажите команду тестов или линтера для нужных проектов. Если проверка не пройдёт, агент получит вывод для исправления.</p>
      {workspaces.length === 0 && <p className="muted">Добавьте проект, и здесь появится поле для его проверки.</p>}
      <div className="set-rows">
        {workspaces.map((w) => {
          const cmd = c.byWorkspace[w.id] ?? ''
          const sug = c.suggested?.[w.id]
          const run = runs[w.id]
          return (
            <Row key={w.id} label={w.name} hint={!cmd && sug ? <button type="button" className="link-btn" onClick={() => setCmd(w.id, sug)}>Подставить: <span className="mono">{sug}</span></button> : undefined}>
              <div className="check-row">
                <Input mono aria-label={`Проверка ${w.name}`} value={cmd} placeholder={sug ?? 'Команда проверки'} onChange={(e) => setCmd(w.id, e.target.value)} />
                <Button size="sm" disabled={!cmd.trim() || run?.busy} onClick={() => void tryNow(w.id)}>{run?.busy ? 'Идёт…' : 'Проверить'}</Button>
              </div>
              {run && !run.busy && run.ok !== undefined && (
                <Disclosure className="check-result" summary={<span className={run.ok ? 'ok-text' : 'field-error'}>{run.ok ? 'Прошла' : run.code == null ? 'Не прошла' : `Не прошла (код ${run.code})`} · {Math.round((run.ms ?? 0) / 1000)} с</span>}>
                  <pre className="mono">{run.output?.trim() || '(нет вывода)'}</pre>
                </Disclosure>
              )}
            </Row>
          )
        })}
        {workspaces.length > 0 && (
          <Row label="Попыток исправить" hint="После последней попытки придёт уведомление.">
            <Select label="Попыток исправить" value={String(c.maxRounds)} onChange={(v) => update({ ...form, checks: { ...c, maxRounds: Number(v) } })}
              options={[1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: String(n) }))} />
          </Row>
        )}
      </div>
    </section>
  )
}

/** Per-section «Расширенные»: closed by default, remembered in this browser. */
function Advanced({ id, children }: { id: string; children: ReactNode }) {
  const key = `harness.settings.adv.${id}`
  const [open, setOpen] = useState(() => { try { return localStorage.getItem(key) === '1' } catch { return false } })
  const searching = useContext(Searching)
  return (
    <Disclosure className="settings-adv" open={open || searching} onToggle={(v) => { setOpen(v); try { localStorage.setItem(key, v ? '1' : '0') } catch { /* not remembered */ } }}
      summary={<span>Расширенные настройки</span>}>
      {children}
    </Disclosure>
  )
}

/** A value the harness found by itself: «Авто: …» with «Изменить». */
function AutoValue({ value, mono, open, onToggle }: { value: string; mono?: boolean; open: boolean; onToggle: () => void }) {
  return (
    <div className="auto-value">
      <span className="auto-text"><span className="muted">Авто: </span><span className={mono ? 'mono' : undefined}>{value}</span></span>
      <Button size="sm" variant="ghost" icon={<Pencil />} onClick={onToggle} aria-expanded={open}>{open ? 'Скрыть' : 'Изменить'}</Button>
    </div>
  )
}

