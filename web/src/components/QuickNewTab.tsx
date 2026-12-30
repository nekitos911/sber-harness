import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { QuickTabTools } from './QuickTabTools'
import { ArrowLeft, Bot, Check, ChevronRight, SquareTerminal, FileText, MessageSquare, MessageSquarePlus, Plus, Search, Settings2 } from 'lucide-react'
import gigacode from '../icons/giga-desktop.svg'
import { api, qs, ApiError, errorText } from '../api'
import { activateTab, openDialog, openScreen, openSession, openTab, setState, tabKey, toast, useFeature, useStore, wtKey, type Tab } from '../store'
import { newChat, newTerminal, sessionActionKey, workspaceFor } from '../lib/actions'
import { useSettings } from '../lib/agents'
import { basename } from '../lib/format'
import { useActionJob } from '../lib/jobs'
import { catalogModel, modelChoices, pickerModels } from '../lib/models'
import { listedChat } from '../lib/pending'
import { duplicateChatLabels } from '../lib/workContext'
import type { AgentInfo, ModelEntry } from '../types'
import { REQUEST_PLACEHOLDER, useComposerSuggest } from './chat/Suggest'
import { Button, Popover } from './ui'
import { useActiveRow, useListNav } from './ui/listNav'
import './quick-new-tab.css'

type Props = {
  cwd: string
  tabs: Tab[]
  describe: (tab: Tab) => { title: string; hint: string; icon: ReactNode }
}

type Draft = { choice: string; text: string; filter: string }

export function QuickNewTab(props: Props) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [drafts] = useState(() => new Map<string, Draft>())
  const [open, setOpen] = useState(false)
  const creating = useRef(false)
  const close = () => setOpen(false)
  return <>
    <button ref={anchor} type="button" className="icon-btn quick-tab-add" aria-label="Новая вкладка в этом дереве"
      aria-haspopup="dialog" aria-expanded={open} data-tip={open ? undefined : 'Новая вкладка'}
      onClick={() => setOpen(!open)} onKeyDown={e => {
        if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true) }
      }}><Plus aria-hidden /></button>
    <Popover anchor={anchor} open={open} onClose={close} label="Новая вкладка" className="quick-tab">
      {open && <QuickTabContent key={props.cwd} {...props} drafts={drafts} close={close} markdown={() => {
        if (creating.current) return
        creating.current = true
        void createMarkdown(props.cwd).catch(e => toast(errorText(e), 'error')).finally(() => { creating.current = false })
      }} />}
    </Popover>

  </>
}

function useFiles(cwd: string, query: string) {
  const enabled = useFeature('fs-search')
  const key = enabled && query.length >= 2 ? JSON.stringify([cwd, query]) : ''
  const [result, setResult] = useState<{ key: string; paths: string[]; error?: boolean }>()
  useEffect(() => {
    if (!key) return
    const request = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const files = await api<{ path: string }[]>('GET', '/fs/search' + qs({ cwd, q: query, limit: 20 }), undefined, { signal: request.signal })
        if (!request.signal.aborted) setResult({ key, paths: files.map(f => f.path) })
      } catch {
        if (!request.signal.aborted) setResult({ key, paths: [], error: true })
      }
    }, 160)
    return () => { window.clearTimeout(timer); request.abort() }
  }, [key, cwd, query])
  return { pending: !!key && result?.key !== key, result: result?.key === key ? result : undefined }
}

