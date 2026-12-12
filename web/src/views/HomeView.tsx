import { REQUEST_PLACEHOLDER, useComposerSuggest } from '../components/chat/Suggest'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useTextareaHeight } from '../lib/useTextareaHeight'
import { RequestStarters } from '../components/RequestStarters'
import { ArrowUp, FolderOpen, GitCompareArrows, LoaderCircle, MessageSquare, SlidersHorizontal, Wrench } from 'lucide-react'
import { api, errorText } from '../api'
import { openDialog, openScreen, openSession, openWorktree, showPanel, toast, useFeature, useStore } from '../store'
import { adoptSession, sessionActionKey } from '../lib/actions'
import { runAction, useActionJob } from '../lib/jobs'
import { loadDraft, saveDraft } from '../lib/draft'
import { ago, normPath } from '../lib/format'
import { dur, sessionVisualState, STATE_LABEL, type VisualState } from '../lib/sessionState'
import { useCurrentTool, useElapsed, useTurnStart } from '../lib/live'
import { approvalOption } from '../components/AgentModes'
import { FULL_ACCESS, modeShort, useSettings } from '../lib/agents'
import { useNow } from '../lib/useNow'
import { listedChat } from '../lib/pending'
import type { Session, Settings, Task } from '../types'
import { StatusIcon } from '../components/bits'
import { CliGlyph } from '../components/Sidebar'
import { Select } from '../components/ui'
import { ModelPicker } from '../components/pickers/ModelPicker'
import { FolderPicker } from '../components/FolderPicker'
import { ReworkPopover } from '../components/board/Rework'
import { TargetsLine } from '../components/ReleaseTargets'
import { SetupView, useSetupNeeded } from './SetupView'
import { loadWorktrees } from '../ws'

const REF = /https?:\/\/\S+|[A-Z][A-Z0-9_]+-\d+/
const fill = (tpl: string, v: Record<string, string>) => tpl.replace(/\{(\w+)\}/g, (m, k: string) => (k in v ? v[k] : m))

/**
 * What the agent will get, as the server builds it: a task link/key → the agent's task template («/full-task {taskUrl}{notes}»),
 * anything else → its free-text template. With `handoff-dry-run` the server says it itself (POST /handoff dryRun).
 */
function usePromptPreview(input: string, notes: string, agentId: string, targets: string[], workspaceId?: string) {
  const settings = useSettings()
  const dryRun = useFeature('handoff-dry-run')
  const [server, setServer] = useState<string | null>(null)
  const text = input.trim()
  useEffect(() => {
    setServer(null)
    if (!dryRun || !text) return
    let live = true
    const t = window.setTimeout(() => {
      api<{ prompt?: string }>('POST', '/handoff', { dryRun: true, input: text, notes: notes.trim() || undefined, agent: agentId || undefined, workspaceId, ...(targets.length ? { targets } : {}) })
        .then((r) => { if (live && r?.prompt) setServer(r.prompt) }, () => undefined)
    }, 300)
    return () => { live = false; window.clearTimeout(t) }
  }, [dryRun, text, notes, agentId, workspaceId, targets.join('|')]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!text) return ''
  if (dryRun) return server ?? ''
  const conf = settings?.agents[agentId] as ({ taskPromptTemplate?: string | null; freePromptTemplate?: string | null } | undefined)
  const ref = text.match(REF)?.[0]
  const rest = [ref ? text.replace(ref, '').trim() : '', notes.trim()].filter(Boolean).join(' ')
  if (ref && conf?.taskPromptTemplate) return fill(conf.taskPromptTemplate, { taskUrl: ref, key: ref, title: '', notes: rest ? ` ${rest}` : '' }).trim()
  const free = conf?.freePromptTemplate ?? '{text}{notes}' // the server says the agent's default (settings)
  return fill(free, { text, notes: notes.trim() ? ` ${notes.trim()}` : '' }).trim()
}

/**
 * «Главная»: hand a task to the agent the way the CLI does it (/full-task <link> in the projects folder: the agent picks
 * the repository itself), and see what the agents are doing now.
 */
export function HomeView() {
  // a fresh install: the first-run setup stands in for «Главная» until it is done or skipped
  const setup = useSetupNeeded()
  if (setup) return <div className="home-view"><div className="home-col"><SetupView /></div></div>
  return (
    <div className="home-view">
      <div className="home-col">
        <Handoff />
        <Now />
      </div>
    </div>
  )
}

type HomeMode = 'auto' | 'chat' | 'task'

