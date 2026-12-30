import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { loadDraft, saveDraft } from '../lib/draft'
import { taskProject } from '../lib/taskProjects'
import { runAction, runJob } from '../lib/jobs'
import { Skeleton } from '../components/bits'
import {
  closestCorners, DndContext, DragOverlay, KeyboardSensor, PointerSensor, useDroppable, useSensor, useSensors,
  type Announcements, type DragEndEvent, type DragOverEvent, type DragStartEvent,
} from '@dnd-kit/core'
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Columns3, GripVertical, ListFilter, RefreshCw, Search } from 'lucide-react'
import { api, errorText } from '../api'
import { getState, openScreen, openTask, setState, toast, upsert, useFeature, useStore } from '../store'
import { COLUMNS, statusLabel } from '../lib/format'
import { boardScope, byOrder, expectedBinding, inBoardScope, settleTask, type BoardScope } from '../lib/tasks'
import type { Task, TaskStatus } from '../types'
import { TaskCard, type BoardCtx } from '../components/board/TaskCard'
import { batchOwners } from '../lib/taskBatch'
import { BatchHandoff } from '../components/board/BatchHandoff'
import { TaskPage } from '../components/board/TaskPage'
import { Button, Checkbox, Popover, RefreshButton, Segmented, Select } from '../components/ui'
import { TaskList } from '../components/board/TaskList'
import { MoreRows } from '../components/ScrollList'
import { useHistoryCutoff, useSbPrefs } from '../components/WorkspaceParams'
import { ErrorBoundary } from '../components/ErrorBoundary'
import { useVisibleRefresh } from '../lib/useVisibleRefresh'
import { useNow } from '../lib/useNow'
import { ago } from '../lib/format'
import { TrackerNotice } from '../components/board/TrackerNotice'
import '../components/board/taskTracker.css'
import './taskOverview.css'
import { useSettings } from '../lib/agents'

type Cols = Record<TaskStatus, string[]>
const COL_PREFIX = 'col:'