function QuickTabContent({ cwd, tabs, describe, close, markdown, drafts }: Props & { close: () => void; markdown: () => void; drafts: Map<string, Draft> }) {
  const [input, setInput] = useState('')
  const [panel, setPanel] = useState<string | null>(null)
  const root = useStore(st => st.workspaces.some(w => w.kind === 'root' && wtKey(w.path) === wtKey(cwd)))
  const id = useId()
  const query = input.trim().toLowerCase()
  const { result, pending } = useFiles(cwd, query)
  const sessions = useStore(s => s.sessions)
  const agents = useStore(s => s.agents)
  const preferred = useStore(s => s.defaultAgent)
  const settings = useSettings()
  const workspaceId = workspaceFor(cwd) ?? undefined
  const where = { cwd, workspaceId }
  const chatJob = useActionJob(sessionActionKey('chat', where))
  const termJob = useActionJob(sessionActionKey('terminal', where))
  const enabled = agents.filter(a => a.enabled).sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred))
  const recent = useMemo(() => {
    const labels = duplicateChatLabels(sessions)
    const opened = new Set(tabs.flatMap(t => t.kind === 'session' ? [t.id] : []))
    return sessions.filter(s => listedChat(s) && !s.continuedTo && !opened.has(s.id) && wtKey(s.worktreePath || s.cwd) === wtKey(cwd))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .map(({ id, title, agent }) => ({ id, title: labels.get(id) || title || id, agent }))
  }, [sessions, tabs, cwd])
  const matches = (text: string) => text.toLowerCase().includes(query)
  const rows = !query ? [] : [
    ...tabs.map(tab => ({
      ...describe(tab), group: 'Открытые вкладки', run: () => activateTab(cwd, tabKey(tab)),
    })).filter(r => matches(r.title + ' ' + r.hint)),
    ...recent.filter(s => matches(s.title + ' ' + s.agent)).slice(0, 20).map(s => ({
      title: s.title, hint: s.agent, icon: <MessageSquare />, group: 'Недавние чаты', run: () => openSession(s.id),
    })),
    ...(result?.paths ?? []).filter(path => !tabs.some(t => t.kind === 'file' && t.path === path)).map(path => ({
      title: basename(path), hint: path, icon: <FileText />, group: 'Файлы', run: () => openTab({ kind: 'file', cwd, path }),
    })),
  ]
  const run = (action: () => void) => { close(); action() }
  const nav = useListNav(rows.map(row => row.title), () => false, i => run(rows[i].run), query ? 0 : -1)
  useActiveRow(id, nav.revealIndex)
  return <>
    <div className="search quick-tab-search">
      <Search aria-hidden />
      <input className="input" type="search" role="combobox" aria-expanded="true" aria-controls={id} aria-autocomplete="list"
        aria-activedescendant={nav.active >= 0 ? `${id}-${nav.active}` : undefined}
        aria-label="Поиск по вкладкам, чатам и файлам" placeholder="Вкладки, чаты и файлы" value={input}
        onChange={e => { setPanel(null); setInput(e.target.value); nav.setActive(e.target.value.trim() ? 0 : -1) }}
        onKeyDown={e => nav.onKeyDown(e, { typeahead: false })} />
    </div>
    {!query && <QuickTabTools markdown={markdown} where={where} busy={!!termJob} close={close} />}
    {!query && <div className="quick-tab-agents">
      <h3 className="ellipsis" data-tip={cwd}>Новый чат · {root ? 'Общая папка' : basename(cwd)}</h3>

      {enabled.map(agent => {
        const { models: catalog } = modelChoices(pickerModels(agent.models, settings?.agents[agent.id]?.models))
        return <AgentRow key={agent.id} agent={agent} catalog={catalog} where={where} close={close}
          drafts={drafts} open={panel === agent.id} setPanel={setPanel}
          chatBusy={!!chatJob} terminalBusy={!!termJob} />
      })}
      {!enabled.length && <p>Нет включённых агентов. Проверьте настройки агентов.</p>}
      {chatJob && <p role="status">{chatJob.error || 'Создаём чат…'}</p>}
    </div>}
    {!query && <Button className="quick-tab-custom" variant="ghost" icon={<MessageSquarePlus />} onClick={() => run(() => openDialog({ kind: 'chat', ...where }))}>Новый чат с настройками…</Button>}
    {!query && <Button className="quick-tab-settings" variant="ghost" icon={<Settings2 />} onClick={() => run(() => {
      openScreen('settings')
      setState({ settingsCategory: 'Агенты', settingsModelAgent: null })
    })}>Настройки агентов</Button>}
    <div id={id} role="listbox" aria-label="Вкладки, чаты и файлы" className="quick-tab-results">
      {rows.map((row, i) => <div key={i} role="presentation">
        {rows[i - 1]?.group !== row.group && <h3 aria-hidden>{row.group}</h3>}
        <div id={`${id}-${i}`} role="option" aria-selected={nav.active === i} data-tip={row.hint}
          onMouseMove={() => nav.hover(i)} onClick={() => run(row.run)}>
          {row.icon}<span className="ellipsis">{row.title}</span>
          {row.hint.split('\n')[0] !== row.title && <small className="ellipsis">{row.hint.split('\n')[0]}</small>}
        </div>
      </div>)}
    </div>
    {query && <p role="status">{pending ? 'Поиск по файлам…' : result?.error ? 'Поиск по файлам недоступен' : !rows.length ? 'Совпадений нет' : null}</p>}
  </>
}

interface AgentRowProps {
  drafts: Map<string, Draft>
  agent: AgentInfo
  catalog: ModelEntry[]
  where: { cwd: string; workspaceId?: string }
  chatBusy: boolean
  terminalBusy: boolean
  close: () => void
}

