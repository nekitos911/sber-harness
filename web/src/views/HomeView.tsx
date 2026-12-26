import { REQUEST_PLACEHOLDER, useComposerSuggest } from '../components/chat/Suggest'
import { lazy, Suspense, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useTextareaHeight } from '../lib/useTextareaHeight'
import { RequestStarters } from '../components/RequestStarters'
import { ArrowUp, Check, ChevronDown, FolderOpen, GitCompareArrows, LoaderCircle, MessageSquare, Wrench } from 'lucide-react'
import { api, errorText } from '../api'
import { getState, openDialog, openScreen, openSession, openWorktree, setState, showPanel, toast, upsert, useFeature, useStore } from '../store'
import { adoptSession, sessionActionKey } from '../lib/actions'
import { taskProject } from '../lib/taskProjects'
import { runAction, useActionJob } from '../lib/jobs'
import { loadDraft, saveDraft } from '../lib/draft'
import { useComposerFiles, uploadDraftText } from '../components/chat/useComposerFiles'
import { withAttachments } from '../lib/attachments'
import { clearDraftPastes } from '../lib/pastedText'
import { ago, basename, fullTime, normPath } from '../lib/format'
import { dur, sessionVisualState, STATE_LABEL, type VisualState } from '../lib/sessionState'
import { useCurrentTool, useElapsed, useTurnStart } from '../lib/live'
import { approvalOption, questionModes, questionOptions } from '../components/AgentModes'
import { FULL_ACCESS, modeShort, useSettings } from '../lib/agents'
import { useNow } from '../lib/useNow'
import { setProjectName, useHistoryCutoff, useSbPrefs } from '../components/WorkspaceParams'
import { ProjectNameDialog } from '../components/ProjectIdentity'
import { listedChat, questionsForMe } from '../lib/pending'
import { resultLabel } from '../lib/agentsBoard'
import type { Session, Settings, Task, Workspace } from '../types'
import { Loading, StatusIcon } from '../components/bits'
import { CliGlyph } from '../components/Sidebar'
import { ComboList, Popover, Select } from '../components/ui'
import { ModelPicker } from '../components/pickers/ModelPicker'
import { FolderPicker } from '../components/FolderPicker'
import { ReworkPopover } from '../components/board/Rework'

const SetupView = lazy(() => import('./SetupView').then(m => ({ default: m.SetupView })))

export function SetupScreen() {
  return <div className="home-view"><div className="home-col">
    <Suspense fallback={<Loading />}><SetupView /></Suspense>
  </div></div>
}

/** A prepared demo opens Home. A fresh profile gets setup even when GigaCode is already on PATH. */
function useSetupNeeded(): boolean | null {
  const settings = useSettings()
  const demo = useStore(s => s.demo)
  const existing = useStore(s => s.sessions.some(x => !x.system && !x.virtual))
  if (demo || settings?.user?.setupDone) return false
  if (!settings) return null
  return !existing
}

export function HomeView() {
  // a fresh install: the first-run setup stands in for «Главная» until it is done or skipped
  const setup = useSetupNeeded()
  if (setup) return <SetupScreen />
  return (
    <div className="home-view">
      <div className="home-col">
        <Handoff />
        <Now />
      </div>
    </div>
  )
}