export function BoardView() {
  const tasks = useStore((s) => s.tasks)
  const loaded = useStore((s) => s.loaded)
  const sessions = useStore((s) => s.sessions)
  const workspaces = useStore((s) => s.workspaces)
  const agents = useStore((s) => s.agents)
  const syncEnabled = useStore((s) => s.integrations.tasks)
  const trackerProblem = useStore((s) => s.integrations.tasksProblem)
  // the task page over the board (store view): the board stays mounted under it, its filters and scroll kept
  const openId = useStore((s) => (s.view.kind === 'screen' && s.view.detail?.kind === 'task' ? s.view.detail.id : null))
  const settings = useSettings()
  const board = settings?.board
  const notifications = useStore((s) => s.notifications)
  const [allStatuses, setAllStatusesState] = useState(() => !!loadDraft<boolean>('board:allStatuses'))
  const setAllStatuses = (value: boolean) => { setAllStatusesState(value); saveDraft('board:allStatuses', value || null) }
  const [trackerSync, setTrackerSync] = useState<Record<string, { text: string; from: string | null; at: number }>>({})
  const [syncError, setSyncError] = useState<string | null>(null)
  const cutoff = useHistoryCutoff()
  const { chatsMaxAgeDays } = useSbPrefs()
  const [showEarlier, setShowEarlier] = useState(false)
  useEffect(() => setShowEarlier(false), [chatsMaxAgeDays, allStatuses])
  const doneLane = allStatuses || !board?.columns?.length || board.columns.some(c => c.status === 'done')
  const hiddenStatuses = (board?.columns?.length ?? 5) < 5

  const [savedScope, setSavedScope] = useState<BoardScope | null>(() => loadDraft<BoardScope>('board:scope') ??
    (loadDraft<boolean>('board:mine') ? 'mine' : null))
  const scope = boardScope(savedScope, syncEnabled)
  const onlyMine = scope === 'mine'
  const scopeChanged = scope !== boardScope(null, syncEnabled)
  const scoped = useMemo(() => tasks.filter(task => inBoardScope(task, scope)), [tasks, scope])
  const [sort, setSort] = useState<'order' | 'priority'>(() => loadDraft<'order' | 'priority'>('board:sort') ?? 'order')
  const filterScope = (value: BoardScope | null) => {
    setSavedScope(value)
    saveDraft('board:scope', value)
    saveDraft('board:mine', null)
  }

  const [query, setQueryState] = useState(() => loadDraft<string>('board:query') ?? '')
  const setQuery = (value: string) => { setQueryState(value); saveDraft('board:query', value || null) }
  // «Список · Доска»: the list by default (hand tasks to the agent), the kanban for those who want it
  const [layout, setLayoutState] = useState<'list' | 'board'>(() => loadDraft<'list' | 'board'>('board:layout') ?? 'list')
  const setLayout = (v: 'list' | 'board') => { setLayoutState(v); saveDraft('board:layout', v === 'list' ? null : v) }
  const [savedRepo, setRepoState] = useState(() => loadDraft<string>('board:repo') ?? '')
  const projects = workspaces.filter(taskProject)
  const repo = projects.some(w => w.id === savedRepo) ? savedRepo : ''
  const setRepo = (value: string) => { setRepoState(value); saveDraft('board:repo', value || null) }
  const [showHidden, setShowHiddenState] = useState(() => !!loadDraft<boolean>('board:showHidden'))
  const setShowHidden = (value: boolean) => { setShowHiddenState(value); saveDraft('board:showHidden', value || null) }
  const [drag, setDrag] = useState<{ task: Task; cols: Cols } | null>(null)
  const batchOn = useStore(s => s.features.includes('handoff-task-ids'))
  const [batchOpen, setBatchOpen] = useState(false)
  const [trackerTarget, setTrackerTarget] = useState<string | null>(null)
  const importOn = useFeature('tracker-import')
  const trackerOff = !syncEnabled && settings?.integrations?.tasks?.enabled === false
  const [importOpen, setImportOpen] = useState(false)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const filtersRef = useRef<HTMLButtonElement>(null)
  const importRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const returnTo = useRef<HTMLElement | null>(null)
  const wasOpen = useRef(!!openId)
  useEffect(() => {
    if (wasOpen.current && !openId) {
      setTrackerTarget(null)
      const target = returnTo.current
      if (target?.isConnected) target.focus()
      else searchRef.current?.focus()
      returnTo.current = null
    }
    wasOpen.current = !!openId
  }, [openId])
  const [manualSync, setSyncing] = useState(false)
  const tracker = useStore((s) => s.integrations)
  const syncing = manualSync || !!tracker.tasksSyncing
  const now = useNow()
  useVisibleRefresh(syncEnabled && !openId ? 'tasks' : null, () => {
    if (syncing || Date.now() - (tracker.tasksCheckedAt ?? 0) < 60_000) return
    void api('POST', '/tasks/sync?ifStale=1').catch(() => undefined)
  })

  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks])

  useEffect(() => {
    const ids = Object.keys(trackerSync)
    if (!ids.length) return
    let changed = false
    const next = { ...trackerSync }
    for (const id of ids) {
      const t = byId.get(id)
      const p = next[id]
      const note = notifications.find((n) => n.taskId === id && n.at >= p.at && (n.kind === 'error' || n.kind === 'failed'))
      if (note) toast(note.text, 'error')
      if (note || !t || t.externalStatus !== p.from || Date.now() - p.at > 20_000) { delete next[id]; changed = true }
    }
    if (changed) setTrackerSync(next)
    const t = window.setTimeout(() => setTrackerSync((m) => Object.fromEntries(Object.entries(m).filter(([, v]) => Date.now() - v.at < 20_000))), 4000)
    return () => window.clearTimeout(t)
  }, [byId, notifications, trackerSync])
  const ctx = useMemo<BoardCtx>(() => {
    const kids = new Map<string, Task[]>()
    for (const t of tasks) if (t.parentId) kids.set(t.parentId, [...(kids.get(t.parentId) ?? []), t])
    return {
      byId, kids, owners: batchOwners(sessions),
      sessions: new Map(sessions.map((s) => [s.id, s])),
      workspaces: new Map(workspaces.map((w) => [w.id, w])),
      agents: new Map(agents.map((a) => [a.id, a])),
      onOpen: openTask,
      openTracker: syncEnabled ? id => { setTrackerTarget(id); openTask(id) } : undefined,
      showRepo: !repo && workspaces.length > 1,
      trackerSync,
    }
  }, [tasks, byId, sessions, workspaces, agents, repo, trackerSync, syncEnabled])

  const q = query.trim().toLowerCase()
  const { cols, earlier } = useMemo(() => {
    const out = Object.fromEntries(COLUMNS.map((c) => [c.id, [] as string[]])) as Cols
    let earlier = 0
    for (const t of [...scoped].sort(byOrder)) {
      if (repo && t.workspaceId !== repo) continue
      if (q && ![t.id, t.title, t.externalId ?? '', ...t.labels, t.description ?? ''].some((v) => v.toLowerCase().includes(q))) continue
      // Hidden tasks stay findable by their key.
      if (t.hidden && !showHidden && !(q && [t.id, t.externalId ?? ''].some((v) => v.toLowerCase().includes(q)))) continue
      if (!q && !showEarlier && t.status === 'done' && (!doneLane || (cutoff > 0 && t.updatedAt < cutoff))) {
        earlier++
        continue
      }
      out[t.status]?.push(t.id)
    }
    return { cols: out, earlier }
  }, [scoped, q, repo, showHidden, cutoff, showEarlier, doneLane])

  // Search and local history can reveal a column omitted from the team's board.
  const lanes = useMemo(() => {
    const conf = board?.columns?.length ? board.columns : COLUMNS.map(c => ({ status: c.id, label: c.label, trackerStatuses: [] as string[] }))
    const extra = COLUMNS.filter(c => !conf.some(x => x.status === c.id) &&
      (allStatuses || (cols[c.id].length > 0 && (q || (showEarlier && c.id === 'done')))))
    return [...conf.map(c => ({ ...c, muted: false })), ...extra.map(c => ({ status: c.id, label: c.label, trackerStatuses: [] as string[], muted: true }))]
  }, [board, allStatuses, cols, q, showEarlier])

  const shown = drag?.cols ?? cols

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )

  const colOf = (c: Cols, id: string): TaskStatus | undefined =>
    id.startsWith(COL_PREFIX) ? (id.slice(COL_PREFIX.length) as TaskStatus) : COLUMNS.find((x) => c[x.id].includes(id))?.id

  const onDragStart = ({ active }: DragStartEvent) => {
    const id = String(active.id)
    const task = byId.get(id)
    if (task) setDrag({ task, cols })
  }

  const onDragOver = ({ active, over }: DragOverEvent) => {
    if (!drag || !over) return
    const from = colOf(drag.cols, String(active.id))
    const to = colOf(drag.cols, String(over.id))
    if (!from || !to || from === to) return
    const target = drag.cols[to]
    const overIndex = target.indexOf(String(over.id))
    const rect = active.rect.current.translated
    const below = rect && overIndex >= 0 ? rect.top > over.rect.top + over.rect.height / 2 : false
    const at = overIndex >= 0 ? overIndex + (below ? 1 : 0) : target.length
    setDrag({
      ...drag,
      cols: {
        ...drag.cols,
        [from]: drag.cols[from].filter((x) => x !== active.id),
        [to]: [...target.slice(0, at), String(active.id), ...target.slice(at)],
      },
    })
  }

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    const d = drag
    setDrag(null)
    if (!d || !over) return
    const id = String(active.id)
    const col = colOf(d.cols, id)
    if (!col) return
    let list = d.cols[col]
    const overId = String(over.id)
    if (!overId.startsWith(COL_PREFIX) && list.includes(overId) && overId !== id) {
      list = arrayMove(list, list.indexOf(id), list.indexOf(overId))
    }
    const at = list.indexOf(id)
    const beforeId = list[at + 1] ?? null
    if (col === d.task.status && cols[col][cols[col].indexOf(id) + 1] === (beforeId ?? undefined)) return
    void move(d.task, col, beforeId, list[at - 1] ?? null)
  }

  /** Optimistic move; the server's answer (or the WS echo) settles the final order. */
  const move = (original: Task, status: TaskStatus, beforeId: string | null, afterId: string | null) => runAction(`move-task:${original.id}`, 'Перемещаем задачу', async () => {
    const { id } = original
    const prev = afterId ? byId.get(afterId)?.order : undefined
    const next = beforeId ? byId.get(beforeId)?.order : undefined
    const order = prev !== undefined && next !== undefined ? (prev + next) / 2 : prev !== undefined ? prev + 1 : next !== undefined ? next - 1 : 0
    const pending = { ...original, status, order }
    const at = Date.now()
    setState((s) => ({ tasks: settleTask(s.tasks, original, pending) }))
    try {
      const saved = await api<Task>('POST', `/tasks/${encodeURIComponent(id)}/move`, { status, beforeId, ...expectedBinding(original) })
      setState((s) => ({ tasks: settleTask(s.tasks, pending, saved) }))
      // The harness moves the tracker on its own; show it on the card until the tracker status changes or a warning comes.
      if (syncEnabled && board?.moveSyncsTracker && original.externalId && status !== original.status) {
        setTrackerSync((m) => ({ ...m, [id]: { text: 'трекер: перевод…', from: original.externalStatus, at } }))
      }
    } catch (e) {
      setState((s) => ({ tasks: settleTask(s.tasks, pending, original) }))
      throw e
    }
  })

  const sync = async () => {
    setSyncing(true)
    setSyncError(null)
    try {
      const res = await runJob('Синхронизация с трекером', async (jobId) => {
        try { return await api<{ imported: number; updated: number }>('POST', '/tasks/sync', undefined, { jobId }) }
        catch (error) { setSyncError(errorText(error)); throw error }
      })
      if (res) toast(`Синхронизировано: новых ${res.imported}, обновлено ${res.updated}`, 'ok')
    } finally { setSyncing(false) }
  }

  const announcements: Announcements = {
    onDragStart: ({ active }) => `Задача ${active.id} поднята.`,
    onDragOver: ({ active, over }) => (over ? `Задача ${active.id} в колонке «${statusLabel(colOf(shown, String(over.id)) ?? 'todo', board)}».` : `Задача ${active.id} вне колонок.`),
    onDragEnd: ({ active, over }) => (over ? `Задача ${active.id} перемещена.` : `Задача ${active.id} отпущена на месте.`),
    onDragCancel: ({ active }) => `Перемещение задачи ${active.id} отменено.`,
  }

  const dragged = drag?.task

  if (!loaded) return <div className="board-view"><div className="board-loading"><Skeleton rows={8} label="Загрузка задач…" /></div></div>

  const resetFilters = () => {
    setQuery('')
    setRepo('')
    setShowHidden(false)
    setShowEarlier(false)
    setAllStatuses(false)
    filterScope(null)
  }
  const activeFilters = Number(!!repo) + Number(hiddenStatuses && allStatuses) + Number(showHidden)
  const filters = (
    <>
      {(projects.length > 1 || repo) && (
        <Select label="Фильтр по проекту" value={repo} onChange={setRepo} options={[{ value: '', label: 'Все проекты' }, ...projects.map(w => ({ value: w.id, label: w.name, hint: w.path }))]} />
      )}
      {hiddenStatuses && <Checkbox checked={allStatuses} onChange={setAllStatuses}>Все статусы</Checkbox>}
      <Checkbox checked={showHidden} onChange={setShowHidden}>Показать скрытые задачи</Checkbox>
      <Button size="sm" variant="ghost" disabled={!activeFilters && !query && !scopeChanged} onClick={resetFilters}>Сбросить фильтры и поиск</Button>
    </>
  )
  const listIds = lanes.flatMap((c) => shown[c.status] ?? [])
  if (sort === 'priority') {
    const rank = { high: 0, medium: 1, low: 2 }
    const priority = (id: string) => {
      const value = byId.get(id)?.priority
      return value ? rank[value] : 3
    }
    listIds.sort((a, b) => priority(a) - priority(b))
  }

  return (
    <>
    <div className="board-view" inert={!!openId} onClickCapture={e => {
      const row = (e.target as Element).closest('.card, .task-row')
      if (row) returnTo.current = (e.target as Element).closest<HTMLElement>('.task-tracker-status') ?? row.querySelector('.card-title, .task-row-main')
    }}>
      <header className="view-head board-head">
        <h1>Задачи</h1>
        <span className="count" role="status" aria-atomic="true"><span className="sr-only">Показано задач </span>{listIds.length === scoped.length ? scoped.length : `${listIds.length} из ${scoped.length}`}</span>
        <div className="board-head-actions">
          {batchOn && listIds.length > 0 && <Button size="sm" variant="ghost" onClick={() => setBatchOpen(true)}>Выбрать задачи</Button>}
          {importOn && trackerOff && tasks.length > 0 && !trackerProblem && !syncError &&
            <Button size="sm" variant="ghost" onClick={() => { setState({ settingsCategory: 'tasks-connection' }); openScreen('settings') }}>Настроить трекер</Button>}
          {importOn && syncEnabled && (
            <>
              <button ref={importRef} type="button" className="btn btn-sm" aria-expanded={importOpen} onClick={() => setImportOpen(!importOpen)} data-tip="Добавить задачу из трекера по ключу или ссылке">
                <Search aria-hidden />
                По ключу
              </button>
              <ImportPopover anchor={importRef} open={importOpen} onClose={() => setImportOpen(false)} onImported={id => { returnTo.current = importRef.current; openTask(id) }} />
            </>
          )}
          {syncEnabled && <div className="board-refresh">
            {!!tracker.tasksCheckedAt && <span className="muted num">проверено {ago(tracker.tasksCheckedAt, now)}</span>}
            <RefreshButton compact busy={syncing} onClick={sync} tip="Синхронизировать задачи с трекером" />
          </div>}
        </div>
      </header>
      <div className="task-scope-bar">
        <div className="search task-board-search">
          <Search aria-hidden />
          <input ref={searchRef} className="input" type="search" placeholder="Поиск задач" aria-label="Поиск задач" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <>
            <button ref={filtersRef} type="button" className="btn btn-sm btn-ghost" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}>
              <ListFilter />
              Фильтры{activeFilters > 0 && <span className="count">{activeFilters}</span>}
            </button>
            <Popover anchor={filtersRef} open={filtersOpen} onClose={() => setFiltersOpen(false)} placement="bottom-end" label="Фильтры" className="filters-pop">
              <div className="filters-body">{filters}</div>
            </Popover>
        </>
        <Segmented size="sm" label="Вид" value={layout} onChange={setLayout}
          options={[{ value: 'list', label: 'Список' }, { value: 'board', label: 'Доска' }]} />
        {(syncEnabled || savedScope || tasks.some(t => inBoardScope(t, 'tracker'))) &&
          <Select<BoardScope> size="sm" label="Источник задач" value={scope} onChange={filterScope}
            options={[{ value: 'tracker', label: 'Из трекера' }, { value: 'mine', label: 'На мне в трекере' },
              { value: 'local', label: 'Локальные' }, { value: 'all', label: 'Все задачи' }]} />}
        {layout === 'list' && <Select size="sm" label="Порядок задач" value={sort} onChange={(value) => { setSort(value); saveDraft('board:sort', value === 'order' ? null : value) }}
          options={[{ value: 'order', label: 'В порядке доски' }, { value: 'priority', label: 'По приоритету' }]} />}
        {earlier > 0 && <button type="button" className="link" onClick={() => setShowEarlier(true)}>
          {doneLane ? 'Показать более ранние' : 'Показать завершённые'} · {earlier}
        </button>}
      </div>
      {(importOn && !trackerOff || trackerProblem || syncError) && <TrackerNotice problem={trackerProblem?.error || syncError}
        checked={tracker.tasksCheckedAt ? ago(tracker.tasksCheckedAt, now) : undefined} syncing={syncing} retry={() => void sync()} />}

      <div className="board-area">
      {!tasks.length ? (
        <div className="board-empty">
          <Columns3 aria-hidden />
          <h2>Задач пока нет</h2>
          {syncEnabled
            ? <Button variant="primary" icon={<RefreshCw />} busy={syncing} onClick={() => void sync()}>Синхронизировать с трекером</Button>
            : <><p>Подключите трекер, чтобы видеть назначенные вам задачи.</p>
              <Button size="sm" onClick={() => { setState({ settingsCategory: 'tasks-connection' }); openScreen('settings') }}>Настроить трекер</Button></>}
        </div>
      ) : !scoped.length ? (
        <div className="board-empty">
          <h2>{onlyMine ? 'Нет назначенных вам задач' : scope === 'tracker' ? 'Нет задач из трекера' : 'Нет локальных задач'}</h2>
          {syncEnabled && scope !== 'local' && <Button size="sm" icon={<RefreshCw />} busy={syncing} onClick={() => void sync()}>Загрузить из трекера</Button>}
          <Button size="sm" variant="ghost" onClick={() => filterScope('all')}>Показать все задачи</Button>
        </div>
      ) : !listIds.length && earlier ? (
        <div className="board-empty"><p>{doneLane ? 'За выбранный период задач нет.' : 'В выбранных колонках задач нет.'}</p></div>
      ) : !listIds.length ? (
        <div className="board-empty">
          <Search aria-hidden />
          <h2>Ничего не найдено</h2>
          <p>{query.trim() ? `Нет задач по запросу «${query.trim()}» с текущими фильтрами.` : 'Текущие фильтры скрывают все задачи.'}</p>
          {query.trim() || repo || scopeChanged
            ? <Button size="sm" onClick={() => { resetFilters(); searchRef.current?.focus() }}>Сбросить фильтры и поиск</Button>
            : <Button size="sm" onClick={() => { setShowHidden(true); setAllStatuses(hiddenStatuses); searchRef.current?.focus() }}>Показать скрытые задачи</Button>}
        </div>
      ) : layout === 'list' ? (
        <TaskList ids={listIds} ctx={ctx} />
      ) : (
      <DndContext
        sensors={sensors}
        collisionDetection={closestCorners}
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragEnd={onDragEnd}
        onDragCancel={() => setDrag(null)}
        accessibility={{
          announcements,
          screenReaderInstructions: { draggable: 'Чтобы переместить задачу, нажмите пробел. Стрелки двигают её, пробел отпускает, Escape отменяет.' },
        }}
      >
        <div className="board">
          {lanes.map((c) => (
            <Column key={c.status} status={c.status} label={c.label} ids={shown[c.status]} ctx={ctx} dragging={!!drag} muted={c.muted}
              tip={columnTip(c.trackerStatuses.length ? c.trackerStatuses : Object.entries(settings?.integrations?.tasks?.statusMap ?? {}).filter(([, v]) => v === c.status).map(([k]) => k), !!board?.moveSyncsTracker)} />
          ))}
        </div>
        <DragOverlay dropAnimation={{ duration: 180, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' }}>
          {dragged && <div className="card card-overlay"><TaskCard task={dragged} ctx={ctx} /></div>}
        </DragOverlay>
      </DndContext>
      )}
      </div>
    </div>
    {batchOpen && <BatchHandoff ids={listIds} ctx={ctx} onClose={() => setBatchOpen(false)} />}
    {openId && <ErrorBoundary area="страницу задачи"><TaskPage key={openId} task={byId.get(openId)} ctx={ctx} openTracker={trackerTarget === openId} /></ErrorBoundary>}
    </>
  )
}