function AgentRow(props: AgentRowProps & { open: boolean; setPanel: (agent: string | null) => void }) {
  const { agent, where, close, chatBusy, open, setPanel } = props
  const anchor = useRef<HTMLButtonElement>(null)
  const initialFocus = useRef<HTMLElement | null>(null)
  const hover = useRef<number | undefined>(undefined)
  const cancelHover = () => window.clearTimeout(hover.current)
  useEffect(() => cancelHover, [])
  const show = () => {
    cancelHover()
    if (open) {
      anchor.current?.closest('.quick-tab')?.querySelector<HTMLElement>('.quick-agent-panel input, .quick-agent-panel textarea')?.focus()
      return
    }
    initialFocus.current = null
    setPanel(agent.id)
  }
  const back = () => {
    setPanel(null)
    anchor.current?.focus({ preventScroll: true })
  }
  return <div className="quick-tab-agent">
    <button type="button" className="quick-agent-start" disabled={chatBusy} aria-label={`Начать чат · ${agent.label}`}
      data-tip="Начать чат с настройками по умолчанию"
      onKeyDown={e => { if (e.key === 'ArrowRight') { e.preventDefault(); show() } }}
      onClick={() => {
        close()
        void newChat(where, undefined, { agent: agent.id })
      }}>
      {agent.launcher === 'gigacode' ? <img alt="" width={16} height={16} src={gigacode} /> : <Bot aria-hidden />}
      <span className="ellipsis grow">{agent.label}</span>
    </button>
    <button ref={anchor} type="button" className="icon-btn quick-agent-options"
      aria-label={`Модель и первое сообщение · ${agent.label}`} aria-expanded={open} aria-haspopup="dialog"
      onPointerEnter={e => {
        if (open || e.pointerType !== 'mouse' || e.buttons) return
        cancelHover()
        hover.current = window.setTimeout(() => {
          // Preview without moving focus out of the parent search field.
          const focused = document.activeElement
          if (focused?.closest('.quick-agent-panel')) return
          initialFocus.current = focused instanceof HTMLElement ? focused : anchor.current
          setPanel(agent.id)
        }, 200)
      }}
      onPointerLeave={cancelHover} onPointerCancel={cancelHover}
      onClick={show} onKeyDown={e => { if (e.key === 'ArrowRight') { e.preventDefault(); show() } }}>
      <ChevronRight aria-hidden />
    </button>
    <Popover anchor={anchor} placement="beside-parent" open={open} initialFocus={initialFocus} onClose={() => setPanel(null)}
      label={`Новый чат · ${agent.label}`} className="quick-agent-panel">
      {open && <AgentLaunch {...props} back={back} focusOnOpen={!initialFocus.current} />}
    </Popover>
  </div>
}

