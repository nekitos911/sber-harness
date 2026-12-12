import { REQUEST_PLACEHOLDER, useComposerSuggest } from '../components/chat/Suggest'
import { useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useTextareaHeight } from '../lib/useTextareaHeight'
import { RequestStarters } from '../components/RequestStarters'
import { ArrowUp, FolderOpen, GitCompareArrows, LoaderCircle, MessageSquare, Wrench } from 'lucide-react'
import { api, errorText } from '../api'
import { openDialog, openScreen, openSession, openWorktree, showPanel, toast, useFeature, useStore } from '../store'
import { adoptSession, sessionActionKey } from '../lib/actions'
import { runAction, useActionJob } from '../lib/jobs'
import { loadDraft, saveDraft } from '../lib/draft'
import { ago, normPath } from '../lib/format'
import { dur, sessionVisualState, STATE_LABEL, type VisualState } from '../lib/sessionState'
import { useCurrentTool, useElapsed, useTurnStart } from '../lib/live'
import { approvalOption, questionModes, questionOptions } from '../components/AgentModes'
import { FULL_ACCESS, modeShort, useSettings } from '../lib/agents'
import { useNow } from '../lib/useNow'
import { useHistoryCutoff } from '../components/WorkspaceParams'
import { listedChat, questionsForMe } from '../lib/pending'
import { resultLabel } from '../lib/agentsBoard'
import type { Session, Settings, Task } from '../types'
import { StatusIcon } from '../components/bits'
import { CliGlyph } from '../components/Sidebar'
import { Select } from '../components/ui'
import { ModelPicker } from '../components/pickers/ModelPicker'
import { FolderPicker } from '../components/FolderPicker'
import { ReworkPopover } from '../components/board/Rework'
import { SetupView, useSetupNeeded } from './SetupView'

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

