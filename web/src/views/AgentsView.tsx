import { MoreRows } from '../components/ScrollList'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Archive, ArchiveRestore, ChevronRight, Ellipsis, FolderGit2, GitBranch, LayoutList, Search, Square, UsersRound } from 'lucide-react'
import { tryApi } from '../api'
import { getState, openDialog, openSession, openTask, openWorktreeOverview, setState, showPanel, useFeature, useStore, useThrottledStore, wtKey } from '../store'
import { useSbPrefs } from '../components/WorkspaceParams'
import { builtInLabel, workerName, workerPlan } from '../lib/workerName'
import { loadWorktreesOf } from '../ws'
import { PlanProgress } from '../components/PlanProgress'
import { taskReports } from '../components/board/taskReportData'
import { safeToolText } from '../lib/toolRun'
import { useSettings } from '../lib/agents'
import { Loading, StatusIcon, statusText } from '../components/bits'
import { Checkbox, MenuButton, Select, type MenuItem } from '../components/ui'
import { WaitingItem } from './InboxView'
import { ago, basename, fullTime, plural, ROLE } from '../lib/format'
import { useNow } from '../lib/useNow'
import { loadDraft, saveDraft } from '../lib/draft'
import { missingReport, openEscalations, questionsForMe, waitsForMe } from '../lib/pending'
import { sessionVisualState, teamProgress } from '../lib/sessionState'
import { useStateLine } from '../lib/live'
import { archiveMany, archiveSession, reconnectMcp, sessionMenu, stopSession } from '../lib/sessionActions'
import { sidebarModel } from '../lib/sidebarAgents'
import { isSettledSubagent, showFinishedSubagents } from '../lib/finishedSubagents'
import { agentRows, agentStep, agentTaskKey, agentWorkTitle, archivable, CAT_LABEL, catOf, countCats, groupRows, inFilter, RANK, reviewSources, searchRank, type Filter, type GroupBy, type Row, type TeamMember } from '../lib/agentsBoard'
import { chatPlaces, duplicateChatLabels, projectLabels } from '../lib/workContext'
import type { Session, Task } from '../types'

const GROUPS: Record<GroupBy, string> = { status: 'Статус', project: 'Проект', none: 'Нет' }
const FILTERS: Filter[] = ['all', 'run', 'you', 'review', 'blocked', 'fail', 'done', 'archive']
const FILTER_LABEL: Record<Filter, string> = { ...CAT_LABEL, all: 'Все', archive: 'Архив', blocked: 'Заблокированы' }
const EMPTY: Record<Filter, string> = {
  all: 'Агенты ещё не запущены', you: 'Нет вопросов и запросов доступа', run: 'Нет активных запусков', fail: 'Ошибок нет',
  done: 'Нет неактивных чатов', review: 'Нет результатов для проверки', blocked: 'Заблокированных работ нет', archive: 'Архив пуст',
}
const PAGE = 24
const TEAM_PAGE = 12
const PERIODS = [
  { value: 'app', label: 'Как в приложении' },
  { value: '1', label: 'За сутки' }, { value: '3', label: 'За 3 дня' },
  { value: '7', label: 'За 7 дней' }, { value: '30', label: 'За 30 дней' }, { value: '0', label: 'Всё время' },
]
const DECISIONS = ['you', 'fail', 'review', 'run'] as const
const DECISION_LABEL = { you: 'Ждут вас', fail: 'Ошибки', review: 'На проверку', run: 'В работе' }

function needsAttention(row: Row) {
  return row.cat !== 'done' || row.blocked || [row.s, ...row.kids, ...row.related].some(s => !s.archived && (
    s.pinnedAt || s.waitingFor || s.openQuestionCount || s.deferredQuestionCount || s.queued || s.turnClosing ||
    s.executionQueued || s.bgShells?.length || s.interrupted || s.status === 'running' ||
    (s.orchestrationPlan && !s.orchestrationPlan.settledAt &&
      s.orchestrationPlan.nodes.some(n => n.state !== 'accepted' && n.state !== 'cancelled'))
  ))
}

function olderThan(row: Row, cutoff: number) {
  return cutoff > 0 && !needsAttention(row) &&
    [row.s, ...row.kids, ...row.related].every(s => s.archived || s.lastActivityAt < cutoff)
}