function AgentLaunch({ agent, catalog, where, chatBusy, terminalBusy, close, back, drafts, focusOnOpen }: AgentRowProps & { back: () => void; focusOnOpen: boolean }) {
  const key = JSON.stringify([wtKey(where.cwd), agent.id])
  const [filter, setFilter] = useState(() => drafts.get(key)?.filter ?? '')
  const [choice, setChoice] = useState(() => drafts.get(key)?.choice ?? '')
  const [text, setText] = useState(() => drafts.get(key)?.text ?? '')
  const [caret, setCaret] = useState(text.length)
  useEffect(() => {
    if (choice || text || filter) drafts.set(key, { choice, text, filter })
    else drafts.delete(key)
  }, [drafts, key, choice, text, filter])
  const input = useRef<HTMLTextAreaElement>(null)
  const search = useRef<HTMLInputElement>(null)
  useEffect(() => { if (focusOnOpen) (search.current ?? input.current)?.focus({ preventScroll: true }) }, [focusOnOpen])
  const id = useId()
  const standard = catalogModel(agent.defaultModel, catalog)
  const chosen = choice ? catalog.find(m => m.id === choice) : standard
  const invalid = !!choice && !chosen
  const match = filter.trim().toLowerCase()
  const options = standard ? [standard, ...catalog.filter(m => m !== standard)]
    : [{ id: '', label: 'Настройки агента' }, ...catalog]
  const models = options.filter(m => !match || (m.id + ' ' + (m.label || '')).toLowerCase().includes(match))
  const pick = (m: ModelEntry) => setChoice(m === standard ? '' : m.id)
  const nav = useListNav(models.map(m => m.label || m.id), () => false, i => pick(models[i]))
  useActiveRow(id, nav.revealIndex)
  const suggest = useComposerSuggest({ input, text, caret, cwd: where.cwd, agentId: agent.id, onInsert: (start, end, value) => {
    const position = start + value.length
    setText(text.slice(0, start) + value + text.slice(end))
    setCaret(position)
    requestAnimationFrame(() => input.current?.setSelectionRange(position, position))
  } })
  const start = () => {
    if (!chatBusy && !invalid) void newChat(where, text.trim() || undefined, {
      agent: agent.id, model: choice || undefined, onCreated: () => { drafts.delete(key); close() },
    })
  }
  return <>
    <div className="row">
      <button type="button" className="icon-btn" aria-label="К агентам" onClick={back}><ArrowLeft aria-hidden /></button>
      <strong className="ellipsis grow">{agent.label}</strong>
      <span className="ellipsis muted" data-tip={where.cwd}>{basename(where.cwd)}</span>
    </div>
    {(!!catalog.length || invalid) && <>
      <div className="search">
        <Search aria-hidden />
        <input ref={search} type="search" className="input" placeholder="Поиск модели" aria-label="Поиск модели" role="combobox"
          aria-controls={id} aria-expanded="true" aria-activedescendant={nav.active >= 0 ? id + '-' + nav.active : undefined}
          value={filter} onChange={e => { setFilter(e.target.value); nav.setActive(0) }}
          onKeyDown={e => nav.onKeyDown(e, { typeahead: false })} />
      </div>
      <div role="listbox" aria-label="Модели" id={id} className="quick-agent-models">
        {models.map((m, i) => <button key={m.id} role="option" type="button"
          aria-selected={!invalid && m.id === (chosen?.id ?? '')} data-active={nav.active === i || undefined} id={id + '-' + i}
          data-tip={m.description || m.id}
          onClick={() => pick(m)} onPointerMove={() => nav.hover(i)}>
          <span className="ellipsis grow">{m.label || m.id}</span>
          {options[0] === m && <small className="muted">По умолчанию</small>}
          {!invalid && m.id === (chosen?.id ?? '') && <Check aria-hidden />}
        </button>)}
        {!models.length && <p>Нет подходящих моделей</p>}
      </div>
      {match && !invalid && !models.some(m => m.id === (chosen?.id ?? '')) &&
        <button type="button" className="btn btn-ghost btn-sm" aria-label="Показать выбранную модель"
          onClick={() => { setFilter(''); nav.setActive(Math.max(0, options.findIndex(m => m.id === (chosen?.id ?? '')))); search.current?.focus() }}>
          <Check aria-hidden /><span className="ellipsis">Выбрано · {chosen?.label || chosen?.id || 'Настройки агента'}</span>
        </button>}
    </>}
    <textarea ref={input} className="textarea" rows={3} value={text} placeholder={REQUEST_PLACEHOLDER}
      aria-label="Первое сообщение" onChange={e => { setText(e.target.value); setCaret(e.target.selectionStart) }}
      onSelect={e => setCaret(e.currentTarget.selectionStart)} onKeyDown={e => {
        if (suggest.onKeyDown(e) || e.nativeEvent.isComposing) return
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); start() }
      }} />
    {suggest.popover}
    {invalid && <span role="alert">Модели <bdi>{choice}</bdi> нет в каталоге. Выберите другую.</span>}
    <div className="row">
      {agent.launcher !== 'mock' && <Button size="sm" variant="ghost" icon={<SquareTerminal />}
        disabled={terminalBusy || !!text.trim() || !!choice}
        tip="Интерактивный CLI использует свои настройки. Откройте его до выбора модели и ввода запроса."
        onClick={() => { close(); void newTerminal(where, undefined, agent.id) }}>Открыть CLI</Button>}
      <Button size="sm" variant="primary" disabled={chatBusy || invalid} onClick={start}>Начать чат</Button>
    </div>
  </>
}

async function createMarkdown(cwd: string) {
  // PUT without a version creates exclusively. Do not retry an uncertain network result.
  let path = 'untitled.md'
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await api('PUT', '/fs/file', { cwd, path, content: '' })
      openTab({ kind: 'file', cwd, path })
      return
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409 || attempt === 3) throw error
      const entries = await api<Array<{ name: string }>>('GET', '/fs/list' + qs({ cwd }))
      const names = new Set(entries.map(f => f.name.toLowerCase()))
      if (!names.has(path)) throw error
      let n = 2
      while (names.has('untitled-' + n + '.md')) n++
      path = 'untitled-' + n + '.md'
    }
  }
}
