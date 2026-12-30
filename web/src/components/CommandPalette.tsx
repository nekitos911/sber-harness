import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Bot, FileText, FolderOpen, GitPullRequest, FolderPlus, GitBranch, GitBranchPlus, Inbox, MessageSquare, Moon, PanelLeft, PanelRight, Search, Settings, Slash, SquareKanban, SquareTerminal } from 'lucide-react'
import { togglePanel, activeTabOfView, getState, hasFeature, openDialog, openScreen, openSession, openTab, openTask, openWorktreeOverview, setDraft, setState, useFeature, useStore, wtKey, type State } from '../store'
import { api, qs } from '../api'
import { useAgentMeta, useSettings } from '../lib/agents'
import { loadDraft, saveDraft } from '../lib/draft'
import { basename } from '../lib/format'
import { useActionJob } from '../lib/jobs'
import { paletteMatch } from '../lib/paletteSearch'
import { loadWorktreesOf, openSearchHit } from '../ws'
import { chatHidden, filteredOut, hiddenProjectIds } from '../lib/sidebarPrefs'
import { useSbPrefs } from './WorkspaceParams'
import { StatusIcon } from './bits'
import { currentWhere, newChat, newTerminal, sessionActionKey } from '../lib/actions'
import { chatPlaces, duplicateChatLabels, newChatPlace, projectLabels } from '../lib/workContext'
import { useGit } from '../lib/git'
import { builtInLabel } from '../lib/workerName'
import { useListNav } from './ui/listNav'
import { useCompact, useRail } from '../lib/useMedia'

const dialogWhere = () => {
  const w = currentWhere()
  return { cwd: w.cwd ?? undefined, workspaceId: w.workspaceId ?? undefined }
}

const sections = ['Команды', 'Чаты', 'Сообщения', 'Задачи', 'Проекты', 'Рабочие деревья', 'Файлы', 'Настройки', 'Slash-команды'] as const
interface MessageResults { items: { sessionId: string; messageId: string; text: string }[]; partial: boolean }
type Section = typeof sections[number]
interface Command { id: string; label: string; hint?: string; section?: Section; workspaceId?: string | null; icon: ReactNode; run: () => void }

const settingsSections: [State['settingsCategory'], string, string][] = [
  ['Рабочее место', 'Рабочее пространство', 'тема оформление история чатов'],
  ['Агенты', 'GigaCode', 'CLI агенты модели ACP'],
  ['Субагенты', 'Оркестрация', 'исполнители ревью проверки модели'],
  ['MCP', 'Инструменты и расширения', 'MCP навыки команды skills hooks'],
  ['Задачи и Git', 'Проекты и Git', 'рабочие деревья ветки проверки'],
  ['tasks-connection', 'Интеграции', 'OneWork SourceControl трекер задачи Git PR'],
  ['Безопасность', 'Безопасность', 'разрешения песочница'],
  ['Диагностика', 'Диагностика', 'ошибки процессы очередь восстановление'],
]

function highlight(label: string, offsets: Set<number>) {
  const runs: { at: number; text: string; marked: boolean }[] = []
  for (let i = 0; i < label.length; i++) {
    const marked = offsets.has(i)
    const last = runs[runs.length - 1]
    if (last?.marked === marked) last.text += label[i]
    else runs.push({ at: i, text: label[i], marked })
  }
  return runs.map(run => run.marked ? <mark key={run.at}>{run.text}</mark> : run.text)
}