function HomeProject({ root, repos, where, disabled, busy, onChange }: {
  root?: Workspace; repos: Workspace[]; where?: Workspace
  disabled: boolean; busy: boolean; onChange: (id: string) => void
}) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const { projectNames } = useSbPrefs()
  const options = (root ? [root, ...repos] : repos).map(w => ({
    value: w.id, label: w === root ? 'Общая папка' : projectNames[w.id] || w.name, original: w.name, hint: w.path,
  }))
  const pick = { value: 'pick-project', label: 'Выбрать проект на диске…', icon: <FolderOpen aria-hidden /> }
  const description = where ? `Рабочая папка · ${where.path}` : undefined
  const display = busy ? 'Открываем…' : undefined
  if (repos.length < 8) return <Select size="sm" className="home-project" label="Проект" description={description}
    disabled={disabled} busy={busy} display={display} placeholder="Выберите проект" value={where?.id ?? ''}
    onChange={onChange} options={[pick, ...options]} />

  const choose = (id: string) => {
    setOpen(false)
    anchor.current?.focus({ preventScroll: true })
    onChange(id)
  }
  const leaveMenu = (e: KeyboardEvent) => {
    if (e.key !== 'Tab') return
    // The popover is rendered at the end of the document. Resume the form's tab order.
    const leaving = e.shiftKey ? e.target instanceof HTMLInputElement : e.target instanceof HTMLButtonElement
    if (leaving) { anchor.current?.focus({ preventScroll: true }); setOpen(false) }
  }
  const selected = options.find(o => o.value === where?.id)
  return <>
    <button ref={anchor} type="button" className="select-trigger select-sm home-project" aria-label="Проект"
      aria-description={description} aria-haspopup="dialog" aria-expanded={open} aria-busy={busy || undefined}
      disabled={disabled || busy} data-tip={open ? undefined : description ?? 'Проект'}
      onClick={() => setOpen(!open)} onKeyDown={e => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setOpen(true) }
      }}>
      <span className="select-value" data-placeholder={!selected || undefined}>{display ?? selected?.label ?? 'Выберите проект'}</span>
      <ChevronDown className="select-chev" aria-hidden />
    </button>
    <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} label="Выбор проекта" className="home-project-menu">
      {open && <div onKeyDown={leaveMenu}><ComboList label="Проект" placeholder="Название или путь" items={options.map(o => ({
        key: o.value, text: [o.label, o.original, o.hint, o.hint.replaceAll('\\', '/')].join('\n'), onSelect: () => choose(o.value),
        node: <><span className="option-main">
          <span className="option-label">{o.label}</span>
          <span className="option-hint">{o.hint}</span>
        </span>{o === selected && <Check className="option-check" aria-label="Выбрано" />}</>,
      }))} footer={<button type="button" className="option" data-value={pick.value} onClick={() => choose(pick.value)}>
        {pick.icon}{pick.label}
      </button>} /></div>}
    </Popover>
  </>
}