function Handoff() {
  const inputKey = 'home:request'
  const [legacyKey] = useState(() => loadDraft('home:kind') === 'chat' && loadDraft('home:chat') ? 'home:chat' : 'home:input')
  const agents = useStore((s) => s.agents)
  const defaultAgent = useStore((s) => s.defaultAgent)
  const workspaces = useStore((s) => s.workspaces)
  const root = workspaces.find((w) => w.kind === 'root')
  const repos = workspaces.filter((w) => !w.kind)
  // where the agent starts: the projects folder; without one (not everyone keeps all projects in one), a project
  const [projectId, setProjectId] = useState(() => loadDraft<string>(`${inputKey}:project`) ?? loadDraft<string>(`${legacyKey}:project`))
  const where = repos.find(w => w.id === projectId) ?? root ?? (repos.length === 1 ? repos[0] : undefined)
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
  const [input, setInput] = useState(() => loadDraft<string>(inputKey) ?? loadDraft<string>(legacyKey) ?? loadDraft<string>('home:chat') ?? '')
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
  const [picking, setPicking] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  useTextareaHeight(box, input, 260)
  const chooseProject = (id: string) => {
    setProjectId(id)
    saveDraft(`${inputKey}:project`, id)
  }

  // Keep an explicit empty draft so a previously sent legacy input cannot reappear.
  const edit = (v: string) => { setInput(v); saveDraft(inputKey, v); setError(null) }
  const [caret, setCaret] = useState(0)
  const restoreNote = () => {
    const next = input.trim() ? `${input}\n\n${savedNote}` : savedNote
    edit(next)
    if (loadDraft(inputKey) === next) saveDraft('home:notes', null)
    setSavedNote('')
    setCaret(next.length)
    requestAnimationFrame(() => { box.current?.focus(); box.current?.setSelectionRange(next.length, next.length) })
  }
  const suggest = useComposerSuggest({
    input: box, text: input, caret, cwd: cwd ?? '', agentId,
    onInsert: (start, end, value) => {
      edit(input.slice(0, start) + value + input.slice(end))
      const pos = start + value.length
      setCaret(pos)
      requestAnimationFrame(() => { box.current?.focus(); box.current?.setSelectionRange(pos, pos) })
    },
  })
  const effectiveMode = mode ?? agent?.approvalMode ?? null

  const needsProject = !where && repos.length > 1
  const go = async () => {
    const text = input.trim()
    if (!text || needsProject || !agentId || action) return
    await runAction(actionKey, handoff ? 'Передаём запрос агенту' : 'Создаём чат', async (id) => {
      setError(null)
      const opts = { agent: agentId || undefined, approvalMode: mode ?? undefined, model: model ?? undefined,
        ...(canChooseAutonomy && autonomy ? { autonomy } : {}) }
      // Same click retried after a lost response keeps its key. A subsequent intentional send must get a fresh result.
      const key = JSON.stringify([text, opts, where?.id])
      if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() }
      const r = handoff
        ? await api<{ session: Session; task: Task | null; jumped?: boolean; trackerError?: string; releaseWarning?: string }>('POST', '/handoff',
          { input: text, requestId: request.current.id, ...opts, workspaceId }, { jobId: id })
        : { session: await api<Session>('POST', '/sessions', { kind: 'chat', cwd, workspaceId: where?.id, prompt: text, ...opts }, { jobId: id }) }
      request.current = null
      if ('trackerError' in r && r.trackerError) toast(`Трекер не ответил (${r.trackerError}), агент запущен по тексту`, 'info')
      if ('jumped' in r && r.jumped) toast('Задача уже в работе: открыл текущую сессию')
      if ('releaseWarning' in r && r.releaseWarning) toast(r.releaseWarning, 'info')
      setAutonomy(undefined)
      edit('')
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
          {agent && agent.approvalModes.length > 0 && <Select compactHints size="sm" label="Режим подтверждений"
            disabled={job} className={FULL_ACCESS.has(effectiveMode ?? '') ? 'mode-select mode-access' : 'mode-select'}
            value={effectiveMode ?? ''} display={modeShort(effectiveMode ?? '')} onChange={setMode}
            options={agent.approvalModes.map(m => approvalOption(m, agent.approvalModeLabels))} />}
          {agent && canChooseAutonomy && <Select size="sm" label="Самостоятельность" disabled={job}
            className={'composer-mode-icon' + (questionMode === 'no_questions' ? ' mode-access' : '')}
            triggerIcon={<QuestionIcon aria-hidden />} placement="top-start" compactHints
            description={`Новый чат · ${questionLabel}. ${questionHint} В существующем чате режим сохранится.`}
            value={questionMode} options={questionOptions} onChange={setAutonomy} />}
          {(root || repos.length > 0) && (
            <Select size="sm" label="Проект" description={cwd ? `Рабочая папка · ${cwd}` : undefined} disabled={!!action} placeholder="Выберите проект" value={where?.id ?? ''} onChange={chooseProject}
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
      </div>
      {!input && !job && <RequestStarters choose={text => {
        edit(text)
        requestAnimationFrame(() => {
          box.current?.focus()
          box.current?.setSelectionRange(text.length, text.length)
        })
      }} />}
      {savedNote && <div className="handoff-note">
        Сохранённая заметка не войдёт в запрос.
        <button type="button" className="link-btn" disabled={!!action} onClick={restoreNote}>Вернуть в запрос</button>
      </div>}
      {!agentId && <p className="handoff-note">Выберите доступного агента в настройках.
        <button type="button" className="link-btn" onClick={() => openScreen('settings')}>Настроить агента</button>
      </p>}
      {!where && (needsProject ? (
        <p className="handoff-note">Выберите проект или укажите папку, где лежат все проекты: тогда агент выберет его сам.
          <button type="button" className="btn btn-sm" onClick={() => setPicking(true)}><FolderOpen />Общая папка…</button>
        </p>
      ) : (
        <p className="handoff-note handoff-warn">
          Без проекта агент начнёт работу в отдельной папке чата.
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
  const activity = v === 'running' ? (tool ? `Выполняет: ${tool}` : 'думает') : v === 'starting' ? STATE_LABEL[v]
    : v === 'waiting_permission' || v === 'waiting_answer' || v === 'stalled' ? `${STATE_LABEL[v]} ${dur(now - since)}`
      : WAIT.has(v) || v === 'queued' ? STATE_LABEL[v] : resultLabel(task, v)
  const elapsed = RUN.has(v) ? dur(sec * 1000) : ago(s.lastActivityAt, now)
  const key = task?.externalId ?? task?.id
  return (
    <div className="now-row" data-s={v} role="button" tabIndex={0} onClick={() => openSession(s.id)}
      onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openSession(s.id) } }}>
      <StatusIcon session={s} />
      <span className="now-title">
        {key && key !== task?.title && <span className="mono now-key">{key}</span>}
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