function Handoff() {
  const [kind, setKind] = useState<HomeMode>(() => loadDraft<HomeMode>('home:mode') ?? 'auto')
  const inputKey = 'home:request'
  const [legacyKey] = useState(() => loadDraft('home:kind') === 'chat' && loadDraft('home:chat') ? 'home:chat' : 'home:input')
  const agents = useStore((s) => s.agents)
  const defaultAgent = useStore((s) => s.defaultAgent)
  const workspaces = useStore((s) => s.workspaces)
  const root = workspaces.find((w) => w.kind === 'root')
  const repos = workspaces.filter((w) => !w.kind)
  // where the agent starts: the projects folder; without one (not everyone keeps all projects in one), a project
  const [projectId, setProjectId] = useState(() => loadDraft<string>(`${inputKey}:project`) ?? loadDraft<string>(`${legacyKey}:project`))
  const [worktree, setWorktree] = useState('')
  const chooseProject = (id: string) => { setProjectId(id); setWorktree(''); saveDraft(`${inputKey}:project`, id) }
  const where = workspaces.find((w) => w.id === projectId) ?? root ?? (repos.length === 1 ? repos[0] : undefined)
  const task = kind === 'task' || (kind === 'auto' && !!where)
  const treeProject = kind === 'chat' && where?.isGit ? where.id : undefined
  const worktrees = useStore((s) => treeProject ? s.worktrees[treeProject] : undefined)
  useEffect(() => { if (treeProject) void loadWorktrees(treeProject) }, [treeProject])
  const cwd = worktrees?.find((w) => w.path === worktree)?.path ?? where?.path
  const workspaceId = where?.kind === 'root' ? undefined : where?.id
  const handoffOn = useFeature('handoff')
  const enabled = agents.filter((a) => a.enabled)
  // the explicit choice, else the default agent (the agents list may arrive after the first render)
  const [picked, setAgentId] = useState<string | null>(null)
  const agentId = picked ?? (enabled.find((a) => a.id === defaultAgent) ?? enabled[0])?.id ?? ''
  const agent = agents.find((a) => a.id === agentId)
  const [model, setModel] = useState<string | null>(null)
  const [mode, setMode] = useState<string | null>(null)
  const [input, setInput] = useState(() => loadDraft<string>(inputKey) ?? loadDraft<string>(legacyKey) ?? loadDraft<string>('home:chat') ?? '')
  const [notes, setNotes] = useState(() => loadDraft<string>('home:notes') ?? '')
  const [optionsOpen, setOptionsOpen] = useState(() => !!notes)
  const request = useRef<{ key: string; id: string } | null>(null)
  const actionKey = `handoff:${inputKey}`
  const currentAction = useActionJob(actionKey)
  const scopedAction = useActionJob(task && handoffOn ? `home-handoff:${where?.id ?? ''}` : sessionActionKey('chat', { cwd }))
  const action = currentAction ?? scopedAction
  const job = !!action && !action.error
  const step = action?.step
  const [error, setError] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  useTextareaHeight(box, input, 260)
  const [targets, setTargets] = useState<string[]>([]) // «Куда»: empty until the text or the person sets it (then sent as is)
  const preview = usePromptPreview(task && optionsOpen ? input : '', notes, agentId, targets, workspaceId)
  const [previewOpen, setPreviewOpen] = useState(false)

  const edit = (v: string) => { setInput(v); saveDraft(inputKey, v); setError(null) }
  const [caret, setCaret] = useState(0)
  const suggest = useComposerSuggest({
    input: box, text: input, caret, cwd: cwd ?? '', agentId,
    onInsert: (start, end, value) => {
      edit(input.slice(0, start) + value + input.slice(end))
      const pos = start + value.length
      setCaret(pos)
      requestAnimationFrame(() => { box.current?.focus(); box.current?.setSelectionRange(pos, pos) })
    },
  })
  const editNotes = (v: string) => { setNotes(v); saveDraft('home:notes', v || null) }
  const effectiveMode = mode ?? agent?.approvalMode ?? null

  const needsProject = !where && (task || repos.length > 1)
  const go = async () => {
    const text = input.trim()
    if (!text || needsProject || !agentId || action) return
    await runAction(actionKey, task ? 'Передаём задачу агенту' : 'Создаём чат', async (id) => {
      setError(null)
      const opts = { agent: agentId || undefined, approvalMode: mode ?? undefined, model: model ?? undefined }
      // Same click retried after a lost response keeps its key. A subsequent intentional send must get a fresh result.
      const key = JSON.stringify([text, notes, opts, targets, workspaceId])
      if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() }
      const r = task && handoffOn
        ? await api<{ session: Session; task: Task | null; jumped?: boolean; trackerError?: string; releaseWarning?: string }>('POST', '/handoff',
          { input: text, requestId: request.current.id, notes: notes.trim() || undefined, ...opts, ...(targets.length ? { targets } : {}), workspaceId }, { jobId: id })
        : { session: await api<Session>('POST', '/sessions', { kind: 'chat', cwd, workspaceId: where?.id, prompt: [text, task && notes.trim()].filter(Boolean).join('\n\n'), ...opts }, { jobId: id }) }
      request.current = null
      if ('trackerError' in r && r.trackerError) toast(`Трекер не ответил (${r.trackerError}), агент запущен по тексту`, 'info')
      if ('jumped' in r && r.jumped) toast('Задача уже в работе: открыл текущую сессию')
      if ('releaseWarning' in r && r.releaseWarning) toast(r.releaseWarning, 'info')
      setTargets([])
      edit('')
      if (task) editNotes('')
      setOptionsOpen(false)
      adoptSession(r.session)
    }, { inline: true, confirmOutcome: true, onError: setError })
  }
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); void go() }
  }
  const setRoot = async (path: string) => {
    setPicking(false)
    try { await api<Settings>('PUT', '/settings', { workspaces: { root: path } }) } catch (e) { toast(`Не удалось сохранить папку: ${errorText(e)}`, 'error') }
  }

  return (
    <div className="handoff">
      <h1>Новый запрос</h1>
      <div className="composer handoff-box" data-busy={!!job || undefined}>
        <div className="composer-field">
          <textarea ref={box} className="composer-input" rows={2} autoFocus value={input} disabled={!!job}
            placeholder={REQUEST_PLACEHOLDER} aria-label="Запрос агенту"
            onChange={e => { edit(e.target.value); setCaret(e.currentTarget.selectionStart) }}
            onSelect={e => setCaret(e.currentTarget.selectionStart)}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (!suggest.onKeyDown(e)) onKey(e)
            }} />
          {suggest.popover}
        </div>
        <div className="composer-bar handoff-bar">
          <button type="button" className="icon-btn" aria-label="Параметры запуска" aria-expanded={optionsOpen} aria-controls="handoff-options"
            data-tip="Параметры запуска" onClick={() => setOptionsOpen(!optionsOpen)}><SlidersHorizontal aria-hidden /></button>
          {agent && agent.approvalModes.length > 0 && <Select compactHints size="sm" label="Режим подтверждений"
            disabled={job} className={FULL_ACCESS.has(effectiveMode ?? '') ? 'mode-select mode-access' : 'mode-select'}
            value={effectiveMode ?? ''} display={modeShort(effectiveMode ?? '')} onChange={setMode}
            options={agent.approvalModes.map(m => approvalOption(m, agent.approvalModeLabels))} />}
          {(root || repos.length > 0) && (
            <Select size="sm" label="Проект" disabled={!!action} placeholder="Выберите проект" value={where?.id ?? ''} onChange={chooseProject}
              options={[...(root ? [{ value: root.id, label: 'Общая папка', hint: root.path }] : []), ...repos.map((w) => ({ value: w.id, label: w.name, hint: w.path }))]} />
          )}
          <span className="grow" />
          {agentId && <ModelPicker agentId={agentId} label="Модель" disabled={job} value={model} onChange={setModel} placement="top-end" />}
          <div className="composer-actions">
            <button type="button" className="composer-send" aria-label="Отправить" data-tip={job ? step ?? 'Запуск' : 'Отправить · Enter'}
              disabled={!input.trim() || !!action || needsProject || !agentId} aria-busy={job || undefined} onClick={() => void go()}>
              {job ? <LoaderCircle className="spinner" aria-hidden /> : <ArrowUp aria-hidden />}
            </button>
          </div>
        </div>
        <div id="handoff-options" hidden={!optionsOpen}>
          <div className="handoff-options">
            {cwd && <span className="set-note">Рабочая папка · {cwd}</span>}
            <div className="handoff-pickers">
              <Select size="sm" label="Сценарий" disabled={job} value={kind} onChange={(v: HomeMode) => { setKind(v); saveDraft('home:mode', v) }}
                options={[{ value: 'auto', label: 'Авто' }, { value: 'chat', label: 'Чат' }, { value: 'task', label: 'Задача' }]} />
              <Select size="sm" label="Агент" disabled={job} value={agentId} onChange={(v) => { setAgentId(v); setModel(null); setMode(null) }}
                options={enabled.map((a) => ({ value: a.id, label: a.label }))} />

              {!!worktrees?.some(w => !w.main && !w.orphan) && <Select size="sm" label="Рабочее дерево" value={worktree} disabled={job} onChange={setWorktree}
                options={[{ value: '', label: 'Основная папка' }, ...worktrees.filter(w => !w.main && !w.orphan).map(w => ({ value: w.path, label: w.meta?.label || w.branch || w.path }))]} />}
            </div>
            {task && <textarea className="textarea" rows={2} value={notes} disabled={!!job} placeholder="Заметка для агента" aria-label="Заметки"
              onChange={(e) => editNotes(e.target.value)} onKeyDown={onKey} />}
            {task && <TargetsLine targets={targets} onChange={setTargets} workspaceId={workspaceId} detectText={`${input} ${notes}`} />}
            {preview && preview !== [input.trim(), notes.trim()].filter(Boolean).join(' ') && (
              <button type="button" className="handoff-preview" aria-expanded={previewOpen} onClick={() => setPreviewOpen(!previewOpen)}>
                <span className="handoff-preview-label">Будет отправлено:</span>
                <span className="mono handoff-preview-text" data-open={previewOpen || undefined}>{preview}</span>
              </button>
            )}
          </div>
        </div>
      </div>
      {!input && !job && <RequestStarters choose={text => {
        edit(text)
        requestAnimationFrame(() => {
          box.current?.focus()
          box.current?.setSelectionRange(text.length, text.length)
        })
      }} />}
      {!agentId && <p className="handoff-note">Выберите доступного агента в настройках.
        <button type="button" className="link-btn" onClick={() => openScreen('settings')}>Настроить агента</button>
      </p>}
      {needsProject && (repos.length ? (
        <p className="handoff-note">Выберите проект или укажите папку, где лежат все проекты: тогда агент выберет его сам.
          <button type="button" className="btn btn-sm" onClick={() => setPicking(true)}><FolderOpen />Общая папка…</button>
        </p>
      ) : (
        <p className="handoff-note handoff-warn">
          Где ваши проекты? Откройте проект, в котором работать, или папку, где лежат все проекты.
          <button type="button" className="btn btn-sm" onClick={() => openDialog({ kind: 'workspace' })}><FolderOpen />Открыть проект…</button>
          <button type="button" className="btn btn-sm" onClick={() => setPicking(true)}>Общая папка…</button>
        </p>
      ))}
      {(error || action?.error) && <p className="handoff-error" role="alert">{action?.error || `Не удалось запустить: ${error}`}</p>}
      {picking && <FolderPicker title="Папка с проектами" onClose={() => setPicking(false)} onPick={(p) => void setRoot(p)} />}
    </div>
  )
}

