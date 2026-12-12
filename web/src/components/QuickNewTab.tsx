import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { QuickTabTools } from './QuickTabTools'
import { Bot, ChevronRight, FileText, MessageSquare, MessageSquarePlus, Plus, Search, Settings2 } from 'lucide-react'
import gigacode from '../icons/giga-desktop.svg'
import { api, qs, ApiError, errorText } from '../api'
import { activateTab, openDialog, openScreen, openSession, openTab, setState, tabKey, toast, useFeature, useStore, wtKey, type Tab } from '../store'
import { newChat, sessionActionKey, workspaceFor } from '../lib/actions'
import { useSettings } from '../lib/agents'
import { basename } from '../lib/format'
import { useActionJob } from '../lib/jobs'
import { pickerModels } from '../lib/models'
import { listedChat } from '../lib/pending'
import { Button, MenuButton, Popover } from './ui'
import { useActiveRow, useListNav } from './ui/listNav'
import './quick-new-tab.css'

type Props = {
  cwd: string
  tabs: Tab[]
  describe: (tab: Tab) => { title: string; hint: string; icon: ReactNode }
}

export function QuickNewTab(props: Props) {
  const anchor = useRef<HTMLButtonElement>(null)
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
      {open && <QuickTabContent {...props} close={close} markdown={() => {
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

function QuickTabContent({ cwd, tabs, describe, close, markdown }: Props & { close: () => void; markdown: () => void }) {
  const [input, setInput] = useState('')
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
    const opened = new Set(tabs.flatMap(t => t.kind === 'session' ? [t.id] : []))
    return sessions.filter(s => listedChat(s) && !s.continuedTo && !opened.has(s.id) && wtKey(s.worktreePath || s.cwd) === wtKey(cwd))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
  }, [sessions, tabs, cwd])
  const matches = (text: string) => text.toLowerCase().includes(query)
  const rows = !query ? [] : [
    ...tabs.map(tab => ({
      ...describe(tab), group: 'Открытые вкладки', run: () => activateTab(cwd, tabKey(tab)),
    })).filter(r => matches(r.title + ' ' + r.hint)),
    ...recent.filter(s => matches(s.title + ' ' + s.agent)).slice(0, query ? 20 : 5).map(s => ({
      title: s.title || s.id, hint: s.agent, icon: <MessageSquare />, group: 'Недавние чаты', run: () => openSession(s.id),
    })),
    ...(result?.paths ?? []).filter(path => !tabs.some(t => t.kind === 'file' && t.path === path)).map(path => ({
      title: basename(path), hint: path, icon: <FileText />, group: 'Файлы', run: () => openTab({ kind: 'file', cwd, path }),
    })),
  ]
  const run = (action: () => void) => { close(); action() }
  const nav = useListNav(rows.map(row => row.title), () => false, i => run(rows[i].run), query ? 0 : -1)
  useActiveRow(id, nav.active)
  return <>
    <div className="search quick-tab-search">
      <Search aria-hidden />
      <input className="input" type="search" role="combobox" aria-expanded="true" aria-controls={id} aria-autocomplete="list"
        aria-activedescendant={nav.active >= 0 ? `${id}-${nav.active}` : undefined}
        aria-label="Поиск по вкладкам, чатам и файлам" placeholder="Вкладки, чаты и файлы" value={input}
        onChange={e => { setInput(e.target.value); nav.setActive(e.target.value.trim() ? 0 : -1) }}
        onKeyDown={e => nav.onKeyDown(e, { typeahead: false })} />
    </div>
    {!query && <QuickTabTools markdown={markdown} where={where} busy={!!termJob} close={close} />}
    {!query && <div className="quick-tab-agents">
      <h3 className="ellipsis" data-tip={cwd}>Новый чат · {root ? 'Общая папка' : basename(cwd)}</h3>

      {enabled.map(agent => {
        const catalog = pickerModels(agent.models, settings?.agents[agent.id]?.models)
        const start = (model?: string) => run(() => void newChat(where, undefined, { agent: agent.id, model }))
        return <div key={agent.id} className="quick-tab-agent">
          <button type="button" disabled={!!chatJob} aria-label={`Начать чат · ${agent.label}`}
            onClick={() => start()}>
            {agent.launcher === 'gigacode' ? <img alt="" width={16} height={16} src={gigacode} /> : <Bot aria-hidden />}<span className="ellipsis">{agent.label}</span>
          </button>
          {!!catalog.length && <MenuButton label={`Начать чат с моделью · ${agent.label}`} icon={<ChevronRight />}
            items={catalog.map(m => ({ label: m.label || m.id, disabled: !!chatJob || m.available === false, onSelect: () => start(m.id) }))} />}
        </div>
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
          onMouseMove={() => nav.setActive(i)} onClick={() => run(row.run)}>
          {row.icon}<span className="ellipsis">{row.title}</span>
          {row.hint.split('\n')[0] !== row.title && <small className="ellipsis">{row.hint.split('\n')[0]}</small>}
        </div>
      </div>)}
    </div>
    {query && <p role="status">{pending ? 'Поиск по файлам…' : result?.error ? 'Поиск по файлам недоступен' : !rows.length ? 'Совпадений нет' : null}</p>}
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