function Handoff() {
  const inputKey = 'home:request'
  const [legacyKey] = useState(() => loadDraft('home:kind') === 'chat' && loadDraft('home:chat') ? 'home:chat' : 'home:input')
  const agents = useStore((s) => s.agents)
  const defaultAgent = useStore((s) => s.defaultAgent)
  const workspaces = useStore((s) => s.workspaces)
  const root = workspaces.find((w) => w.kind === 'root')
  // where the agent starts: the projects folder; without one (not everyone keeps all projects in one), a project
  const [projectId, setProjectId] = useState(() => loadDraft<string>(`${inputKey}:project`) ?? loadDraft<string>(`${legacyKey}:project`))
  const repos = workspaces.filter(taskProject)
  const where = projectId ? [root, ...repos].find(w => w?.id === projectId) : root ?? (repos.length === 1 ? repos[0] : undefined)
  const cwd = where?.path
  const workspaceId = where?.kind === 'root' ? undefined : where?.id
  const handoff = useFeature('handoff') && !!where
  const canChooseAutonomy = useFeature('launch-autonomy')
  const [autonomy, setAutonomy] = useState<Session['autonomy']>()
  const defaultAutonomy = useSettings()?.orchestration?.defaultAutonomy
  const questionMode = autonomy ?? defaultAutonomy ?? 'independent'
  const { Icon: QuestionIcon, label: questionLabel, hint: questionHint } = questionModes[questionMode]
  const agent = agents.find(a => a.enabled && a.id === defaultAgent) ?? agents.find(a => a.enabled)
  const agentId = agent?.id ?? ''
  const [model, setModel] = useState<string | null>(null)
  const [mode, setMode] = useState<string | null>(null)
  const [draftText, setInput] = useState(() => loadDraft<string>(inputKey) ?? loadDraft<string>(legacyKey) ?? loadDraft<string>('home:chat') ?? '')
  const [draftId] = useState(() => {
    const id = loadDraft<string>('home:file-draft') || crypto.randomUUID()
    saveDraft('home:file-draft', id)
    return id
  })
  const [savedNote, setSavedNote] = useState(() => {
    const note = loadDraft<string>('home:notes')
    return typeof note === 'string' && note.trim() ? note : ''
  })
  const request = useRef<{ key: string; id: string } | null>(null)
  const actionKey = `handoff:${inputKey}`
  const currentAction = useActionJob(actionKey)
  const scopedAction = useActionJob(handoff ? `home-handoff:${where.id}` : sessionActionKey('chat', { cwd }))
  const action = currentAction ?? scopedAction
  const job = !!action && !action.error
  const step = action?.step
  const [error, setError] = useState<string | null>(null)
  const [picking, setPicking] = useState<'project' | 'root' | null>(null)
  const [newProject, setNewProject] = useState<string | null>(null)
  const [opening, setOpening] = useState(false)
  const [projectError, setProjectError] = useState('')
  const box = useRef<HTMLTextAreaElement>(null)
  const draftRoute = `/home-drafts/${draftId}`
  const files = useComposerFiles({
    ref: box, session: { id: draftId, cwd: cwd ?? '' }, disabled: job, draftText,
    uploadUrl: draftRoute + '/attachments', readText: () => loadDraft<string>(inputKey) ?? draftText,
    writeText: value => { setInput(value); saveDraft(inputKey, value); setError(null) },
  })
  const { text: input, caret, history, uploads, atts, pastes } = files
  const attached = !!(atts.length || pastes.length)
  useTextareaHeight(box, input, 260)
  const chooseProject = (id: string) => {
    setProjectError('')
    if (id === 'pick-project') { setPicking('project'); return }
    setProjectId(id)
    saveDraft(`${inputKey}:project`, id)
  }
  const openProject = async (path: string, alias?: string) => {
    setPicking(null)
    const existing = getState().workspaces.find(w => normPath(w.path) === normPath(path))
    if (!existing && alias === undefined) { setNewProject(path); return }
    setNewProject(null)
    // Return focus as the picker closes. A slow response must not interrupt typing elsewhere.
    requestAnimationFrame(() => {
      if (document.activeElement === document.body || document.activeElement?.matches('.home-project')) {
        box.current?.focus({ preventScroll: true })
      }
    })
    if (existing && existing.kind !== 'folder') { chooseProject(existing.id); return }
    setOpening(true)
    try {
      const ws = await api<Workspace>('POST', '/workspaces', { path })
      setState(s => ({ workspaces: upsert(s.workspaces, ws) }))
      if (alias) setProjectName(ws.id, alias, 'initial')
      chooseProject(ws.id)
    } catch (e) {
      setProjectError(`Не удалось открыть проект. ${errorText(e)}`)
    } finally { setOpening(false) }
  }

  const restoreNote = () => {
    const next = input.trim() ? `${input}\n\n${savedNote}` : savedNote
    history.edit(next)
    if (loadDraft(inputKey) === next) saveDraft('home:notes', null)
    setSavedNote('')
  }
  const suggest = useComposerSuggest({
    input: box, text: input, caret, cwd: cwd ?? '', agentId,
    onInsert: (start, end, value) => history.edit(input.slice(0, start) + value + input.slice(end), start + value.length),
  })
  const effectiveMode = mode ?? agent?.approvalMode ?? null

  const needsProject = !where && (repos.length > 1 || !!projectId)
  const projectPending = !!picking || !!newProject || opening || !!projectError
  const go = async () => {
    const text = draftText.trim()
    if (uploads || (!text && !attached) || needsProject || !agentId || action || projectPending) return
    await runAction(actionKey, handoff ? 'Передаём запрос агенту' : 'Создаём чат', async (id) => {
      setError(null)
      const opts = { agent: agentId || undefined, approvalMode: mode ?? undefined, model: model ?? undefined, manualSend: true,
        ...(canChooseAutonomy && autonomy ? { autonomy } : {}) }
      // Same click retried after a lost response keeps its key. A subsequent intentional send must get a fresh result.
      const key = JSON.stringify([text, opts, where?.id, atts.map(file => file.path), pastes.map(clip => clip.id)])
      if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() }
      if (attached) {
        const requestId = request.current.id
        const prepared = await api<{ session: Session; paths: string[] }>('POST', draftRoute + '/prepare',
          { ...opts, cwd, workspaceId: where?.id, requestId, paths: atts.map(file => file.path) })
        const owner = prepared.session.id
        const wire = await uploadDraftText(owner, text, pastes)
        if (wire == null) throw new Error('Вставленный текст не сохранён. Проверьте вложение.')
        const result = await api<{ sessionId?: string }>('POST', `/sessions/${owner}/messages`,
          { text: withAttachments(wire, prepared.paths), clientMessageId: requestId, manualSend: !handoff }, { jobId: id })
        const target = result.sessionId ?? owner
        const session = getState().sessions.find(s => s.id === target) ?? (target === owner ? prepared.session :
          (await api<{ sessions: Session[] }>('GET', '/state')).sessions.find(s => s.id === target))
        if (!session) throw new Error('Отправка принята. Откройте чат из списка.')
        request.current = null
        clearDraftPastes(draftId)
        saveDraft('home:file-draft', null)
        setAutonomy(undefined)
        history.reset()
        adoptSession(session)
        return
      }
      const r = handoff
        ? await api<{ session: Session & { jumped?: boolean }; task: Task | null; receipt?: { id: string }; trackerError?: string; releaseWarning?: string }>('POST', '/handoff',
          { input: text, requestId: request.current.id, ...opts, workspaceId }, { jobId: id })
        : { session: await api<Session & { jumped?: boolean; receipt?: { id: string } }>('POST', '/sessions', { kind: 'chat', cwd, workspaceId: where?.id, prompt: text, ...opts }, { jobId: id }) }
      request.current = null
      if ('trackerError' in r && r.trackerError) toast(`Трекер не ответил (${r.trackerError}), агент запущен по тексту`, 'info')
      const receipt = ('receipt' in r && r.receipt) || ('receipt' in r.session && r.session.receipt)
      if (r.session.jumped) toast(receipt ? 'Уточнение принято в чате задачи' : 'Открыт чат задачи')
      if ('releaseWarning' in r && r.releaseWarning) toast(r.releaseWarning, 'info')
      setAutonomy(undefined)
      history.reset()
      adoptSession(r.session)
    }, { inline: true, confirmOutcome: true, onError: setError })
  }
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); if (!e.repeat) void go() }
  }
  const setRoot = async (path: string) => {
    setPicking(null)
    try {
      await api<Settings>('PUT', '/settings', { workspaces: { root: path } })
      chooseProject('')
    } catch (e) { toast(`Не удалось сохранить папку: ${errorText(e)}`, 'error') }
  }

  return (
    <div className="handoff" data-suggest={suggest.open || undefined}>
      <h1>Новый запрос</h1>
      <div className="composer handoff-box" data-busy={job || undefined} data-unsent-input={!!(uploads || attached) || undefined} {...files.dragProps}>
        {files.preview}
        <div className="composer-field">
          {files.mirror}
          <textarea ref={box} className="composer-input" rows={2} autoFocus value={input} disabled={!!job}
            placeholder={REQUEST_PLACEHOLDER} aria-label="Запрос агенту"
            onChange={history.onChange}
            {...files.inputProps}
            onKeyDown={e => {
              if (history.onKeyDown(e)) return
              if (!suggest.onKeyDown(e) && !files.handleDelete(e)) onKey(e)
            }} />
          {suggest.popover}
        </div>
        <div className="composer-bar handoff-bar">
          {files.picker}
          {agent && agent.approvalModes.length > 0 && <Select compactHints size="sm" label="Режим подтверждений"
            disabled={job} className={FULL_ACCESS.has(effectiveMode ?? '') ? 'mode-select mode-access' : 'mode-select'}
            value={effectiveMode ?? ''} display={modeShort(effectiveMode ?? '')} onChange={setMode}
            options={agent.approvalModes.map(m => approvalOption(m, agent.approvalModeLabels))} />}
          {agent && canChooseAutonomy && <Select size="sm" label="Самостоятельность" disabled={job}
            className={'composer-mode-icon' + (questionMode === 'no_questions' ? ' mode-access' : '')}
            triggerIcon={<QuestionIcon aria-hidden />} placement="top-start" compactHints
            description={`Новый чат · ${questionLabel}. ${questionHint} В существующем чате режим сохранится.`}
            value={questionMode} options={questionOptions} onChange={setAutonomy} />}
          <HomeProject root={root} repos={repos} where={where} disabled={!!action || !!picking} busy={opening} onChange={chooseProject} />
          <span className="grow" />
          {agentId && <ModelPicker agentId={agentId} label="Модель" disabled={job} value={model} onChange={setModel} placement="top-end" />}
          <div className="composer-actions">
            <button type="button" className="composer-send" aria-label="Отправить" data-tip={job ? step ?? 'Запуск' : 'Отправить · Enter'}
              disabled={!!uploads || (!draftText.trim() && !attached) || !!action || needsProject || !agentId || projectPending} aria-busy={job || undefined} onClick={() => void go()}>
              {job ? <LoaderCircle className="spinner" aria-hidden /> : <ArrowUp aria-hidden />}
            </button>
          </div>
        </div>
      </div>
      {!input && !attached && !job && <RequestStarters choose={text => history.edit(text)} />}
      {savedNote && <div className="handoff-note">
        Сохранённая заметка не войдёт в запрос.
        <button type="button" className="link-btn" disabled={!!action} onClick={restoreNote}>Вернуть в запрос</button>
      </div>}
      {!agentId && <p className="handoff-note">Выберите доступного агента в настройках.
        <button type="button" className="link-btn" onClick={() => openScreen('settings')}>Настроить агента</button>
      </p>}
      {!where && (needsProject ? (
        <p className="handoff-note">Выберите проект или укажите папку, где лежат все проекты: тогда агент выберет его сам.
          <button type="button" className="btn btn-sm" disabled={opening} onClick={() => setPicking('root')}><FolderOpen />Общая папка…</button>
        </p>
      ) : (
        <p className="handoff-note handoff-warn">
          Без проекта агент начнёт работу в отдельной папке чата.
          <button type="button" className="btn btn-sm" onClick={() => openDialog({ kind: 'workspace' })}><FolderOpen />Открыть проект…</button>
          <button type="button" className="btn btn-sm" disabled={opening} onClick={() => setPicking('root')}>Общая папка…</button>
        </p>
      ))}
      {(error || action?.error) && <p className="handoff-error" role="alert">{action?.error || `Не удалось запустить: ${error}`}</p>}
      {projectError && <div className="handoff-error" role="alert">{projectError}{' '}
        <button type="button" className="link-btn" onClick={() => setProjectError('')}>{where ? 'Оставить прежний выбор' : 'Закрыть'}</button>
      </div>}
      {picking && <FolderPicker title={picking === 'project' ? 'Выбрать проект на диске' : 'Папка с проектами'}
        onClose={() => setPicking(null)} onPick={picking === 'project' ? openProject : setRoot} />}
      {newProject && <ProjectNameDialog path={newProject} original={basename(newProject)}
        onSubmit={alias => void openProject(newProject, alias)} onClose={() => setNewProject(null)} />}
    </div>
  )
}