const WAIT = new Set<VisualState>(['waiting_answer', 'waiting_permission', 'auth', 'interrupted', 'stalled', 'error'])
const RUN = new Set<VisualState>(['running', 'starting'])
const DAY = 24 * 3600 * 1000

/** «Сейчас»: the handed-off work in three calm groups, one line each. */
function Now() {
  const interrupted = useStore(st => st.recovery?.sessions.length ?? 0)
  const sessions = useStore((s) => s.sessions)
  const tasks = useStore((s) => s.tasks)
  const now = useNow()
  const [moreDone, setMoreDone] = useState(false)
  const groups = useMemo(() => {
    const top = sessions.filter((s) => listedChat(s) && !s.parentId).sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    return {
      wait: top.filter((s) => WAIT.has(sessionVisualState(s))),
      run: top.filter((s) => RUN.has(sessionVisualState(s))),
      done: top.filter((s) => !WAIT.has(sessionVisualState(s)) && !RUN.has(sessionVisualState(s)) && (s.finishedAt || s.preview?.trim() || s.status === 'done') && now - s.lastActivityAt < DAY),
    }
  }, [sessions, now])
  const taskOf = (s: Session) => (s.taskId ? tasks.find((t) => t.id === s.taskId) : undefined)
  if (!interrupted && !groups.wait.length && !groups.run.length && !groups.done.length) {
    return null
  }
  const done = moreDone ? groups.done : groups.done.slice(0, 5)
  return (
    <div className="now" data-tip-quiet>
      {(groups.wait.length > 0 || interrupted > 0) && (
        <section className="now-group" data-g="wait" aria-label="Ждут вас">
          <h2>Ждут вас {groups.wait.length > 0 && <span className="num">{groups.wait.length}</span>}
            {interrupted > 0 && <button type="button" className="now-recovery" onClick={() => openDialog({ kind: 'recovery' })}>
              Прерванные чаты <span className="num">{interrupted}</span><ArrowUp aria-hidden />
            </button>}
          </h2>
          <div className="now-scroll">{groups.wait.map((s) => <NowRow key={s.id} s={s} task={taskOf(s)} />)}</div>
        </section>
      )}
      {groups.run.length > 0 && (
        <section className="now-group" aria-label="Работают">
          <h2>Работают <span className="num">{groups.run.length}</span></h2>
          <div className="now-scroll">{groups.run.map((s) => <NowRow key={s.id} s={s} task={taskOf(s)} />)}</div>
        </section>
      )}
      {groups.done.length > 0 && (
        <section className="now-group" aria-label="Ответили за сутки">
          <h2>Ответили за сутки <span className="num">{groups.done.length}</span></h2>
          {done.map((s) => <NowRow key={s.id} s={s} task={taskOf(s)} />)}
          {groups.done.length > 5 && (
            <button type="button" className="link now-more" onClick={() => setMoreDone(!moreDone)}>{moreDone ? 'Свернуть' : `Ещё ${groups.done.length - 5}`}</button>
          )}
        </section>
      )}
    </div>
  )
}