type Detail = { root: string; reply?: string }
type LocationOf = ReturnType<typeof chatPlaces>

const openPanel = (id: string, tab: 'overview' | 'changes') => { openSession(id); showPanel(tab) }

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
  const workspaceRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState(() => loadDraft<string>('agents:query') ?? '')
  const [group, setGroup] = useState<GroupBy>(() => {
    const saved = loadDraft<GroupBy>('agents:group')
    return saved && GROUPS[saved] ? saved : 'status'
  })
  const [detail, setDetail] = useState<Detail | null>()
  const [period, setPeriod] = useState(() => {
    const stored = loadDraft<string>('agents:period')
    return PERIODS.find(item => item.value === stored)?.value ?? 'app'
  })
  const now = useNow()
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
  useEffect(() => saveDraft('agents:period', period === 'app' ? null : period), [period])
  // In narrow windows the workspace, not the keyed list, owns the scroll position.
  useLayoutEffect(() => { workspaceRef.current?.scrollTo(0, 0) }, [filter, query, group, period])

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
  const grouping = archive && group === 'status' ? 'none' : group
  const { projectNames, chatsMaxAgeDays } = useSbPrefs()
  const project = useMemo(() => chatPlaces(workspaces, trees, projectLabels(workspaces, projectNames)), [workspaces, trees, projectNames])
  const duplicates = useMemo(() => duplicateChatLabels(sessions), [sessions])
  const taskMap = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks])
  const taskOf = useMemo(() => taskLookup(tasks), [tasks])
  const reviews = useMemo(() => reviewSources(tasks, notices), [tasks, notices])
  const closed = useStore(s => s.closedEscalations)
  const missingReports = useMemo(() => new Set(openEscalations(notices, sessions, tasks, closed)
    .filter(missingReport).map(n => n.sessionId!)), [notices, sessions, tasks, closed])
  const options = useMemo(() => ({
    missingReports,
    taskOf,
    preferred: new Map(tasks.filter((t) => t.assigneeSessionId).map((t) => [t.id, t.assigneeSessionId!])),
    ...reviews,
  }), [reviews, taskOf, tasks, missingReports])
  const active = useMemo(() => agentRows(sessions, sessionVisualState, false, options).map(row =>
    row.cat === 'done' && questionsForMe(row.s) ? { ...row, cat: 'you' as const, who: row.s } : row
  ), [sessions, options])
  const archived = useMemo(() => agentRows(sessions, sessionVisualState, true, options), [sessions, options])
  const fields = (s: Session) => {
    const task = taskMap.get(taskOf(s) ?? '')
    const { name, branch } = project(s)
    return [duplicates.get(s.id) || s.title, s.agent, s.model, s.cliModel, s.role && ROLE[s.role], ...(s.orchestrationPlan?.nodes.flatMap(n => [n.goal, n.reason]) ?? []),
      name === basename(s.worktreePath || s.cwd) ? null : name, branch,
      task?.id, task?.externalId, task?.title, agentTaskKey(s.title)]
  }
  const showFinished = useStore(st => showFinishedSubagents(st.settings))
  const phrase = query.trim().toLowerCase().replace(/\s+/g, ' ')
  const hits = new Map<Row, NonNullable<ReturnType<typeof searchRank>>>()
  const matches = (r: Row) => {
    if (!query.trim()) return true
    const match = searchRank(r, query, fields)
    if (match) hits.set(r, match)
    return !!match
  }
  const days = period === 'app' ? chatsMaxAgeDays : Number(period)
  const cutoff = !days || query.trim() || archive ? 0 : now - days * 86_400_000
  const matching = active.filter(r => matches(r) && !olderThan(r, cutoff))
  const hidden = cutoff ? active.length - matching.length : 0
  const matchingArchive = archived.filter(matches)
  const all = matching.filter(r => query.trim() || showFinished || needsAttention(r) || !isSettledSubagent(r.s))
  const counts = countCats(matching)
  const blocked = matching.filter(r => r.blocked).length
  const totals = { ...counts, all: all.length, archive: matchingArchive.length, blocked }
  const dashboard = filter === 'all' && !query.trim() && !selecting && group === 'status'
  const important = all.filter(needsAttention)
  const overview = dashboard && important.length > 0
  const visible = archive ? matchingArchive : filter === 'all' ? (overview ? important : all) : matching.filter(r => inFilter(r, filter))
  const groups = query.trim() ? ['В названии', 'Другие совпадения', 'В пути'].map((label, rank) => ({
    key: String(rank), label, rows: visible.filter(r => hits.get(r)?.rank === rank),
  })) : groupRows(visible, grouping, s => {
    const { workspace, root } = project(s)
    return workspace?.id ?? wtKey(root)
  })
  if (!query.trim() && grouping === 'project') {
    for (const group of groups) group.label = project(group.rows[0].s).name
    groups.sort((a, b) => RANK[a.rows[0].cat] - RANK[b.rows[0].cat] || a.label.localeCompare(b.label, 'ru'))
  }
  let remaining = PAGE + more
  const renderedGroups = groups.map((g) => ({ ...g, total: g.rows.length, rows: overview ? g.rows.slice(0, 3) : g.rows.filter(() => {
    if (remaining <= 0) return false
    remaining--
    return true
  }) }))
  const rendered = renderedGroups.flatMap((g) => g.rows)
  // Collapsed projects have no inventory on cold start. Read just the copies needed on this page.
  const missing = new Set<string>()
  for (const row of rendered) {
    for (const chat of [row.s, ...row.kids, ...row.related]) {
      const { workspace } = project(chat)
      if (workspace?.isGit && !trees[workspace.id]) missing.add(workspace.id)
    }
  }
  const missingIds = [...missing].sort().join(',')
  useEffect(() => {
    if (missingIds) void loadWorktreesOf(missingIds.split(','))
  }, [missingIds])
  // Только один видимый вопрос получает историю, при явном сворачивании detail равен null.
  const firstQuestion = dashboard && detail === undefined ? rendered.find(r =>
    r.cat === 'you' && r.who.waitingFor === 'answer' && waitsForMe(r.who)) : undefined
  const expanded = firstQuestion ? { root: firstQuestion.s.id, reply: firstQuestion.who.id } : detail
  const chosen = rendered.filter((r) => picked.has(r.s.id))
  const canArchive = chosen.filter((r) => archivable(r, sessionVisualState))
  const running = archive ? [] : chosen.filter((r) => r.s.status === 'running')

  const reset = () => { setPicked(new Set()); setDetail(undefined); setMore(0) }
  const updateFilter = (f: Filter) => { setState({ agentsMode: f }); reset(); setSelecting(false) }
  const showOlder = () => { setPeriod('0'); updateFilter('done') }
  const recent = overview ? all.filter(r => !needsAttention(r))
    .sort((a, b) => b.s.lastActivityAt - a.s.lastActivityAt).slice(0, 3) : []
  const issues = useMemo(() => {
    const bySession = new Map<string, typeof notices[number]>()
    for (const n of notices) if (n.sessionId && ['error', 'failed', 'escalation'].includes(n.kind) &&
      n.at > (bySession.get(n.sessionId)?.at ?? 0)) bySession.set(n.sessionId, n)
    return bySession
  }, [notices])
  function confirmArchive(ids: string[]) {
    openDialog({
      kind: 'confirm', title: 'Убрать выбранные работы в архив?', text: 'Работы и их завершённые чаты исчезнут из списка. Вернуть чаты можно из раздела «Архив».',
      ok: 'В архив', onConfirm: () => {
        if (bulkBusy) return
        const state = getState()
        const safe = agentRows(state.sessions, sessionVisualState, false, {
          ...options, ...reviewSources(state.tasks, state.notifications),
        }).filter((r) => ids.includes(r.s.id) && archivable(r, sessionVisualState))
        const sessions = new Map(safe.flatMap((r) => [r.s, ...r.kids, ...r.related])
          .filter((s) => !s.archived && !s.virtual).map((s) => [s.id, s]))
        setBulkBusy(true)
        void archiveMany([...sessions.values()]).then(done => {
          setPicked(current => {
            const next = new Set(current)
            for (const row of safe) {
              if (!current.has(row.s.id) || !done.has(row.s.id)) continue
              next.delete(row.s.id)
              // A remaining child or related chat can become the row after its parent disappears.
              for (const chat of [...row.kids, ...row.related]) {
                if (sessions.has(chat.id) && !done.has(chat.id)) next.add(chat.id)
              }
            }
            return next
          })
        }).finally(() => setBulkBusy(false))
      },
    })
  }

  return (
    <div className="agents-view">
      <header className="ag-dashboard">
        <h1>Агенты</h1>
        <div className="ag-controls">
          <div className="search ag-search">
            <Search aria-hidden />
            <input ref={searchRef} className="input" type="search" placeholder="Поиск работ" aria-label="Поиск работ" value={query}
              onChange={e => { setQuery(e.target.value); reset() }} />
          </div>
          {!phrase && <Select size="sm" className="ag-grouping" label="Группировать" value={grouping} onChange={(g) => { setGroup(g); reset() }}
            display={grouping === 'none' ? 'Без групп' : <><span className="ag-group-label">Группы: </span>{GROUPS[grouping]}</>}
            options={(Object.keys(GROUPS) as GroupBy[]).filter(g => !archive || g !== 'status').map(g => ({ value: g, label: GROUPS[g] }))} />}
          <Select size="sm" label="Фильтр работ" value={filter} onChange={updateFilter}
            options={FILTERS.map(f => ({ value: f, label: `${FILTER_LABEL[f]} (${totals[f]})` }))} />
          {(selecting || visible.length > 0) && <button type="button" className="btn btn-sm" aria-pressed={selecting}
            onClick={() => { setSelecting(!selecting); setPicked(new Set()) }}>{selecting ? 'Отмена' : 'Выбрать'}</button>}
        </div>
      </header>
      <span className="sr-only" role="status" aria-atomic="true">{loaded && `Работ в разделе «${FILTER_LABEL[filter]}» по текущему фильтру: ${visible.length}`}</span>
      {selecting && rendered.length > 0 && (
        <div className="ag-selection" role="group" aria-label="Действия с выбранными чатами">
          <Checkbox checked={chosen.length === rendered.length} onChange={(on) => setPicked(on ? new Set(rendered.map((r) => r.s.id)) : new Set())}>
            Выбрать показанные ({rendered.length})
          </Checkbox>
          <span className="muted" role="status">Выбрано {chosen.length}</span>
          {archive ? <button type="button" className="btn btn-sm" disabled={!chosen.length || bulkBusy} onClick={() => void (async () => {
            setBulkBusy(true)
            try {
              for (const r of chosen) {
                if (await archiveSession(r.s, false)) setPicked(current => {
                  const next = new Set(current)
                  next.delete(r.s.id)
                  return next
                })
              }
            } finally { setBulkBusy(false) }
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

      <div ref={workspaceRef} className="ag-workspace" data-overview={overview || undefined}>
        {loaded && !archive && !query.trim() && (active.length > 0 || hidden > 0) && (
          <aside className="ag-insights" aria-label="Обзор работы">
            <section>
              <h2>Работы по статусу</h2>
              <div className="ag-distribution" aria-hidden="true">
                {DECISIONS.map(cat => counts[cat] > 0 && <span key={cat} data-cat={cat} style={{ flex: counts[cat] }} />)}
              </div>
              <div className="ag-breakdown" role="group" aria-label="Состояние работ">
                {DECISIONS.map(cat => <button type="button" key={cat} data-cat={cat} aria-pressed={filter === cat}
                  onClick={() => updateFilter(filter === cat ? 'all' : cat)}>
                  <span>{DECISION_LABEL[cat]}</span><strong>{counts[cat]}</strong>
                </button>)}
              </div>
            </section>
            {!!policy?.maxActiveWorkers && <section className="ag-resources">
              <h2>Нагрузка <span>{budget ? `${budget.usedSlots} из ${policy.maxActiveWorkers} мест` : 'Нет данных'}</span></h2>
              {budget && <progress aria-label="Занято мест" max={policy.maxActiveWorkers} value={budget.usedSlots} />}
              <div>В очереди <strong>{queuedExecutions}</strong></div>
              {budget && <div>Проверки <strong>{budget.activeBuilds} из {policy.maxConcurrentChecks ?? 1}</strong></div>}
              {!!budget?.waitingForMemory && <div>Ждут памяти <strong>{budget.waitingForMemory}</strong></div>}
              {!!budget?.waitingForBuild && <div>Ждут проверки <strong>{budget.waitingForBuild}</strong></div>}
              {!!planQueue.pending && <div>Ждут запуска в планах <strong>{planQueue.pending}</strong></div>}
            </section>}
            <section className="ag-history-panel">
              <h2>История <Select label="Давность неактивных работ" size="sm" value={period} options={PERIODS}
                description={period !== 'app' ? 'Период для неактивных работ' : !days ? 'В приложении показана вся история' :
                  days < 1 ? `Как в приложении · ${Math.round(days * 24)} ч` : `Как в приложении · ${days} дн.`}
                onChange={value => { setPeriod(value); reset() }} /></h2>
              {overview && recent.map(r => <button className="ag-past" key={r.s.id} type="button"
                onClick={() => openSession(r.s.id)} data-tip={r.s.title}>
                <span className="ellipsis">{r.s.title}</span><small>{ago(r.s.lastActivityAt, now)}</small>
              </button>)}
              {counts.done > 0 && <button className="link" type="button" onClick={() => updateFilter(filter === 'done' ? 'all' : 'done')}>
                {filter === 'done' ? 'К обзору' : `Без активности · ${counts.done}`}
              </button>}
              {hidden > 0 && <button className="link" type="button" onClick={showOlder}>Показать старые · {hidden}</button>}
            </section>
          </aside>
        )}
      {!loaded ? <Loading label="Загружаем работы…" /> : !visible.length ? (
        <div className="empty ag-empty">
          <h2>{phrase ? (totals.all || totals.archive ? 'В этом разделе совпадений нет' : 'Ничего не найдено')
            : hidden && (filter === 'all' || filter === 'done') ? 'За этот период работ нет' : EMPTY[filter]}</h2>
          {phrase && totals.all > 0 && <button type="button" className="link" onClick={() => { updateFilter('all'); searchRef.current?.focus() }}>
            Все работы · {totals.all}
          </button>}
          {phrase && totals.archive > 0 && <button type="button" className="link" onClick={() => { updateFilter('archive'); searchRef.current?.focus() }}>
            В архиве · {totals.archive}
          </button>}
          {query.trim() ? <button type="button" className="btn" onClick={() => { setQuery(''); reset(); searchRef.current?.focus() }}>Очистить поиск</button>
            : filter !== 'all' ? <button type="button" className="btn" onClick={() => { updateFilter('all'); searchRef.current?.focus() }}>Все работы</button>
            : hidden ? <button type="button" className="btn" onClick={showOlder}>Показать старые · {hidden}</button>
            : <><p>Здесь видно, кто занят, кто ждёт ответа и что уже готово.</p>
              <button type="button" className="btn btn-primary" onClick={() => openDialog({ kind: 'chat' })}>Начать чат</button></>}
        </div>
      ) : (
        <div key={JSON.stringify([filter, query, group])} className="ag-list">
          {renderedGroups.filter((g) => g.rows.length > 0).map((g) => (
            <section key={g.key} aria-label={g.label || (archive ? 'Архивные чаты' : 'Работы')}>
            {g.label && <h2 className="ag-group">{overview && g.key === 'you' ? 'Нужен ваш ответ' : g.label} <span className="num muted">{g.total}</span>
              {overview && g.total > g.rows.length && <button className="link" type="button" onClick={() => updateFilter(g.rows[0].cat)}>Показать все {g.total}</button>}
            </h2>}
              <ul className="ag-items">
                {g.rows.map((r) => (
                  <AgentRow duplicates={duplicates} key={r.s.id} r={r} pathHit={hits.get(r)?.path} missing={missingReports.has(r.who.id)} task={r.taskId ? taskMap.get(r.taskId) : undefined} project={project}
                    titleQuery={hits.get(r)?.rank === 0 ? phrase : undefined}
                    overview={overview} issue={issues.get(r.who.id)?.text}
                    detail={expanded?.root === r.s.id ? expanded : null} onDetail={setDetail}
                    selecting={selecting} picked={picked.has(r.s.id)} onPick={() => setPicked((p) => toggle(p, r.s.id))} />
                ))}
              </ul>
            </section>
          ))}
          {!overview && rendered.length < visible.length && <MoreRows onMore={() => setMore(n => n + PAGE)} />}
        </div>
      )}
      </div>
    </div>
  )
}

function useAgentStep(session: Session) {
  const reason = useStore(st => st.executionBudget?.waitReasons?.[session.id], !!session.executionQueued)
  const toolActive = session.status === 'running' && session.lastEventKind === 'tool_running'
  const last = useStore(st => toolActive ? st.messages[session.id]?.at(-1) : undefined, toolActive)
  return agentStep(session, sessionVisualState(session), reason, last)
}

function Model({ session }: { session: Session }) {
  const configured = useStore((s) => s.agents.find((agent) => agent.id === session.agent)?.defaultModel)
  const { id, source } = sidebarModel(session, configured)
  return <span className="ag-model mono" data-tip={id ? `${source}: ${id}` : source}>
    {id ? <>{source === 'Модель' ? <span className="sr-only">Модель: </span> : <span>{source === 'Запрошенная модель' ? 'Выбрана' : 'Из настроек'} </span>}{id}</> : source}
  </span>
}

function AgentRow({ r, duplicates, task, project, detail, onDetail, selecting, picked, onPick, pathHit, titleQuery, missing, overview, issue }: {
  duplicates: Map<string, string>; overview: boolean; issue?: string
  pathHit?: string; titleQuery?: string; missing: boolean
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
  const ownName = ownPlan && workerName(s, ownPlan)
  const title = ownName?.primary || agentWorkTitle(duplicates.get(s.id) || s.title, selectingTask)
  const titleHit = titleQuery && !title.toLowerCase().includes(titleQuery)
    ? [s, ...r.kids, ...r.related].find(x => x.title.toLowerCase().includes(titleQuery)) : undefined
  const key = selectingTask?.key ?? agentTaskKey(s.title)
  const position = project(s)
  const repos = [...new Map([s, ...r.kids].map(project).filter(p => p.workspace?.isGit).map(p => [p.workspace?.id, p.name])).values()]
  const waiting = !s.archived && state !== 'auth' && (waitsForMe(who) || questionsForMe(who))
  const recipient = detail?.reply ? [s, ...r.kids, ...r.related].find(x => x.id === detail.reply && (waitsForMe(x) || questionsForMe(x))) : null
  const open = !!detail && (!detail.reply || !!recipient)
  const detailId = `agents-details-${encodeURIComponent(s.id)}`
  const toggleOpen = () => onDetail(open ? null : { root: s.id })
  const replyTo = (id: string) => {
    if (recipient?.id === id) { onDetail(null); return }
    onDetail({ root: s.id, reply: id })
    requestAnimationFrame(() => document.getElementById(detailId)?.focus())
  }
  const showReply = () => replyTo(who.id)
  const checkWork = r.cat === 'review' || (r.cat === 'done' && state !== 'stopped' && (s.status === 'done' || !!s.report?.summary || !!s.preview?.trim()))
  let primary = 'Открыть чат'
  let run = () => openSession(who.id)
  if (s.archived) { primary = 'Открыть чат'; run = () => openSession(s.id) }
  else if (waiting) { primary = state === 'waiting_permission' ? 'Решить запрос' : 'Ответить'; run = showReply }
  else if (state === 'auth') primary = 'Открыть вход'
  else if (state === 'interrupted') primary = 'Открыть чат'
  else if (missing) { primary = 'Открыть обзор'; run = () => openPanel(who.id, 'overview') }
  else if (r.cat === 'fail') primary = 'Открыть чат'
  else if (r.cat === 'review' && task) { primary = 'Проверить'; run = () => openTask(task.id) }
  else if (s.orchestrationPlan?.nodes.some(n => n.state !== 'accepted')) { primary = 'Открыть план'; run = () => openPanel(s.id, 'overview') }
  else if (checkWork) { primary = r.cat === 'review' ? 'Проверить' : 'Открыть результат'; run = () => openPanel(s.id, 'overview') }

  const step = useAgentStep(who)
  const stateLabel = s.archived ? 'В архиве' : missing ? 'Нет отчёта' : state === 'interrupted' ? 'Прервано'
    : waiting && state === 'stopped' ? 'Остановлен · ждёт ответа'
    : state === 'error' ? who.errorKind === 'not_started' ? 'Сбой запуска' : 'Ошибка шага'
    : r.cat === 'review' ? CAT_LABEL.review : r.cat === 'run' && catOf(state) === 'done' ? 'Выполняется фоновая команда'
    : r.cat === 'run' && catOf(state) === 'you' ? step || 'Ждёт решения команды'
    : s.origin === 'cli' && who === s && r.kids.some(k => k.cliPending && !k.archived) ? 'CLI · нет итога исполнителя'
    : r.cat === 'done' && task?.status === 'done' && state !== 'stopped' ? 'Задача принята' : statusText(who)
  const report = safeToolText((task && checkWork && taskReports(task, s).current?.summary) || who.report?.summary?.trim() || s.report?.summary?.trim() || '')
  const problem = r.cat === 'fail' ? safeToolText(who.startBlocked || who.acpRecovery?.detail || issue || report ||
    (who.errorKind === 'not_started' ? 'Агент не смог запуститься' : 'Ход прервался. Подробности в чате.')) : ''
  const context = problem || (!s.archived && step !== stateLabel && step) || (checkWork && report) ||
    (s.role && s.role !== 'solo' ? ROLE[s.role] : null)
  const branch = position.branch || (!position.tree && task?.assigneeSessionId === s.id ? task.branch : null)
  const { busy, queued, attention } = r
  const progress = teamProgress(r.kids, s.orchestrationPlan)
  const teamLabel = [progress.summary, busy > 0 && `В работе ${busy}`, queued > 0 && `В очереди ${queued}`, attention > 0 && `Требуют внимания ${attention}`].filter(Boolean).join(' · ')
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
      const buttons = [...(e.currentTarget.closest('.ag-list')?.querySelectorAll<HTMLButtonElement>('.ag-row .ag-name') ?? [])]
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
              onClick={() => openSession(s.id)} data-tip={s.title}>{title}</button>
            {key && (task
              ? <button type="button" className="chip chip-mono ag-key" onClick={() => openTask(task.id)} aria-label={`Открыть задачу ${key}`}>{key}</button>
              : !title.endsWith(key) && <span className="ag-key mono">{key}</span>)}
          </div>
          <div className="ag-meta">
            {ownName?.teamRole && <span className="ellipsis" data-tip={ownName.teamRole}>{ownName.teamRole}</span>}
            {pathHit && <span className="ellipsis" data-tip={pathHit}>{pathHit}</span>}
            {(!overview || !['fail', 'review'].includes(r.cat)) && <span className="ag-state">{!s.archived && who.report?.status === 'failed' ? `${stateLabel} · ошибка в отчёте` : stateLabel}</span>}
            <span data-tip={position.root}>{position.name}</span>
            {repos.length > 1 && <span data-tip={repos.join('\n')}>{repos.length} {plural(repos.length, 'репозиторий', 'репозитория', 'репозиториев')}</span>}
            {branch && <span className="ag-branch mono muted" data-tip={branch}><GitBranch aria-label="Ветка" /><span className="ellipsis">{branch}</span></span>}
            {who !== s && who !== titleHit && !s.archived && <span className="ag-who" data-tip={who.title}>{workerName(who, delegatePlan).primary || who.id}</span>}
            {s.queued > 0 && <span>В очереди {s.queued}</span>}
          </div>
          {titleHit && <button type="button" className="ag-workplace ag-match" onClick={() => openSession(titleHit.id)}>
            {duplicates.get(titleHit.id) || titleHit.title}{titleHit.archived && ' · в архиве'}
          </button>}
        </div>
        <div className="ag-context">
          <span className="ag-identity">
            {context && !recipient && !(open && context === (problem || report)) &&
              <span className="ellipsis" data-tip={context}>{context}</span>}
          </span>
          {!!s.orchestrationPlan?.nodes.length && <progress className="ag-progress" aria-label="Принято этапов" max={s.orchestrationPlan.nodes.length} value={progress.accepted} />}
          {(r.kids.length > 0 || s.orchestrationPlan) && !recipient && <button type="button" className="ag-team-count" onClick={toggleOpen}
            aria-expanded={open} aria-label={`Команда: ${r.kids.length}. ${teamLabel}`}>
            <UsersRound aria-hidden /><span>{teamLabel || `Исполнители: ${r.kids.length}`}</span>
          </button>}
        </div>
        <time className="ag-time muted num" dateTime={new Date(who.lastActivityAt).toISOString()} data-tip={fullTime(who.lastActivityAt)}>{ago(who.lastActivityAt, now)}</time>
        <div className="ag-actions">
          {!recipient && <button type="button" className={`btn btn-sm ${waiting ? 'btn-primary' : 'btn-ghost'}`} onClick={run} aria-label={`${primary} · ${title}`}
            aria-expanded={waiting ? false : undefined}>{primary}</button>}
          <MenuButton label={`Действия: ${title}`} icon={<Ellipsis aria-hidden />} align="right" className="icon-btn-sm" items={menu} />
        </div>
      </div>
      {recipient && <div id={detailId} className="ag-detail ag-reply" tabIndex={-1}
        onKeyDown={e => {
          if (e.key === 'Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing) {
            e.preventDefault()
            onDetail(null)
            document.getElementById(`agent-title-${encodeURIComponent(s.id)}`)?.focus()
          }
        }}>
        {recipient.id !== s.id && <button className="link ag-recipient" type="button" onClick={() => openSession(recipient.id)}>
          Ответ для исполнителя · {duplicates.get(recipient.id) || recipient.title || recipient.id}
        </button>}
        <WaitingItem key={recipient.id} s={recipient} compact />
      </div>}
      {detail && !detail.reply && <div id={detailId} className="ag-detail" tabIndex={-1}>
        {(problem || report) && <div className="ag-report" tabIndex={0} role="region" aria-label={problem ? 'Причина ошибки' : 'Отчёт исполнителя'}>{problem || report}</div>}
        <div className="ag-detail-foot">
          <Model session={s} />
          <button type="button" className="btn btn-sm" onClick={() => openSession(s.id)}>Открыть чат и полный ответ</button>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => openPanel(s.id, 'changes')}><FolderGit2 aria-hidden />Файлы и изменения</button>
          {r.related.length > 0 && <details className="ag-related"><summary>Связанные чаты ({r.related.length})</summary>
            <ul>{r.related.map((x) => <li key={x.id}><button type="button" className="btn btn-sm btn-ghost" onClick={() => openSession(x.id)}>{agentWorkTitle(x.title)} <span className="muted">{[project(x).name, project(x).branch].filter(Boolean).join(' · ')}</span></button></li>)}</ul>
          </details>}
        </div>
        {s.orchestrationPlan && <PlanProgress plan={s.orchestrationPlan} />}
        {r.team.some((n) => !n.s.archived) && <section aria-label="Команда">
          <h3>Команда</h3>
          <TeamList duplicates={duplicates} nodes={r.team.filter((n) => !n.s.archived)} project={project} onReply={replyTo} />
        </section>}
        {r.team.some((n) => n.s.archived) && <details className="ag-archive-team">
          <summary>Исполнители в архиве ({r.team.filter((n) => n.s.archived).length})</summary>
          <TeamList duplicates={duplicates} nodes={r.team.filter((n) => n.s.archived)} project={project} />
        </details>}
      </div>}
    </li>
  )
}

function TeamList({ nodes, project, onReply, duplicates }: { duplicates: Map<string, string>; nodes: TeamMember[]; project: LocationOf; onReply?: (id: string) => void }) {
  const sessions = useThrottledStore(st => st.sessions, 300)
  const [limit, setLimit] = useState(TEAM_PAGE)
  return <>
    <ul className="ag-team">
      {nodes.slice(0, limit).map(({ s, depth }) => {
        const { root: path, name: place, branch, kind } = project(s)
        const folder = kind === 'linked' || kind === 'tree' ? basename(path) : ''
        const name = workerName(s, workerPlan(s, sessions))
        return (
        <li key={s.id} className={`ag-member ag-depth-${Math.min(depth, 3)}`} data-depth={depth}>
          <StatusIcon session={s} />
          <div className="ag-member-main">
            <button type="button" className="ag-name" onClick={() => openSession(s.id)} data-tip={name.details}>{duplicates.get(s.id) || agentWorkTitle(name.primary)}</button>
            {name.secondary && <span className="muted">{name.secondary}</span>}
            <div className="ag-meta">
              {s.role && <span>{s.virtual ? builtInLabel(s) : name.teamRole || ROLE[s.role]}</span>}
              <button type="button" className="ag-workplace" data-tip={path} onClick={() => openWorktreeOverview(path)}>
                {place}{folder && folder !== branch && folder !== place && ` / ${folder}`}{branch && ` · ${branch}`}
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
    {limit < nodes.length && <MoreRows onMore={() => setLimit(n => n + TEAM_PAGE)} />}
  </>
}

function MemberStatus({ session }: { session: Session }) {
  const line = useStateLine(session)
  const step = useAgentStep(session)
  return <span>{step || line || statusText(session)}</span>
}