export function CommandPalette({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const where = currentWhere()
  const chatJob = useActionJob(sessionActionKey('chat', where))
  const termJob = useActionJob(sessionActionKey('terminal', where))
  const sessions = useStore((s) => s.sessions)
  const tasks = useStore((s) => s.tasks)
  const workspaces = useStore((s) => s.workspaces)
  const worktrees = useStore((s) => s.worktrees)
  const active = useStore(activeTabOfView)
  const rail = useRail()
  const compact = useCompact()
  const view = useStore(s => s.view)
  const chat = sessions.find(s => `s:${s.id}` === active && s.kind === 'chat' && !s.archived && !s.virtual && !s.continuedTo && !s.userInputRestriction)
  const settings = useSettings()
  const agentMeta = useAgentMeta(chat?.agent)
  const fileSearchOn = useFeature('fs-search')
  const [q, setQ] = useState('')
  const prefs = useSbPrefs()
  const names = useMemo(() => projectLabels(workspaces, prefs.projectNames), [workspaces, prefs.projectNames])
  const placeOf = useMemo(() => chatPlaces(workspaces, worktrees, names), [workspaces, worktrees, names])
  const duplicates = useMemo(() => duplicateChatLabels(sessions), [sessions])
  const root = workspaces.find(w => w.kind === 'root')
  const rootJob = useActionJob(sessionActionKey('chat', { cwd: root?.path }))
  const jobFor = (id: string) => id === 'chat' ? chatJob : id === 'chat-root' ? rootJob : id === 'term' ? termJob : undefined
  const git = useGit(where.cwd)
  const target = where.cwd ? placeOf({ ...where, cwd: where.cwd }) : undefined
  const place = where.cwd && newChatPlace(where.cwd, target?.workspace, target?.tree, git?.status?.branch, target?.name)
  const destination = place ? [place.name, place.branch].filter(Boolean).join(' · ') : undefined
  const project = view.kind === 'wt' && !hiddenProjectIds(workspaces, prefs).has(where.workspaceId ?? '')
    ? workspaces.find(w => w.id === where.workspaceId) : undefined
  const [messageMode, setMessageMode] = useState(false)
  const [messages, setMessages] = useState<MessageResults | 'loading' | 'error'>()
  const request = useRef<AbortController | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const visible = useMemo(() => {
    if (!messageMode || !project) return []
    const now = Date.now()
    const trees = new Map((worktrees[project.id] ?? []).map(w => [wtKey(w.path), w]))
    return sessions.filter(s => {
      if (s.workspaceId !== project.id || s.kind !== 'chat' || s.archived || s.sidebarHidden || s.system ||
          s.origin || s.parentId || s.virtual || s.ephemeral || s.continuedTo || s.continuityRootId) return false
      if (s.pinnedAt || active === 's:' + s.id) return true
      if (chatHidden(prefs, s, now, false, false, s.status === 'running')) return false
      const path = wtKey(s.worktreePath || s.cwd)
      const tree = trees.get(path)
      return !filteredOut(prefs, { main: tree?.main ?? path === wtKey(project.path), sleeping: !!tree?.meta?.sleeping,
        detached: !!tree?.detached || (!tree?.branch && !!tree?.head), createdBy: tree?.meta?.createdBy ?? tree?.createdBy,
        empty: false, chats: true })
    }).sort((a, b) => b.lastActivityAt - a.lastActivityAt)
  }, [messageMode, project, sessions, worktrees, prefs, active])
  const clearMessages = () => { request.current?.abort(); setMessages(undefined) }
  useEffect(() => {
    setMessages(undefined)
    return () => request.current?.abort()
  }, [project?.id])
  const validQuery = q.trim().length >= 3 && q.trim().length <= 180
  const findMessages = async () => {
    if (!project || !validQuery || messages === 'loading') return
    const controller = new AbortController()
    request.current = controller
    setMessages('loading')
    input.current?.focus()
    try {
      const result = await api<MessageResults>('POST', '/workspaces/' + encodeURIComponent(project.id) + '/message-search',
        { q: q.trim(), sessionIds: visible.slice(0, 256).map(s => s.id) }, { signal: controller.signal, timeoutMs: 30_000 })
      if (!controller.signal.aborted) setMessages(result)
    } catch {
      if (!controller.signal.aborted) setMessages('error')
    }
  }
  const [recent] = useState(() => loadDraft<string[]>('palette:recent') ?? [])
  const [fileSearch, setFileSearch] = useState<{ key: string; paths: string[]; error?: boolean }>()
  const needle = q.trim().toLowerCase()
  const fileCwd = !messageMode && fileSearchOn && !needle.startsWith('/') && needle.length >= 2 ? where.cwd : null
  const fileKey = fileCwd ? JSON.stringify([fileCwd, needle]) : ''
  const searching = !!fileKey && fileSearch?.key !== fileKey
  const missingTrees = workspaces.filter(w => w.isGit && !w.kind && !(w.id in worktrees)).map(w => w.id).join(',')

  useEffect(() => {
    const d = ref.current
    d?.showModal()
    return () => d?.close()
  }, [])
  useEffect(() => {
    if (!messageMode && needle && missingTrees) void loadWorktreesOf(missingTrees.split(','))
  }, [messageMode, !!needle, missingTrees])
  useEffect(() => {
    if (!fileCwd) return
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const files = await api<{ path: string }[]>('GET', `/fs/search${qs({ cwd: fileCwd, q: needle, limit: 30 })}`, undefined, { signal: controller.signal })
        if (!controller.signal.aborted) setFileSearch({ key: fileKey, paths: files.map(f => f.path) })
      } catch {
        if (!controller.signal.aborted) setFileSearch({ key: fileKey, paths: [], error: true })
      }
    }, 140)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [fileCwd, fileKey, needle])

  const commands = useMemo<Command[]>(() => {
    const parents = new Map(sessions.filter(s => !s.system).map(s => [s.id, duplicates.get(s.id) || s.title]))
    return [
    { id: 'chat', label: 'Новый чат', hint: destination, icon: <MessageSquare />, run: () => void newChat(currentWhere()) },
    ...(root && where.cwd && wtKey(where.cwd) !== wtKey(root.path) ? [{
      id: 'chat-root', label: 'Новый чат в общей папке', icon: <FolderOpen />,
      run: () => void newChat({ workspaceId: root.id, cwd: root.path }),
    }] : []),
    { id: 'chat-form', label: 'Новый чат с настройками…', icon: <MessageSquare />, run: () => openDialog({ kind: 'chat', ...dialogWhere() }) },
    ...(hasFeature('folders') ? [{ id: 'chat-folder', label: 'Выбрать рабочую папку для чата…', icon: <FolderOpen />, run: () => openDialog({ kind: 'folder-chat' }) }] : []),
    { id: 'worktree', label: 'Новое рабочее дерево', icon: <GitBranchPlus />, run: () => openDialog({ kind: 'worktree' }) },
    { id: 'settings', label: 'Настройки', icon: <Settings />, run: () => openScreen('settings') },
    { id: 'term', label: 'Новый терминал', icon: <SquareTerminal />, run: () => { const w = currentWhere(); if (w.cwd) void newTerminal(w); else openDialog({ kind: 'terminal' }) } },
    { id: 'term-form', label: 'Новый терминал с настройками…', icon: <SquareTerminal />, run: () => openDialog({ kind: 'terminal', ...dialogWhere() }) },
    { id: 'ws', label: 'Добавить проект', icon: <FolderPlus />, run: () => openDialog({ kind: 'workspace' }) },
    { id: 'home', label: 'Главная: передать задачу агенту', icon: <SquareKanban />, run: () => openScreen('home') },
    { id: 'board', label: 'Доска задач', icon: <SquareKanban />, run: () => openScreen('board') },
    { id: 'agents', label: 'Агенты', icon: <Bot />, run: () => openScreen('agents') },
    { id: 'prs', label: 'Пулл-реквесты', icon: <GitPullRequest />, run: () => openScreen('prs') },
    { id: 'inbox', label: 'Входящие', icon: <Inbox />, run: () => openScreen('inbox') },
    ...(view.kind === 'screen' && view.screen === 'settings' ? [] : [
      { id: 'sidebar', label: 'Свернуть или развернуть боковую панель', icon: <PanelLeft />, run: () => setState(s =>
        rail ? { sbOverlay: !s.sbOverlay, panelOverlay: false } : { sidebar: !s.sidebar }) },
    ]),
    ...(view.kind === 'wt' ? [{ id: 'panel', label: 'Показать/скрыть панель файлов', icon: <PanelRight />, run: () => togglePanel(compact) }] : []),
    { id: 'theme', label: 'Переключить тему', icon: <Moon />, run: () => setState({ theme: getState().scheme === 'dark' ? 'light' : 'dark' }) },
    ...sessions.filter(s => !s.system && !s.continuityRootId).map((s) => {
      const { name, branch, workspace } = placeOf(s)
      const agent = s.kind === 'terminal' ? 'терминал' : s.virtual ? builtInLabel(s) : s.agent
      return {
        id: `s:${s.id}`, label: duplicates.get(s.id) || s.title || s.id, section: 'Чаты' as const, workspaceId: workspace?.id,
        hint: [name, branch, s.parentId && parents.get(s.parentId), agent, s.archived && 'архив'].filter(Boolean).join(' · '),
        icon: s.kind === 'terminal' ? <SquareTerminal /> : <StatusIcon session={s} />, run: () => openSession(s.id),
      }
    }),
    ...tasks.map((t) => ({ id: `t:${t.id}`, label: `${t.externalId ?? t.id} ${t.title}`, section: 'Задачи' as const,
      workspaceId: t.workspaceId, hint: names.get(t.workspaceId ?? ''), icon: <FileText />, run: () => openTask(t.id) })),
    ...workspaces.map(w => ({ id: `p:${w.id}`, label: names.get(w.id) || w.name, hint: w.path, section: 'Проекты' as const,
      workspaceId: w.id, icon: <FolderOpen />, run: () => openWorktreeOverview(w.path) })),
    ...Object.entries(worktrees).filter(([id]) => names.has(id)).flatMap(([id, list]) => list.filter(w => !w.main && !w.orphan).map(w => ({
      id: `w:${wtKey(w.path)}`, label: w.meta?.label || w.branch || basename(w.path), hint: names.get(id),
      section: 'Рабочие деревья' as const, workspaceId: id, icon: <GitBranch />, run: () => openWorktreeOverview(w.path),
    }))),
    ...settingsSections.map(([category, label, hint]) => ({
      id: `setting:${category}`, label, hint, section: 'Настройки' as const, icon: <Settings />,
      run: () => { openScreen('settings'); setState({ settingsCategory: category, settingsModelAgent: null }) },
    })),
    ]
  }, [sessions, tasks, workspaces, worktrees, view, rail, compact, names, duplicates, placeOf, destination, root, where.cwd])

  const slashCommands: Command[] = chat ? [...new Set([
    ...(settings?.agents[chat.agent]?.taskPromptPresets ?? []).map(p => p.split(/\s/)[0]).filter(p => p.startsWith('/')),
    ...(agentMeta?.seen?.slashCommands ?? []).map(c => c.startsWith('/') ? c : `/${c}`),
  ])].map(label => ({
    id: `slash:${label}`, label, section: 'Slash-команды', hint: 'Вставить в поле ввода', icon: <Slash />, run: () => {
      const current = getState().drafts[chat.id] ?? ''
      setDraft(chat.id, current ? `${current.trimEnd()}\n${label} ` : `${label} `)
      requestAnimationFrame(() => {
        if (activeTabOfView(getState()) !== active) return
        const field = document.querySelector<HTMLTextAreaElement>('.tabpanel:not([hidden]) .composer-input')
        field?.focus({ preventScroll: true })
        field?.setSelectionRange(field.value.length, field.value.length)
      })
    },
  })) : []
  const files: Command[] = fileCwd && fileSearch?.key === fileKey ? fileSearch.paths.map(path => ({
    id: `file:${fileCwd}/${path}`, label: basename(path), hint: path, section: 'Файлы', icon: <FileText />,
    run: () => openTab({ kind: 'file', cwd: fileCwd, path }),
  })) : []
  const words = needle.split(/\s+/).filter(Boolean)
  const hits: Command[] = typeof messages === 'object' ? messages.items.flatMap(({ sessionId, messageId, text }) => {
    const session = visible.find(s => s.id === sessionId)
    return session ? [{ id: 'hit:' + sessionId + ':' + messageId, section: 'Сообщения' as const, label: text,
      hint: [duplicates.get(session.id) || session.title || sessionId, placeOf(session).branch].filter(Boolean).join(' · '), icon: <MessageSquare />, run: () => openSearchHit(sessionId, messageId) }] : []
  }) : []
  const ranked = (messageMode ? hits : [...commands, ...slashCommands, ...files]).flatMap(c => {
    if (messageMode) return [{ c, offsets: paletteMatch(c.label, '', words)?.offsets ?? new Set<number>(), score: 0 }]
    if (needle.startsWith('/') && c.section !== 'Slash-команды') return []
    const match = paletteMatch(c.label, c.hint ?? '', words)
    if (!match && c.section !== 'Файлы') return []
    return [{ c, offsets: match?.offsets ?? new Set<number>(), score: (match?.score ?? 10) +
      (where.workspaceId && c.workspaceId === where.workspaceId ? 5 : 0) }]
  })
  if (needle) ranked.sort((a, b) => b.score - a.score)
  const groups = new Map<Section | 'Недавние' | 'Создать', typeof ranked>()
  const included = new Set<string>()
  if (!needle) {
    const indexed = new Map(ranked.map(entry => [entry.c.id, entry]))
    const used = recent.filter(id => id !== 'chat' && id !== 'chat-root').flatMap(id => indexed.get(id) ?? [])
    if (used.length) {
      const starts = ranked.filter(({ c }) => c.id === 'chat' || c.id === 'chat-root')
      if (starts.length) groups.set('Создать', starts)
      groups.set('Недавние', used)
      for (const { c } of [...starts, ...used]) included.add(c.id)
    }
  }
  for (const entry of ranked.filter(r => !included.has(r.c.id)).slice(0, 50)) {
    const section = entry.c.section ?? 'Команды'
    if (!groups.has(section)) groups.set(section, [])
    groups.get(section)!.push(entry)
  }
  const shown = [...groups.values()].flat()

  const run = (c: Command | undefined) => {
    if (!c || jobFor(c.id)) return
    if (!messageMode) saveDraft('palette:recent', [c.id, ...recent.filter(id => id !== c.id)].slice(0, 8))
    ref.current?.close()
    onClose()
    c.run()
  }
  const nav = useListNav(shown.map(entry => entry.c.label), i => !!jobFor(shown[i]?.c.id), i => run(shown[i]?.c))
  const current = nav.active
  const row = useRef<HTMLDivElement>(null)
  const activeId = shown[current]?.c.id
  useEffect(() => { row.current?.scrollIntoView({ block: 'nearest' }) }, [activeId, current, needle])

  return (
    <dialog
      ref={ref}
      className="dialog palette"
      aria-label="Команды"
      onClose={(e) => { if (!e.currentTarget.open) onClose() }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          e.preventDefault()
          e.currentTarget.close()
        }
      }}
    >
      <div className="palette-search">
        <Search aria-hidden />
        <input
          ref={input}
          className="input palette-input"
          autoFocus
          placeholder={messageMode ? 'Текст сообщения…' : 'Команда, чат, задача, файл…'}
          role="combobox"
          aria-autocomplete="list"
          aria-label={messageMode ? 'Поиск по сообщениям проекта' : 'Поиск команд и рабочего контекста'}
          aria-describedby={messageMode ? 'palette-message-status' : undefined}
          aria-expanded
          aria-controls="palette-list"
          aria-activedescendant={shown[current] ? `cmd-${current}` : undefined}
          value={q}
          onChange={(e) => { setQ(e.target.value); clearMessages(); nav.setActive(0) }}
          onKeyDown={(e) => {
            if (messageMode && !shown.length && e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void findMessages()
            } else nav.onKeyDown(e, { typeahead: false })
          }}
        />
        {(project || messageMode) && <button className="palette-close" type="button" onClick={() => {
          clearMessages()
          setMessageMode(!messageMode)
          nav.setActive(0)
          input.current?.focus()
        }}>{messageMode ? 'Команды' : 'Сообщения'}</button>}
        <button className="palette-close" type="button" aria-label="Закрыть палитру команд" onClick={() => ref.current?.close()}>Esc</button>
      </div>
      {messageMode && <div className="palette-status row muted">
        <span className="grow ellipsis">{project ? 'Чаты · ' + names.get(project.id) : 'Откройте проект'}</span>
        <button type="button" className="btn btn-sm" disabled={!validQuery || !project || messages === 'loading'}
          onClick={() => void findMessages()}>Найти</button>
      </div>}
      <div className="palette-list" id="palette-list" role="listbox" aria-label="Результаты поиска" tabIndex={-1}>
        {[...groups.entries()].map(([section, entries]) => <div key={section} role="group" aria-label={section}>
          <div className="palette-section" aria-hidden>{section}</div>
          {entries.map((entry) => {
            const { c, offsets } = entry
            const i = shown.indexOf(entry)
            const job = jobFor(c.id)
            return (
              <div
                key={c.id}
                id={`cmd-${i}`}
                ref={i === current ? row : undefined}
                role="option"
                aria-selected={i === current}
                aria-disabled={!!job || undefined}
                aria-busy={!!job && !job.error || undefined}
                className="palette-item"
                data-place={c.id === 'chat' ? 'launch' : c.section === 'Чаты' ? 'chat' : undefined}
                onMouseMove={() => { if (!job && current !== i) nav.setActive(i) }}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => run(c)}
              >
                {c.icon}
                <span className="ellipsis grow" data-tip={c.label} data-tip-trunc>{highlight(c.label, offsets)}</span>
                {job ? <span className="palette-hint muted ellipsis">{job.error ? "Проверьте результат" : job.label + "…"}</span>
                  : c.hint && <span className="palette-hint muted ellipsis" data-tip={c.hint} data-tip-trunc>{c.hint}</span>}
              </div>
            )
          })}
        </div>)}
      </div>
      {messageMode ? <p id="palette-message-status" className="palette-status muted" role="status">
        {messages === 'loading' ? 'Ищем в сообщениях…' : messages === 'error' ? 'Поиск недоступен. Повторите запрос.'
          : !messages ? validQuery ? 'Нажмите Enter для поиска' : 'Введите от 3 до 180 символов и нажмите Enter'
            : (shown.length ? 'Найдено сообщений: ' + shown.length : 'Ничего не найдено') +
              (messages.partial || visible.length > 256 ? ' · Проверена часть истории' : '')}
      </p> : (searching || !shown.length || fileKey === fileSearch?.key && fileSearch.error) &&
        <p className="palette-status muted" role="status">{searching ? 'Ищем файлы…'
          : fileKey === fileSearch?.key && fileSearch.error ? 'Поиск по файлам недоступен'
            : needle.startsWith('/') && !chat ? 'Откройте чат для поиска slash-команд' : 'Ничего не найдено'}</p>}
      {shown.length > 0 && <div className="palette-keys" aria-hidden>
        <span><kbd>↑</kbd> <kbd>↓</kbd> Выбрать</span>
        <span><kbd>Enter</kbd> {messageMode ? 'Открыть сообщение' : 'Выполнить'}</span>
      </div>}
    </dialog>
  )
}