const WAIT = new Set<VisualState>(['waiting_answer', 'waiting_permission', 'auth', 'interrupted', 'stalled', 'error', 'plan_incomplete', 'turn_incomplete'])
const RUN = new Set<VisualState>(['running', 'starting', 'queued'])

// A release clarification can arrive before turn 1, while the chat is still idle.
function homeState(s: Session): VisualState {
  const state = sessionVisualState(s)
  return state === 'idle' && questionsForMe(s) ? 'waiting_answer' : state
}

/** «Сейчас»: the handed-off work in three calm groups, one line each. */
function Now() {
  const interrupted = useStore(st => st.recovery?.sessions.length ?? 0)
  const sessions = useStore((s) => s.sessions)
  const tasks = useStore((s) => s.tasks)
  const cutoff = useHistoryCutoff()
  const [limit, setLimit] = useState(5)
  const groups = useMemo(() => {
    const top = sessions.filter((s) => listedChat(s) && !s.parentId).sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    const wait: Session[] = [], run: Session[] = [], done: Session[] = []
    for (const s of top) {
      const state = homeState(s)
      if (WAIT.has(state)) wait.push(s)
      else if (RUN.has(state)) run.push(s)
      else if ((s.finishedAt || s.preview?.trim() || s.status === 'done') && s.lastActivityAt >= cutoff) done.push(s)
    }
    return { wait, run, done }
  }, [sessions, cutoff])
  const byId = useMemo(() => new Map(tasks.map(t => [t.id, t])), [tasks])
  const taskOf = (s: Session) => (s.taskId ? byId.get(s.taskId) : undefined)
  if (!interrupted && !groups.wait.length && !groups.run.length && !groups.done.length) {
    return null
  }
  const done = groups.done.slice(0, limit)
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
        <section className="now-group" aria-label="Недавние ответы">
          <h2>Недавние ответы <span className="num">{groups.done.length}</span></h2>
          {done.map((s) => <NowRow key={s.id} s={s} task={taskOf(s)} />)}
          {groups.done.length > limit && <button type="button" className="link now-more" onClick={() => setLimit(n => n + 20)}>
            Ещё {Math.min(20, groups.done.length - limit)}</button>}
          {limit > 5 && <button type="button" className="link now-more" onClick={() => setLimit(5)}>Свернуть</button>}
        </section>
      )}
    </div>
  )
}

