import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Archive, ArchiveRestore, ChevronRight, Ellipsis, FolderGit2, LayoutList, MessageSquarePlus, Search, Square, UsersRound } from 'lucide-react'
import { tryApi } from '../api'
import { getState, openDialog, openSession, openTask, openWorktree, setState, showPanel, useFeature, useStore, useThrottledStore, wtKey } from '../store'
import { useSbPrefs } from '../components/WorkspaceParams'
import { workerName, workerPlan } from '../lib/workerName'
import { PlanProgress } from '../components/PlanProgress'
import { useSettings } from '../lib/agents'
import { Loading, StatusIcon, statusText } from '../components/bits'
import { Checkbox, Chip, MenuButton, Select, type MenuItem } from '../components/ui'
import { WaitingItem } from './InboxView'
import { ago, basename, fullTime, plural, ROLE } from '../lib/format'
import { useNow } from '../lib/useNow'
import { loadDraft, saveDraft } from '../lib/draft'
import { doneForReview, waitsForMe } from '../lib/pending'
import { sessionVisualState, teamProgress } from '../lib/sessionState'
import { useStateLine } from '../lib/live'
import { archiveMany, archiveSession, reconnectMcp, sessionMenu, stopSession } from '../lib/sessionActions'
import { sidebarModel } from '../lib/sidebarAgents'
import { isSettledSubagent, showFinishedSubagents } from '../lib/finishedSubagents'
import { agentRows, agentTaskKey, agentWorkTitle, archivable, CAT_LABEL, catOf, countCats, groupRows, inFilter, rowMatches, type Filter, type GroupBy, type Row, type TeamMember } from '../lib/agentsBoard'
import type { Session, Task, Worktree, Workspace } from '../types'

const GROUPS: Record<GroupBy, string> = { status: 'Статус', project: 'Проект', none: 'Нет' }
const FILTERS: Filter[] = ['all', 'run', 'you', 'review', 'blocked', 'fail', 'done', 'archive']
const FILTER_LABEL: Record<Filter, string> = { ...CAT_LABEL, all: 'Все', archive: 'Архив', review: 'На проверку', blocked: 'Заблокированы' }
const EMPTY: Record<Filter, string> = {
  all: 'Агенты ещё не запущены', you: 'Нет вопросов и запросов доступа', run: 'Нет активных запусков', fail: 'Ошибок нет',
  done: 'Нет неактивных чатов', review: 'Нет результатов для проверки', blocked: 'Заблокированных работ нет', archive: 'Архив пуст',
}
const PAGE = 24
const TEAM_PAGE = 12

type Detail = { root: string; reply?: string }
type LocationOf = (s: Session) => { name: string; repo: boolean }

const openPanel = (id: string, tab: 'overview' | 'changes') => { openSession(id); showPanel(tab) }

function locationOf(workspaces: Workspace[], trees: Record<string, Worktree[]>, names: Record<string, string>): LocationOf {
  const projects = new Map(workspaces.map((w) => [w.id, w]))
  const owners = new Map(Object.entries(trees).flatMap(([id, list]) => list.map((w) => [wtKey(w.path), id] as const)))
  return (s) => {
    const worktree = wtKey(s.worktreePath || s.cwd)
    const project = projects.get(owners.get(worktree) || s.workspaceId || '')
      ?? workspaces.find((w) => wtKey(w.path) === worktree)
    return project ? { name: project.kind === 'root' ? 'Общая папка' : names[project.id] || project.name, repo: project.isGit }
      : { name: basename(s.worktreePath || s.cwd) || 'Вне проектов', repo: false }
  }
}

function taskLookup(tasks: Task[]) {
  const keys = new Map(tasks.map((t) => [(t.externalId ?? t.id).toUpperCase(), t.id]))
  return (s: Session) => s.taskId ?? keys.get(agentTaskKey(s.title) ?? '') ?? null
}

function toggle(set: Set<string>, id: string) {
  const next = new Set(set)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return next
}