/** «PROJ-1234 или ссылка на задачу» → POST /tasks/import; the imported task opens; errors stay in the popover. */
function ImportPopover({ anchor, open, onClose, onImported }: { anchor: RefObject<HTMLElement | null>; open: boolean; onClose: () => void; onImported: (id: string) => void }) {
  const [ref, setRef] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const go = async () => {
    if (!ref.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      const before = getState().tasks
      const t = await api<Task>('POST', '/tasks/import', { ref: ref.trim() })
      const previous = before.find(row => row.id === t.id)
      const current = getState().tasks.find(row => row.id === t.id)
      if (current !== previous && (!current || current.externalId !== t.externalId || current.source !== t.source)) {
        setError('Привязка задачи изменилась. Проверьте карточку на доске.')
        return
      }
      if (current === previous) setState((s) => ({ tasks: upsert(s.tasks, t) }))
      if ((current ?? t).hidden) toast(`${t.externalId ?? t.id} скрыта с доски`, 'info')
      setRef('')
      onClose()
      onImported(t.id)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Popover anchor={anchor} open={open} onClose={onClose} placement="bottom-end" label="Добавить по ключу" className="import-pop">
      <form className="import-form" onSubmit={(e) => { e.preventDefault(); void go() }}>
        <input className="input mono" autoFocus aria-label="Ключ или ссылка" placeholder="PROJ-1234 или ссылка на задачу" value={ref}
          onChange={(e) => { setRef(e.target.value); setError(null) }} aria-invalid={!!error} />
        <Button type="submit" variant="primary" size="sm" busy={busy} disabled={!ref.trim()}>Добавить</Button>
      </form>
      {error && <p className="field-error" role="alert">{error}</p>}
    </Popover>
  )
}

/** What a column means: which tracker statuses land in it, and whether moving a card changes the tracker (board.moveSyncsTracker). */
function columnTip(from: string[], syncs: boolean) {
  return `Колонка доски.${from.length ? ` Статусы трекера: ${from.join(', ')}.` : ''}\n${syncs ? 'Перенос карточки переводит задачу и в трекере.' : 'Перенос карточки не меняет статус в трекере.'}`
}

function Column({ status, label, ids, ctx, dragging, tip, muted }: { status: TaskStatus; label: string; ids: string[]; ctx: BoardCtx; dragging: boolean; tip: string; muted?: boolean }) {
  const { setNodeRef, isOver } = useDroppable({ id: COL_PREFIX + status })
  const [limit, setLimit] = useState(32)
  const visible = ids.slice(0, limit)

  return (
    <section className="col" aria-labelledby={`col-${status}`} data-over={isOver} data-muted={muted || undefined}>
      <header className="col-head">
        <span className="col-mark" data-s={status} aria-hidden />
        <h2 id={`col-${status}`} data-tip={tip}>{label}</h2>
        <span className="col-count num">{ids.length}</span>
      </header>
      <SortableContext id={status} items={visible} strategy={verticalListSortingStrategy}>
        <div ref={setNodeRef} className="col-body">
          {visible.map((id) => {
            const t = ctx.byId.get(id)
            return t ? <SortableCard key={id} task={t} ctx={ctx} /> : null
          })}
          {limit < ids.length && <MoreRows onMore={() => setLimit(n => n + 32)} />}
          {ids.length === 0 && dragging && <div className="col-empty">Перетащите сюда</div>}
        </div>
      </SortableContext>
    </section>
  )
}

const SortableCard = memo(function SortableCard({ task, ctx }: { task: Task; ctx: BoardCtx }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: task.id })
  const style: CSSProperties = { transform: CSS.Translate.toString(transform), transition }
  return (
    <article
      ref={setNodeRef}
      style={style}
      className="card"
      data-task-id={task.id}
      data-placeholder={isDragging}
      data-status={task.status}
      data-hidden={task.hidden}
      onPointerDown={e => {
        if (e.pointerType !== 'touch') listeners?.onPointerDown?.(e)
      }}
      aria-label={`${task.externalId || task.id}: ${task.title}`}
      onClick={() => ctx.onOpen(task.id)}
    >
      <TaskCard task={task} ctx={ctx} handle={
        <button ref={setActivatorNodeRef} type="button" className="icon-btn icon-btn-sm card-grip"
          {...attributes} {...listeners} aria-label={`Переместить задачу ${task.externalId ?? task.id}`}
          data-tip="Переместить задачу (пробел, затем стрелки)"
          onPointerDown={e => { e.stopPropagation(); listeners?.onPointerDown?.(e) }}
          onClick={e => e.stopPropagation()}>
          <GripVertical aria-hidden />
        </button>
      } />
    </article>
  )
})