function NowRow({ s, task }: { s: Session; task?: Task }) {
  const v = homeState(s)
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
  const waiting = v === 'waiting_permission' || v === 'waiting_answer' || v === 'stalled'
  const activity = v === 'running' ? (tool ? `Выполняет: ${tool}` : 'думает')
    : WAIT.has(v) || v === 'queued' || v === 'starting' ? STATE_LABEL[v] : resultLabel(task, v)
  const elapsed = waiting ? dur(now - since) : RUN.has(v) ? dur(sec * 1000) : ago(s.lastActivityAt, now)
  const key = task?.externalId ?? task?.id
  return (
    <div className="now-row" data-s={v} role="button" tabIndex={0} onClick={() => openSession(s.id)}
      onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openSession(s.id) } }}>
      <StatusIcon session={s} />
      <span className="now-title">
        {key && key !== task?.title && <span className="mono now-key">{key}</span>}
        {s.origin === 'cli' && <CliGlyph />}
        <span className="ellipsis" data-tip={task?.title ?? s.title} data-tip-trunc>{task?.title ?? s.title}</span>
      </span>
      <span className="now-activity ellipsis" data-tip={activity} data-tip-trunc>{activity}</span>
      <span className="now-meta num">
        {changes > 0 && <span className="now-changes" aria-label={`незакоммиченных изменений: ${changes}`}>±{changes}</span>}
        <span data-tip={fullTime(waiting ? since : s.lastActivityAt)}>{elapsed}</span>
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