export function AgentsView() {
  const sessions = useThrottledStore((s) => s.sessions, 300)
  const workspaces = useStore((s) => s.workspaces)
  const trees = useStore((s) => s.worktrees)
  const tasks = useStore((s) => s.tasks)
  const notices = useStore((s) => s.notifications)
  const filter = useStore((s) => s.agentsMode)
  const loaded = useStore((s) => s.loaded)
  const searchRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState(() => loadDraft<string>('agents:query') ?? '')
  const [group, setGroup] = useState<GroupBy>(() => {
    const saved = loadDraft<GroupBy>('agents:group')
    return saved && GROUPS[saved] ? saved : 'status'
  })
  const [detail, setDetail] = useState<Detail | null>(null)
  const [selecting, setSelecting] = useState(false)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [bulkBusy, setBulkBusy] = useState(false)
  const [more, setMore] = useState(0)

  useLayoutEffect(() => {
    const saved = loadDraft<Filter>('agents:filter')
    if (getState().agentsMode === 'all' && saved && FILTERS.includes(saved)) setState({ agentsMode: saved })
  }, [])
  useEffect(() => saveDraft('agents:filter', filter), [filter])
  useEffect(() => saveDraft('agents:query', query || null), [query])
  useEffect(() => saveDraft('agents:group', group), [group])

  const policy = useSettings()?.orchestration
  const budget = useStore(s => s.executionBudget)
  const queuedExecutions = budget?.executionQueued ?? sessions.filter(s => !s.archived && s.executionQueued).length
  const planQueue = useMemo(() => {
    const plans = new Map(sessions.filter(s => !s.archived && s.orchestrationPlan && !s.orchestrationPlan.settledAt)
      .map(s => [s.orchestrationPlan!.id, s.orchestrationPlan!]))
    const nodes = [...plans.values()].flatMap(plan => plan.nodes)
    return { total: nodes.length, pending: nodes.filter(node => node.state === 'pending').length }
  }, [sessions])
  const archive = filter === 'archive'
  const { projectNames } = useSbPrefs()
  const project = useMemo(() => locationOf(workspaces, trees, projectNames), [workspaces, trees, projectNames])
  const taskMap = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks])
  const taskOf = useMemo(() => taskLookup(tasks), [tasks])
  const doneNotices = useMemo(() => new Set(notices.filter((n) => n.kind === 'done' && !n.read && n.sessionId).map((n) => n.sessionId!)), [notices])
  const options = useMemo(() => ({
    taskOf,
    preferred: new Map(tasks.filter((t) => t.assigneeSessionId).map((t) => [t.id, t.assigneeSessionId!])),
    reviews: doneNotices,
    reviewTasks: new Set(tasks.filter((t) => t.status === 'review' || doneForReview(t)).map((t) => t.id)),
  }), [doneNotices, taskOf, tasks])
  const active = useMemo(() => agentRows(sessions, sessionVisualState, false, options), [sessions, options])
  const archived = useMemo(() => agentRows(sessions, sessionVisualState, true, options), [sessions, options])
  const fields = (s: Session) => {
    const task = taskMap.get(taskOf(s) ?? '')
    return [s.title, s.agent, s.model, s.cliModel, s.role && ROLE[s.role], ...(s.orchestrationPlan?.nodes.flatMap(n => [n.goal, n.reason]) ?? []), project(s).name, s.cwd, s.worktreePath, s.branch,
      task?.id, task?.externalId, task?.title, agentTaskKey(s.title)]
  }
  const showFinished = useStore(st => showFinishedSubagents(st.settings))
  const matches = (r: Row) => rowMatches(r, query, fields)
  const matching = active.filter(matches)
  const matchingArchive = archived.filter(matches)
  const all = matching.filter(r => query.trim() || showFinished || r.review || !isSettledSubagent(r.s))
  const counts = countCats(matching)
  const awaitingReview = matching.filter(r => r.review).length
  const blocked = matching.filter(r => r.blocked).length
  const totals = { ...counts, all: all.length, archive: matchingArchive.length, review: awaitingReview, blocked }
  const visible = archive ? matchingArchive : filter === 'all' ? all : matching.filter(r => inFilter(r, filter))
  const groups = groupRows(visible, archive && group === 'status' ? 'none' : group, (s) => project(s).name)
  const showImportant = filter === 'all' && !query.trim()
  const offset = archive ? Math.min(more, Math.max(0, Math.ceil(visible.length / PAGE) - 1) * PAGE) : 0
  let skip = offset
  let remaining = archive ? PAGE : PAGE + more
  const renderedGroups = groups.map((g) => ({ ...g, total: g.rows.length, rows: g.rows.filter((r) => {
    if (skip > 0) { skip--; return false }
    if (showImportant && (r.cat !== 'done' || r.review)) return true
    if (remaining <= 0) return false
    remaining--
    return true
  }) }))
  const rendered = renderedGroups.flatMap((g) => g.rows)
  const chosen = rendered.filter((r) => picked.has(r.s.id))
  const canArchive = chosen.filter((r) => archivable(r, sessionVisualState))
  const running = archive ? [] : chosen.filter((r) => r.s.status === 'running')

  const reset = () => { setPicked(new Set()); setDetail(null); setMore(0) }
  const updateFilter = (f: Filter) => { setState({ agentsMode: f }); reset(); setSelecting(false) }
  const goArchive = (next: number) => {
    setMore(next); setDetail(null); setPicked(new Set())
    requestAnimationFrame(() => {
      const list = document.querySelector('.agents-view .ag-list')
      list?.scrollTo(0, 0)
      list?.querySelector<HTMLButtonElement>('.ag-name')?.focus({ preventScroll: true })
    })
  }
  const revealMore = () => {
    const ids = new Set(rendered.map((r) => r.s.id))
    const first = groups.flatMap((g) => g.rows).find((r) => !ids.has(r.s.id))
    setMore((n) => n + PAGE)
    if (first) requestAnimationFrame(() => document.getElementById(`agent-title-${encodeURIComponent(first.s.id)}`)?.focus())
  }

  function confirmArchive(ids: string[]) {
    openDialog({
      kind: 'confirm', title: 'Убрать выбранные работы в архив?', text: 'Работы и их завершённые чаты исчезнут из списка. Вернуть чаты можно из раздела «Архив».',
      ok: 'В архив', onConfirm: () => {
        if (bulkBusy) return
        const state = getState()
        const fresh = new Set(state.notifications.filter((n) => n.kind === 'done' && !n.read && n.sessionId).map((n) => n.sessionId!))
        const safe = agentRows(state.sessions, sessionVisualState, false, {
          ...options, reviews: fresh, reviewTasks: new Set(state.tasks.filter((t) => t.status === 'review' || doneForReview(t)).map((t) => t.id)),
        }).filter((r) => ids.includes(r.s.id) && archivable(r, sessionVisualState))
        const sessions = new Map(safe.flatMap((r) => [r.s, ...r.kids, ...r.related])
          .filter((s) => !s.archived && !s.virtual).map((s) => [s.id, s]))
        setBulkBusy(true)
        void archiveMany([...sessions.values()]).finally(() => { setPicked(new Set()); setBulkBusy(false) })
      },
    })
  }

  return (
    <div className="agents-view">
      <header className="view-head ag-view-head">
        <h1>Агенты</h1>
        {policy?.maxActiveWorkers && <span className="ag-limits" data-tip="Максимальное число параллельных запусков">
          Занято мест {budget ? `${budget.usedSlots}/` : ''}{policy.maxActiveWorkers}{policy.maxWorkersPerTask && ` · на задачу ${policy.strategy === 'solo' ? 1 : policy.maxWorkersPerTask}`}{queuedExecutions > 0 && ` · в очереди ${queuedExecutions}`}
          {budget && ` · проверки ${budget.activeBuilds}/${policy.maxConcurrentChecks ?? 1}`}
          {!!budget?.waitingForBuild && ` · ждут проверки ${budget.waitingForBuild}`}
          {!!budget?.waitingForMemory && ` · ждут памяти ${budget.waitingForMemory}`}
          {planQueue.total > 0 && ` · узлов в планах ${planQueue.total}, ждут запуска ${planQueue.pending}`}
        </span>}
        <span className="grow" />
        <div className="search ag-search">
          <Search aria-hidden />
          <input ref={searchRef} className="input" type="search" placeholder="Поиск работ" aria-label="Поиск работ" value={query}
            onChange={(e) => { setQuery(e.target.value); reset() }} />
        </div>
        <Select size="sm" label="Группировать" value={group} onChange={(g) => { setGroup(g); reset() }} display={`Группы: ${GROUPS[group]}`}
          options={(Object.keys(GROUPS) as GroupBy[]).map((g) => ({ value: g, label: GROUPS[g] }))} />
        <button type="button" className="btn ag-new" onClick={() => openDialog({ kind: 'chat' })}><MessageSquarePlus aria-hidden />Новый чат…</button>
      </header>

      <span className="sr-only" role="status" aria-atomic="true">{loaded && `Работ в разделе «${FILTER_LABEL[filter]}» по текущему фильтру: ${visible.length}`}</span>
      <div className="ag-toolbar">
        <div className="ag-chips" role="group" aria-label="Фильтр работ">
          {FILTERS.map(f => (
            <Chip key={f} pressed={filter === f} onClick={() => updateFilter(f)}>
              {FILTER_LABEL[f]} <span className="ag-chip-n num">{totals[f]}</span>
            </Chip>
          ))}
        </div>
        <Select size="sm" label="Фильтр работ" value={filter} onChange={updateFilter}
          options={FILTERS.map(f => ({ value: f, label: `${FILTER_LABEL[f]} (${totals[f]})` }))} />
        {(selecting || visible.length > 0) && <button type="button" className="btn btn-sm btn-ghost" aria-pressed={selecting}
          onClick={() => { setSelecting(!selecting); setPicked(new Set()) }}>{selecting ? 'Закончить выбор' : 'Выбрать'}</button>}
      </div>
      {selecting && rendered.length > 0 && (
        <div className="ag-selection" role="group" aria-label="Действия с выбранными чатами">
          <Checkbox checked={chosen.length === rendered.length} onChange={(on) => setPicked(on ? new Set(rendered.map((r) => r.s.id)) : new Set())}>
            Выбрать показанные ({rendered.length})
          </Checkbox>
          <span className="muted" role="status">Выбрано {chosen.length}</span>
          {archive ? <button type="button" className="btn btn-sm" disabled={!chosen.length || bulkBusy} onClick={() => void (async () => {
            setBulkBusy(true)
            try { for (const r of chosen) await archiveSession(r.s, false) }
            finally { setPicked(new Set()); setBulkBusy(false) }
          })()}><ArchiveRestore aria-hidden />Вернуть</button> : <>
            {running.length > 0 && <button type="button" className="btn btn-sm" onClick={() => openDialog({
              kind: 'confirm', danger: true, title: 'Остановить выбранные чаты?', text: 'Текущие ходы выбранных работающих агентов завершатся.',
              ok: 'Остановить', onConfirm: () => running.forEach((r) => stopSession(r.s)),
            })}><Square aria-hidden />Остановить {running.length}</button>}
            <button type="button" className="btn btn-sm" disabled={!canArchive.length || bulkBusy} onClick={() => confirmArchive(canArchive.map((r) => r.s.id))}>
              <Archive aria-hidden />В архив{canArchive.length > 0 ? ` (${canArchive.length})` : ''}
            </button>
          </>}
        </div>
      )}

      {!loaded ? <Loading label="Загружаем работы…" /> : !visible.length ? (
        <div className="empty ag-empty">
          <h2>{query.trim() ? 'Ничего не найдено' : EMPTY[filter]}</h2>
          {query.trim() ? <button type="button" className="btn" onClick={() => { setQuery(''); reset(); searchRef.current?.focus() }}>Очистить поиск</button>
            : filter !== 'all' ? <button type="button" className="btn" onClick={() => { updateFilter('all'); searchRef.current?.focus() }}>Все работы</button>
            : <button type="button" className="btn" onClick={() => openDialog({ kind: 'chat' })}>Новый чат…</button>}
        </div>
      ) : (
        <div key={JSON.stringify([filter, query, group])} className="ag-list">
          {renderedGroups.filter((g) => g.rows.length > 0).map((g) => (
            <section key={g.key} aria-label={g.label || (archive ? 'Архивные чаты' : 'Работы')}>
              {g.label && <h2 className="ag-group">{g.label} <span className="num muted">{g.total}</span></h2>}
              <ul className="ag-items">
                {g.rows.map((r) => (
                  <AgentRow key={r.s.id} r={r} task={r.taskId ? taskMap.get(r.taskId) : undefined} project={project}
                    detail={detail?.root === r.s.id ? detail : null} onDetail={setDetail}
                    selecting={selecting} picked={picked.has(r.s.id)} onPick={() => setPicked((p) => toggle(p, r.s.id))} />
                ))}
              </ul>
            </section>
          ))}
          {archive && visible.length > PAGE && <nav className="ag-pagination" aria-label="Страницы архива">
            <button type="button" className="btn btn-sm" disabled={!offset} onClick={() => goArchive(offset - PAGE)}>Предыдущая</button>
            <span className="muted num" role="status">{offset + 1}–{offset + rendered.length} из {visible.length}</span>
            <button type="button" className="btn btn-sm" disabled={offset + rendered.length >= visible.length} onClick={() => goArchive(offset + PAGE)}>Следующая</button>
          </nav>}
          {!archive && rendered.length < visible.length && (
            <button type="button" className="btn btn-ghost ag-more" onClick={revealMore}>
              Показать ещё {Math.min(PAGE, visible.length - rendered.length)} <span className="muted">из {visible.length - rendered.length}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function Model({ session }: { session: Session }) {
  const configured = useStore((s) => s.agents.find((agent) => agent.id === session.agent)?.defaultModel)
  const { id, source } = sidebarModel(session, configured)
  return <span className="ag-model mono" data-tip={id ? `${source}: ${id}` : source}>
    {id ? <>{source === 'Модель' ? <span className="sr-only">Модель: </span> : <span>{source === 'Запрошенная модель' ? 'Выбрана' : 'Из настроек'} </span>}{id}</> : source}
  </span>
}

function AgentRow({ r, task, project, detail, onDetail, selecting, picked, onPick }: {
  r: Row; task?: Task; project: LocationOf; detail: Detail | null; onDetail: (d: Detail | null) => void
  selecting: boolean; picked: boolean; onPick: () => void
}) {
  const s = r.s
  const who = r.who
  const state = sessionVisualState(who)
  const now = useNow()
  const revive = useFeature('revive')
  const recovery = useFeature('recovery')
  const reconnect = useFeature('agent-reconnect')
  const selectingTask = task ? { title: task.title, key: task.externalId ?? task.id } : undefined
  const ownPlan = useStore(st => workerPlan(s, st.sessions))
  const delegatePlan = useStore(st => workerPlan(who, st.sessions))
  const title = ownPlan ? workerName(s, ownPlan).primary : agentWorkTitle(s.title, selectingTask)
  const key = selectingTask?.key ?? agentTaskKey(s.title)
  const position = project(s)
  const repos = [...new Set([s, ...r.kids].map(project).filter((p) => p.repo).map((p) => p.name))]
  const waiting = !s.archived && state !== 'auth' && waitsForMe(who)
  const open = !!detail
  const detailId = `agents-details-${encodeURIComponent(s.id)}`
  const toggleOpen = () => onDetail(open ? null : { root: s.id })
  const replyTo = (id: string) => {
    if (detail?.reply === id) { onDetail(null); return }
    onDetail({ root: s.id, reply: id })
    requestAnimationFrame(() => document.getElementById(detailId)?.focus())
  }
  const showReply = () => replyTo(who.id)
  const checkWork = r.cat === 'done' && state !== 'stopped' && (r.review || s.status === 'done' || !!s.report?.summary || !!s.preview?.trim())
  let primary = 'Открыть чат'
  let run = () => openSession(who.id)
  if (s.archived) { primary = 'Открыть чат'; run = () => openSession(s.id) }
  else if (waiting) { primary = state === 'waiting_permission' ? 'Решить запрос' : 'Ответить'; run = showReply }
  else if (state === 'auth') primary = 'Открыть вход'
  else if (state === 'interrupted') primary = 'Открыть чат'
  else if (r.cat === 'fail') primary = 'Открыть ошибку'
  else if (s.orchestrationPlan?.nodes.some(n => n.state !== 'accepted')) { primary = 'Открыть план'; run = () => openPanel(s.id, 'overview') }
  else if (checkWork) { primary = r.review ? 'Проверить' : 'Открыть результат'; run = () => openPanel(s.id, 'overview') }

  const stateLabel = s.archived ? 'В архиве' : state === 'interrupted' ? 'Прервано'
    : state === 'error' ? who.errorKind === 'not_started' ? 'Сбой запуска' : 'Ошибка шага'
    : r.review ? 'На проверку' : r.cat === 'run' && catOf(state) === 'done' ? 'Выполняется фоновая команда'
    : r.cat === 'run' && catOf(state) === 'you' ? 'Ждёт решения команды' : statusText(who)
  const busy = r.kids.filter((x) => !x.archived && (catOf(sessionVisualState(x)) === 'run' || x.bgShells?.length)).length
  const progress = teamProgress(r.kids, s.orchestrationPlan)
  const attention = r.kids.filter((x) => !x.archived && ['you', 'fail'].includes(catOf(sessionVisualState(x)))).length
  const teamLabel = [progress.summary, busy > 0 && `В работе ${busy}`, attention > 0 && `Требуют внимания ${attention}`].filter(Boolean).join(' · ')
  const resume = (interrupted: boolean) => {
    const id = encodeURIComponent(who.id)
    openDialog({
      kind: 'confirm', title: 'Продолжить этот чат?',
      text: `«${who.title || who.id}» продолжит прерванную работу в том же чате.`, ok: 'Продолжить чат',
      onConfirm: () => void (async () => {
        const latest = getState().sessions.find((x) => x.id === who.id)
        if (!latest || latest.archived || latest.status === 'running') return
        const resumed = interrupted && latest.interrupted
          ? await tryApi('POST', '/recovery/resume', { sessionIds: [who.id] })
          : !interrupted && latest.status === 'error' ? await tryApi('POST', `/sessions/${id}/revive`) : undefined
        if (resumed !== undefined) openSession(who.id)
      })(),
    })
  }
  const menu: MenuItem[] = [
    { label: 'Открыть обзор', icon: <LayoutList />, onSelect: () => openPanel(s.id, 'overview') },
    { label: 'Файлы и изменения', icon: <FolderGit2 />, onSelect: () => openPanel(s.id, 'changes') },
    ...(who !== s ? [{ label: 'Открыть чат координатора', onSelect: () => openSession(s.id) }] : []),
    ...(!s.archived && state === 'interrupted' && recovery ? [{ label: 'Продолжить прерванный чат…', onSelect: () => resume(true) }] : []),
    ...(!s.archived && who.status === 'error' && revive ? [{ label: 'Продолжить этот чат…', onSelect: () => resume(false) }] : []),
    ...(!s.archived && who.status === 'error' && reconnect ? [{ label: 'Переподключить MCP', onSelect: () => {
      const latest = getState().sessions.find((x) => x.id === who.id)
      if (latest?.status === 'error' && !latest.archived) void reconnectMcp(latest)
    } }] : []),
    ...sessionMenu(s).map((item) => (item.label === 'В архив' && s.status !== 'running' && !s.turnClosing) || item.label === 'Продолжить в новом чате' || item.label === 'Остановить'
      ? { ...item, label: item.label + '…', onSelect: () => openDialog({
        kind: 'confirm', title: item.label === 'В архив' ? 'Убрать чат в архив?' : `${item.label}?`, ok: item.label,
        text: item.label === 'В архив' ? 'Чат и история останутся в разделе «Архив».'
          : item.label === 'Остановить' ? 'Текущий ход агента будет остановлен.' : 'Будет создан новый чат со сводкой предыдущей работы.',
        onConfirm: () => item.onSelect?.(),
      }) } : item),
  ]

  function rowKeys(e: KeyboardEvent<HTMLButtonElement>) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const buttons = [...(e.currentTarget.closest('.ag-list')?.querySelectorAll<HTMLButtonElement>('.ag-name') ?? [])]
      const target = buttons[buttons.indexOf(e.currentTarget) + (e.key === 'ArrowDown' ? 1 : -1)]
      if (target) { e.preventDefault(); target.focus() }
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault()
      if (open !== (e.key === 'ArrowRight')) toggleOpen()
    }
  }

  return (
    <li className="ag-item">
      <div className="ag-row" data-id={s.id} data-cat={s.archived ? 'archive' : r.cat} data-picked={picked || undefined}>
        <div className="ag-leading">
          {selecting && <Checkbox checked={picked} onChange={onPick}><span className="sr-only">Выбрать «{title}»</span></Checkbox>}
          <button type="button" className="icon-btn icon-btn-sm ag-fold" aria-expanded={open} aria-controls={open ? detailId : undefined}
            aria-label={`Подробности: ${title}`} onClick={toggleOpen}><ChevronRight aria-hidden /></button>
          <span aria-hidden="true"><StatusIcon session={who} /></span>
        </div>
        <div className="ag-main">
          <div className="ag-title">
            <button type="button" className="ag-name" id={`agent-title-${encodeURIComponent(s.id)}`} aria-keyshortcuts="ArrowDown ArrowUp ArrowRight ArrowLeft" onKeyDown={rowKeys}
              onClick={() => openSession(s.id)} data-tip={title === s.title ? title : s.title}>{title}</button>
            {key && (task
              ? <button type="button" className="chip chip-mono ag-key" onClick={() => openTask(task.id)} aria-label={`Открыть задачу ${key}`}>{key}</button>
              : !title.endsWith(key) && <span className="ag-key mono">{key}</span>)}
          </div>
          <div className="ag-meta">
            <span className="ag-state">{!s.archived && who.report?.status === 'failed' ? `${stateLabel} · ошибка в отчёте` : stateLabel}</span>
            <span data-tip={repos.length > 1 ? repos.join('\n') : s.worktreePath ?? s.cwd}>{repos.length > 1 ? `${repos.length} ${plural(repos.length, 'репозиторий', 'репозитория', 'репозиториев')}` : repos[0] ?? position.name}</span>
            {who !== s && !s.archived && <span className="ag-who" data-tip={who.title}>{workerName(who, delegatePlan).primary || who.id}</span>}
            {s.queued > 0 && <span>В очереди {s.queued}</span>}
          </div>
        </div>
        <div className="ag-context">
          <span className="ag-identity">{s.role && <span>{ROLE[s.role]}</span>}<Model session={s} /></span>
          {(r.kids.length > 0 || s.orchestrationPlan) && <button type="button" className="ag-team-count" onClick={toggleOpen}
            aria-expanded={open} aria-label={`Команда: ${r.kids.length}. ${teamLabel}`}>
            <UsersRound aria-hidden /><span>{teamLabel || `Исполнители: ${r.kids.length}`}</span>
          </button>}
        </div>
        <time className="ag-time muted num" dateTime={new Date(who.lastActivityAt).toISOString()} data-tip={fullTime(who.lastActivityAt)}>{ago(who.lastActivityAt, now)}</time>
        <div className="ag-actions">
          <button type="button" className={`btn btn-sm ${waiting ? 'btn-primary' : 'btn-ghost'}`} onClick={run} aria-label={`${primary} · ${title}`}
            aria-expanded={waiting ? detail?.reply === who.id : undefined} aria-controls={waiting && detail?.reply === who.id ? detailId : undefined}>{primary}</button>
          <MenuButton label={`Действия: ${title}`} icon={<Ellipsis aria-hidden />} align="right" className="icon-btn-sm" items={menu} />
        </div>
      </div>
      {detail && <div id={detailId} className="ag-detail" tabIndex={-1}>
        {detail.reply && [s, ...r.kids, ...r.related].map((x) => x.id === detail.reply && waitsForMe(x) ? <WaitingItem key={x.id} s={x} /> : null)}
        <div className="ag-detail-foot">
          <button type="button" className="btn btn-sm" onClick={() => openSession(s.id)}>Открыть чат и полный ответ</button>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => openPanel(s.id, 'changes')}><FolderGit2 aria-hidden />Файлы и изменения</button>
          {r.related.length > 0 && <details className="ag-related"><summary>Связанные чаты ({r.related.length})</summary>
            <ul>{r.related.map((x) => <li key={x.id}><button type="button" className="btn btn-sm btn-ghost" onClick={() => openSession(x.id)}>{agentWorkTitle(x.title)} <span className="muted">{project(x).name}</span></button></li>)}</ul>
          </details>}
        </div>
        {s.orchestrationPlan && <PlanProgress plan={s.orchestrationPlan} />}
        {r.team.some((n) => !n.s.archived) && <section aria-label="Команда">
          <h3>Команда</h3>
          <TeamList nodes={r.team.filter((n) => !n.s.archived)} project={project} onReply={replyTo} />
        </section>}
        {r.team.some((n) => n.s.archived) && <details className="ag-archive-team">
          <summary>Исполнители в архиве ({r.team.filter((n) => n.s.archived).length})</summary>
          <TeamList nodes={r.team.filter((n) => n.s.archived)} project={project} />
        </details>}
      </div>}
    </li>
  )
}

function TeamList({ nodes, project, onReply }: { nodes: TeamMember[]; project: LocationOf; onReply?: (id: string) => void }) {
  const sessions = useThrottledStore(st => st.sessions, 300)
  const [limit, setLimit] = useState(TEAM_PAGE)
  return <>
    <ul className="ag-team">
      {nodes.slice(0, limit).map(({ s, depth }) => {
        const path = s.worktreePath ?? s.cwd
        const name = workerName(s, workerPlan(s, sessions))
        return (
        <li key={s.id} className={`ag-member ag-depth-${Math.min(depth, 3)}`} data-depth={depth}>
          <StatusIcon session={s} />
          <div className="ag-member-main">
            <button type="button" className="ag-name" onClick={() => openSession(s.id)} data-tip={name.details}>{agentWorkTitle(name.primary)}</button>
            {name.secondary && <span className="muted">{name.secondary}</span>}
            <div className="ag-meta">
              {s.role && <span>{ROLE[s.role]}</span>}
              <button type="button" className="ag-workplace" data-tip={path} onClick={() => openWorktree(path)}>
                {project(s).name}{s.worktreePath && basename(path) !== project(s).name && ` / ${basename(path)}`}{s.branch && ` · ${s.branch}`}
              </button>
              <MemberStatus session={s} />
              <Model session={s} />
            </div>
            {s.report?.summary && <div className="ag-member-result ellipsis muted" data-tip={s.report.summary}>{s.report.summary}</div>}
          </div>
          {!s.archived && onReply && s.waitingFor !== 'auth' && waitsForMe(s) && <button type="button" className="btn btn-sm" onClick={() => onReply(s.id)}>{s.waitingFor === 'permission' ? 'Решить запрос' : 'Ответить'}</button>}
        </li>
      )})}
    </ul>
    {limit < nodes.length && <button type="button" className="btn btn-sm btn-ghost" onClick={() => setLimit((n) => n + TEAM_PAGE)}>Показать ещё {Math.min(TEAM_PAGE, nodes.length - limit)}</button>}
  </>
}

function MemberStatus({ session }: { session: Session }) {
  const line = useStateLine(session)
  return <span>{line || statusText(session)}</span>
}