function NowRow({ s, task }: { s: Session; task?: Task }) {
  const v = sessionVisualState(s)
  const tool = useCurrentTool(s)
  const start = useTurnStart(s)
  const now = useNow()
  const reworkOn = useFeature('rework')
  const [reworking, setReworking] = useState(false)
  const reworkRef = useRef<HTMLButtonElement>(null)
  // its worktrees: the task's (a start at the projects folder makes them), else the chat's own when it is one
  const lists = useStore((st) => st.worktrees)
  const own = s.worktreePath ? Object.values(lists).flat().find((w) => normPath(w.path) === normPath(s.worktreePath!)) : undefined
  const trees = task?.worktrees?.length ? task.worktrees : own ? [{ path: own.path, dirty: own.dirty ?? 0 }] : []
  const changes = trees.reduce((n, w) => n + (w.dirty ?? 0), 0)
  const since = s.lastEventAt ?? s.lastActivityAt
  const sec = useElapsed(start || s.lastActivityAt, RUN.has(v)) // the 30 s clock showed a fresh turn as «0 с» for half a minute
  const activity = v === 'running' ? (tool ? `Выполняет: ${tool}` : 'думает') : v === 'starting' ? STATE_LABEL[v]
    : v === 'waiting_permission' || v === 'waiting_answer' || v === 'stalled' ? `${STATE_LABEL[v]} ${dur(now - since)}`
      : WAIT.has(v) ? STATE_LABEL[v]
        : task?.status === 'done' || task?.agentState === 'done' || v === 'done' ? 'задача выполнена' : 'ответил'
  const elapsed = RUN.has(v) ? dur(sec * 1000) : ago(s.lastActivityAt, now)
  const key = task?.externalId ?? task?.id
  return (
    <div className="now-row" data-s={v} role="button" tabIndex={0} onClick={() => openSession(s.id)}
      onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openSession(s.id) } }}>
      <StatusIcon session={s} />
      <span className="now-title">
        {key && <span className="mono now-key">{key}</span>}
        {s.origin === 'cli' && <CliGlyph />}
        <span className="ellipsis">{task?.title ?? s.title}</span>
      </span>
      <span className="now-activity ellipsis">{activity}</span>
      <span className="now-meta num">
        {changes > 0 && <span className="now-changes" aria-label={`незакоммиченных изменений: ${changes}`}>±{changes}</span>}
        <span>{elapsed}</span>
      </span>
      <span className="now-actions" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
        <button type="button" className="icon-btn icon-btn-sm" aria-label="Открыть чат" data-tip="Открыть" onClick={() => openSession(s.id)}><MessageSquare /></button>
        {task && reworkOn && (
          <>
            <button ref={reworkRef} type="button" className="icon-btn icon-btn-sm" aria-label="Доработать" data-tip="Доработать" aria-expanded={reworking} onClick={() => setReworking(true)}><Wrench /></button>
            {reworking && <ReworkPopover task={task} anchor={reworkRef} open onClose={() => setReworking(false)} />}
          </>
        )}
        {trees.length > 0 && (
          <button type="button" className="icon-btn icon-btn-sm" aria-label="Изменения" data-tip="Изменения" onClick={() => { openWorktree(trees[0].path); showPanel('changes') }}><GitCompareArrows /></button>
        )}
      </span>
    </div>
  )
}
