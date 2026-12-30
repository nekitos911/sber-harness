import { StopCommand, StopWorker } from './StopActivity'
import { BackgroundOutput } from './BackgroundOutput'
import { commandOutput } from '../../lib/backgroundProgress'
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { ArrowLeft, ChevronUp, Clipboard, Clock, Folder, MessageCircle, MessageSquare, FolderGit2, SquareTerminal, TriangleAlert, Users, X } from 'lucide-react'
import { openSession, openWorktree, showPanel, useStore } from '../../store'
import { PlanProgress } from '../PlanProgress'
import { builtInLabel, workerName, workerPlan } from '../../lib/workerName'
import { duplicateChatLabels } from '../../lib/workContext'
import { ensureMessages } from '../../ws'
import { basename, fullTime, ROLE } from '../../lib/format'
import { useCurrentTool, useElapsed } from '../../lib/live'
import { activeWorkerIssue, answerWaitLabel, changeReviewLabel, sessionVisualState, STATE_LABEL } from '../../lib/sessionState'
import { BACKGROUND_CONFIRM_MS, backgroundActivity, backgroundActivityRunning, clock, dockRows, gotoMessage, shellActivityDetail, workerActivityState, type BackgroundActivity } from '../../lib/overview'
import { harnessActionLabel, harnessMethod, mcpParts, safeToolText, toolKind } from '../../lib/toolRun'
import { sidebarModel, standaloneRegistryAgents } from '../../lib/sidebarAgents'
import type { Session, SubAgent } from '../../types'
import { copy } from '../WorktreeMenu'
import { StatusIcon, SubStateIcon, subStateLabel } from '../bits'
import { Button, IconButton, Popover } from '../ui'

const CURRENT_SUBAGENT = new Set(['queued', 'working', 'restarting', 'compacting', 'waiting', 'blocked', 'unverifiable'])
const EMPTY_ITEMS: SubAgent[] = []

interface Owner extends BackgroundActivity {
  owner: string
}

type Panel = 'workers' | 'commands'
type Team = { workers: { id: string; indent: number; state: ReturnType<typeof workerActivityState>; starting: boolean; queued: boolean }[]; family: Pick<Session, 'id' | 'externalSessionId'>[]; sources: string[]; failures: Session[] }

const hasCurrentTurn = (s: Session) => s.status === 'running' && !s.turnClosing

/** The right inspector keeps the history. These controls show current activity even when it is open. */
export const WorkersPanel = memo(function WorkersPanel({ sessionId, chatRoot }: { sessionId: string; chatRoot: RefObject<HTMLDivElement | null> }) {
  const sessions = useStore(s => s.sessions)
  const { workers, family, sources, failures } = useMemo<Team>(() => {
    const { live, done } = dockRows(sessions, sessionId)
    const own = sessions.find((s) => s.id === sessionId)
    const workers = [...live, ...done.filter((s) => s.executionQueued || s.startWait || workerActivityState(s) === 'lost').map((s) => ({ s, indent: 0 }))]
      .filter(({ s }) => !s.archived)
      .map(({ s, indent }) => ({ id: s.id, indent, state: workerActivityState(s), starting: s.phase === 'starting', queued: !!(s.executionQueued || s.startWait) }))
      .filter(({ state, queued }) => queued || state !== 'inactive')
    const family = [...live.map(({ s }) => s), ...done].filter((s) => !s.archived)
    const sources = [...(own && !own.archived ? [own] : []), ...family]
      .filter((s) => hasCurrentTurn(s) || s.bgShells?.length)
      .map((s) => s.id)
    const failures = done.filter(s => !s.archived && !s.executionQueued && !s.startWait &&
      s.workerLiveness?.state !== 'lost' && activeWorkerIssue(s, own?.orchestrationPlan))
    return { workers, family: family.map(({ id, externalSessionId }) => ({ id, externalSessionId })), sources, failures }
  }, [sessions, sessionId])
  const connected = useStore((s) => s.conn === 'open')
  const owner = useStore(s => s.sessions.find(session => session.id === sessionId))
  const plan = owner?.orchestrationPlan
  const sub = useStore((s) => s.subagents[sessionId]?.items ?? EMPTY_ITEMS)
  const internal = useMemo(() => standaloneRegistryAgents(sub, family).filter((a) => CURRENT_SUBAGENT.has(a.state)), [sub, family])
  const commandKey = useStore((s) => {
    if (!sources.length) return '[]'
    const byId = new Map(s.sessions.map((session) => [session.id, session]))
    return JSON.stringify(sources.flatMap((id) => {
      const owner = byId.get(id)
      if (!owner || owner.archived) return []
      return backgroundActivity(s.messages[id] ?? [], s.transcripts[id]?.refs ?? [], owner.bgShells ?? [], hasCurrentTurn(owner))
        .map((command) => ({ ...command, owner: id }))
    }))
  })
  const commands = useMemo(() => JSON.parse(commandKey) as Owner[], [commandKey])
  const activityNow = useCommandClock(commands)
  const sourceKey = JSON.stringify(sources)
  useEffect(() => { for (const id of JSON.parse(sourceKey) as string[]) ensureMessages(id) }, [sourceKey])

  const baseId = useId()
  const workersButton = useRef<HTMLButtonElement>(null)
  const workersList = useRef<HTMLUListElement>(null)
  const focusedWorker = useRef<{ target: HTMLElement; index: number } | null>(null)
  const commandsButton = useRef<HTMLButtonElement>(null)
  const backButton = useRef<HTMLButtonElement>(null)
  const returnTo = useRef<string | null>(null)
  const [panel, setPanel] = useState<Panel | null>(null)
  const [selected, setSelected] = useState<Owner | null>(null)
  const close = () => { setPanel(null); setSelected(null) }
  const toggle = (next: Panel) => { setPanel(panel === next ? null : next); setSelected(null); returnTo.current = null }
  const workerCount = workers.length + internal.length
  const commandCount = commands.length
  const singleCommand = commandCount === 1 ? commands[0] : undefined
  const currentShell = useStore(st => singleCommand
    ? (st.messages[singleCommand.owner]?.find(m => m.id === singleCommand.id) ??
        st.transcripts[singleCommand.owner]?.refs.find(m => m.id === singleCommand.id))?.tool?.bgShell
    : undefined)
  const runningWorkers = connected ? workers.filter((w) => w.state === 'active').length + internal.filter(a => a.state === 'working').length : 0
  const waitingWorkers = workers.filter((w) => w.state === 'waiting').length + internal.filter((a) => ['waiting', 'blocked'].includes(a.state)).length
  const lostWorkers = workers.filter((w) => w.state === 'lost').length
  const startingWorkers = workers.filter((w) => w.starting && !w.queued && w.state === 'unknown').length
  const queuedWorkers = workers.filter((w) => w.queued && (w.state === 'unknown' || w.state === 'inactive')).length
  const unknownWorkers = workerCount - runningWorkers - waitingWorkers - lostWorkers - startingWorkers - queuedWorkers
  const runningCommands = connected ? commands.filter((c) => backgroundActivityRunning(c, activityNow)).length : 0
  const unknownCommands = commands.length - runningCommands
  const workerLabel = runningWorkers ? `Работают · ${runningWorkers}` : `Исполнители · ${workerCount}`
  const commandLabel = runningCommands
    ? `Фоновые процессы · ${runningCommands} ${runningCommands === 1 ? 'выполняется' : 'выполняются'}`
    : `Фоновые процессы · ${commandCount}`
  const workerNotes = [waitingWorkers && `Ждут · ${waitingWorkers}`, startingWorkers && `Запуск · ${startingWorkers}`, queuedWorkers && `В очереди · ${queuedWorkers}`, unknownWorkers && `Не подтверждены · ${unknownWorkers}`, lostWorkers && `Прерваны · ${lostWorkers}`].filter(Boolean).join(' · ')
  const commandNotes = unknownCommands ? `Не подтверждены · ${unknownCommands}` : ''
  const backgroundLabel = !runningCommands ? 'Фон · нет данных'
    : unknownCommands ? `В фоне ${runningCommands} из ${commandCount}` : `В фоне ${commandCount}`
  const rowId = (row: Owner) => `${baseId}-${row.owner}-${row.id}`

  useLayoutEffect(() => {
    const saved = focusedWorker.current
    if (!saved || saved.target.isConnected) return
    focusedWorker.current = null
    if (panel !== 'workers' || document.activeElement !== document.body) return
    const entries = workersList.current?.querySelectorAll<HTMLButtonElement>('button.chat-activity-entry')
    const next = entries?.[Math.min(saved.index, entries.length - 1)] ?? workersList.current
      ?? chatRoot.current?.querySelector<HTMLTextAreaElement>('.composer-input')
    next?.focus()
  }, [workers, internal, panel, chatRoot])

  useEffect(() => {
    if ((panel === 'workers' && !workerCount) || (panel === 'commands' && !commandCount)) setPanel(null)
    if (selected && !commands.some(c => c.owner === selected.owner && c.id === selected.id)) setSelected(null)
  }, [panel, workerCount, commandCount, commands, selected])

  useLayoutEffect(() => {
    if (selected) {
      backButton.current?.focus({ preventScroll: true })
    } else if (returnTo.current) {
      const previous = document.getElementById(returnTo.current)
      returnTo.current = null
      if (previous) previous.focus({ preventScroll: true })
      else commandsButton.current?.focus({ preventScroll: true })
    }
  }, [selected])

  const hasPlan = !!(plan?.nodes.length || owner?.planOpen?.some(step => step.trim()))
  const workerStatus = [workerLabel, workerNotes].filter(Boolean).join(' · ')
  const commandStatus = [commandLabel, commandNotes].filter(Boolean).join(' · ')
  const buildCount = runningCommands && currentShell?.buildProgress ? commandOutput(currentShell, connected, activityNow).count : ''
  const workerAlert = lostWorkers ? 'error' : waitingWorkers ? 'ask' : unknownWorkers ? 'unknown' : undefined
  const WorkerIcon = lostWorkers ? TriangleAlert : waitingWorkers ? MessageCircle : unknownWorkers ? Clock : Users
  const review = owner && !hasPlan && owner.changeReview?.state !== 'reported' ? changeReviewLabel(owner) : null
  const reviewer = review && family.find(m => m.id === owner?.changeReview?.reviewerId)
  const showReview = review && (!reviewer || !workers.some(w => w.id === reviewer.id))
  if (!hasPlan && !commandCount && !workerCount && !showReview && !failures.length) return null
  return (
    <div className="chat-activity" role="group" aria-label="Активность чата" data-plan={hasPlan || undefined}>
      {hasPlan && <PlanProgress key={`${sessionId}:${plan?.id ?? ''}`} plan={plan} owner={owner} live />}
      {showReview && (reviewer
        ? <Button size="sm" variant="ghost" className="chat-activity-toggle" icon={<Clipboard aria-hidden />}
            onClick={() => openSession(reviewer.id)} tip="Открыть последнее ревью этой рабочей копии">{review}</Button>
        : <span className="muted">{review}</span>)}
      {failures.length > 0 && (
        <Button size="sm" variant="ghost" className="chat-activity-toggle" data-alert="error" icon={<TriangleAlert aria-hidden />}
          tip={failures.length === 1 ? `Открыть чат «${failures[0].title}»` : 'Открыть обзор команды'}
          onClick={() => failures.length === 1 ? openSession(failures[0].id) : showPanel('overview')}>
          {failures.length === 1 ? 'Сбой исполнителя' : `Сбои исполнителей · ${failures.length}`}
        </Button>
      )}
      {workerCount > 0 && (
        <Button ref={workersButton} size="sm" variant="ghost" className="chat-activity-toggle"
          icon={<WorkerIcon aria-hidden />} data-alert={workerAlert} aria-description={workerStatus}
          aria-haspopup="dialog" aria-expanded={panel === 'workers'}
          aria-controls={panel === 'workers' ? `${baseId}-workers` : undefined} tip={workerStatus} onClick={() => toggle('workers')}>
          {!hasPlan && !workerAlert && runningWorkers > 0 && <span className="chat-activity-live" aria-hidden />}
          <span>Агенты {workerCount}</span>
          <ChevronUp aria-hidden className="chat-activity-chevron" />
        </Button>
      )}
      {commandCount > 0 && (
        <Button ref={commandsButton} size="sm" variant="ghost" className="chat-activity-toggle"
          icon={unknownCommands ? <Clock aria-hidden /> : <SquareTerminal aria-hidden />}
          data-alert={unknownCommands ? 'unknown' : undefined} aria-description={hasPlan ? commandStatus : undefined}
          aria-haspopup="dialog" aria-expanded={panel === 'commands'}
          aria-controls={panel === 'commands' ? `${baseId}-commands` : undefined} tip={hasPlan ? commandStatus : undefined} onClick={() => toggle('commands')}>
          {!hasPlan && runningCommands > 0 && <span className="chat-activity-live" aria-hidden />}
          {buildCount ? <span className="ellipsis" data-tip={commandStatus}>Maven · {buildCount}</span>
            : hasPlan ? <span>{backgroundLabel}</span> : <><span>{commandLabel}</span>{commandNotes && <span className="chat-activity-counts">{commandNotes}</span>}</>}
          <ChevronUp aria-hidden className="chat-activity-chevron" />
        </Button>
      )}
      {singleCommand?.owner === sessionId && currentShell?.canStop && runningCommands === 1 && panel !== 'commands' &&
        <StopCommand owner={sessionId} id={singleCommand.id} compact />}
      <Popover anchor={workersButton} open={panel === 'workers' && workerCount > 0} onClose={close}
        placement="top-center" preferAbove label="Исполнители" className="chat-activity-pop" initialFocus={workers.length ? undefined : workersList}>
        <p className="activity-summary">{workerStatus}</p>
        <ul className="chat-activity-list" ref={workersList} tabIndex={-1} id={`${baseId}-workers`}
          onFocusCapture={e => {
            const row = e.target.closest('li')
            if (row) focusedWorker.current = { target: e.target, index: Array.from(e.currentTarget.children).indexOf(row) }
          }}
          onBlurCapture={e => { if (e.relatedTarget) focusedWorker.current = null }}>
          {workers.map(({ id, indent }) => <AgentRow key={id} id={id} indent={indent} connected={connected} />)}
          {internal.map((agent) => <InternalRow key={agent.id} agent={agent} />)}
        </ul>
      </Popover>
      <Popover anchor={commandsButton} open={panel === 'commands' && commandCount > 0} onClose={close}
        placement="top-center" preferAbove label={selected ? 'Команда' : 'Фоновые команды'} className="chat-activity-pop">
        <div id={`${baseId}-commands`}>
          {hasPlan && !selected && <p className="activity-summary">{commandStatus}</p>}
          {selected ? <CommandView command={selected} backButton={backButton}
            running={connected && commands.some((c) => rowId(c) === rowId(selected) && backgroundActivityRunning(c, activityNow))}
            back={() => { returnTo.current = rowId(selected); setSelected(null) }}
            close={() => { close(); commandsButton.current?.focus({ preventScroll: true }) }} />
            : <ul className="chat-activity-list">
              {commands.map((command) => <CommandRow key={rowId(command)} id={rowId(command)} command={command} running={connected && backgroundActivityRunning(command, activityNow)} select={() => setSelected(command)} />)}
            </ul>}
        </div>
      </Popover>
    </div>
  )
})

function useCommandClock(commands: Owner[]) {
  const [, wake] = useState(0)
  const now = Date.now()
  const next = Math.min(...commands.filter((c) => backgroundActivityRunning(c, now)).map((c) => c.verifiedAt! + BACKGROUND_CONFIRM_MS))
  useEffect(() => {
    if (!Number.isFinite(next)) return
    const timer = window.setTimeout(() => wake((tick) => tick + 1), Math.max(0, next - Date.now()) + 4)
    return () => window.clearTimeout(timer)
  }, [next])
  return now
}

function toolLabel(name: string) {
  if (toolKind(name) !== 'mcp') return name
  const method = harnessMethod({ name })
  return method ? harnessActionLabel(method) : mcpParts(name).filter(Boolean).join(' / ')
}

function workerState(s: Session, tool: string, connected: boolean): string {
  const state = sessionVisualState(s)
  if (state === 'queued' || state === 'starting') return state === 'queued' && s.startWait ? `В очереди на запуск: ${s.startWait}` : STATE_LABEL[state]
  const live = s.workerLiveness?.state
  if (live === 'lost') return 'Попытка прервана'
  if (s.waitingFor === 'answer') return answerWaitLabel(s)
  if (live === 'unverifiable') return 'Процесс не подтверждён'
  if (live === 'settled') return 'Попытка завершена'
  if (s.delegatedPermissionId) return 'Ждёт решения команды'
  if (state === 'running') return tool ? `Последнее действие: ${toolLabel(tool)}`
    : connected && workerActivityState(s) === 'active' ? STATE_LABEL[state] : 'Процесс не подтверждён'
  return STATE_LABEL[state]
}

const AgentRow = memo(function AgentRow({ id, indent, connected }: { id: string; indent: number; connected: boolean }) {
  const session = useStore((s) => s.sessions.find((x) => x.id === id))
  return session ? <AgentRowView session={session} indent={indent} connected={connected} /> : null
})

function AgentRowView({ session: s, indent, connected }: { session: Session; indent: number; connected: boolean }) {
  const tool = useCurrentTool(s)
  const plan = useStore(st => workerPlan(s, st.sessions))
  const name = workerName(s, plan)
  const duplicate = useStore(st => duplicateChatLabels(st.sessions).get(s.id))
  const title = duplicate || name.primary || s.id
  const role = s.virtual ? builtInLabel(s) + ' · только чтение' : name.teamRole
  const tree = s.worktreePath
  const status = workerState(s, tool, connected)
  const model = sidebarModel(s)
  const activity = workerActivityState(s)
  const starting = s.phase === 'starting' || !!(s.executionQueued || s.startWait)
  const uncertain = !starting && (activity === 'unknown' || (!connected && activity === 'active'))
  const icon = s.workerLiveness?.state === 'lost' ? <SubStateIcon state="interrupted" />
    : s.workerLiveness?.state === 'settled' ? <SubStateIcon state="done" />
      : uncertain ? <SubStateIcon state="unverifiable" /> : <StatusIcon session={s} />
  const modelName = model.id ? `${model.source}: ${model.id}` : model.source
  return (
    <li className={`chat-activity-row chat-activity-depth-${Math.min(indent, 3)}`}>
      <button type="button" className="chat-activity-entry" aria-label={`Открыть чат «${title}»`}
        aria-description={[role || ROLE[s.role], modelName, status].filter(Boolean).join('. ')} onClick={() => openSession(s.id)}>
        {icon}
        <span className="chat-activity-text">
          <strong className="ellipsis" data-tip={title} data-tip-trunc>{title}</strong>
          <span className="chat-activity-meta worker-meta">
            <span className="ellipsis" data-tip={status} data-tip-trunc>{status}</span>
            {role && <span className="ellipsis" data-tip={role}>{role}</span>}
            <span className="ellipsis" data-tip={modelName}>{model.id || model.source}</span>
            {tree && <span className="ellipsis" data-tip={tree}>{basename(tree)}</span>}
          </span>
        </span>
      </button>
      <StopWorker session={s} />
      {tree && <IconButton size="sm" label={`Открыть рабочее дерево «${title}»`} data-tip={tree} icon={<FolderGit2 />} onClick={() => openWorktree(tree)} />}
    </li>
  )
}

function InternalRow({ agent }: { agent: SubAgent }) {
  const waiting = agent.state === 'waiting' || agent.state === 'blocked'
  const value = agent.activity?.tool ? `Последнее действие: ${toolLabel(agent.activity.tool)}` : waiting ? subStateLabel(agent.state) : 'Процесс не подтверждён'
  return (
    <li className="chat-activity-row">
      <span className="chat-activity-entry">
        <SubStateIcon state={waiting ? agent.state : 'unverifiable'} />
        <span className="chat-activity-text">
          <strong className="ellipsis" data-tip={agent.name} data-tip-trunc>{agent.name}</strong>
          <span className="chat-activity-meta">
            <span className="ellipsis" data-tip={agent.model ?? 'Модель неизвестна'}>{agent.model || 'Модель неизвестна'}</span>
            <span className="ellipsis" data-tip={value} data-tip-trunc>{value}</span>
          </span>
        </span>
      </span>
    </li>
  )
}

function sourceName(session: Session | undefined, id: string) {
  return session?.title || id
}

function CommandRow({ id, command, running, select }: { id: string; command: Owner; running: boolean; select: () => void }) {
  const owner = useStore((s) => s.sessions.find((x) => x.id === command.owner))
  const shell = useStore((s) => (s.messages[command.owner]?.find((m) => m.id === command.id)
    ?? s.transcripts[command.owner]?.refs.find((m) => m.id === command.id))?.tool?.bgShell)
  const started = shell?.startedAt
  const elapsed = useElapsed(started ?? 0, running && !!started)
  const connected = useStore(st => st.conn === 'open')
  const output = shell ? commandOutput(shell, connected, Date.now()) : null
  const lastLine = output?.lines.split('\n').filter(line => line.trim()).at(-1)
  const status = running ? `Выполняется${started ? ` · ${clock(elapsed * 1000)}` : ''}` : 'Состояние не подтверждено'
  const source = sourceName(owner, command.owner)
  return (
    <li className="chat-activity-row">
      <button type="button" id={id} className="chat-activity-entry" aria-label={`Посмотреть команду: ${safeToolText(command.label)}`}
        aria-description={[source, status, !shell?.canStop && shell?.stopReason].filter(Boolean).join('. ')} onClick={select}>
        <SquareTerminal aria-hidden />
        <span className="chat-activity-text">
          <span className="mono ellipsis" data-tip={safeToolText(command.label)} data-tip-trunc>{safeToolText(command.label)}</span>
          <span className="chat-activity-meta"><span className="ellipsis" data-tip={source} data-tip-trunc>{source}</span><span>{status}</span></span>
          {lastLine && <span className="mono ellipsis command-last-line">{safeToolText(lastLine)}</span>}
          {output && <span className="chat-activity-meta">{[output.count, output.note].filter(Boolean).join(' · ')}</span>}
        </span>
      </button>
      <StopCommand owner={command.owner} id={command.id} compact />
    </li>
  )
}

function CommandView({ command, backButton, running, back, close }: {
  command: Owner; backButton: RefObject<HTMLButtonElement | null>; running: boolean; back: () => void; close: () => void
}) {
  const owner = useStore((s) => s.sessions.find((x) => x.id === command.owner))
  const message = useStore((s) => s.messages[command.owner]?.find((m) => m.id === command.id)
    ?? s.transcripts[command.owner]?.refs.find((m) => m.id === command.id))
  const last = useRef(message)
  if (message) last.current = message
  const details = shellActivityDetail(last.current)
  const started = details?.startedAt
  const ended = details?.endedAt
  const exitCode = details?.exitCode
  const status = details?.state
  const source = sourceName(owner, command.owner)
  return (
    <section className="chat-command">
      <header className="chat-command-head">
        <button type="button" ref={backButton} className="icon-btn icon-btn-sm" aria-label="К списку команд" data-tip="К списку команд" onClick={back}><ArrowLeft aria-hidden /></button>
        <h3>Фоновая команда</h3>
        <IconButton size="sm" label="Закрыть" icon={<X />} onClick={close} />
      </header>
      <div className="chat-command-links">
      {owner ? <button type="button" className="link-file chat-command-source" title="Открыть исходный чат" onClick={() => {
        openSession(owner.id)
        requestAnimationFrame(() => gotoMessage(owner.id, command.id))
        close()
      }}><MessageSquare aria-hidden /><span className="ellipsis">{source}</span></button> : <p className="muted chat-command-source">{source}</p>}
      {owner?.cwd && <button type="button" className="chat-command-source" data-tip={owner.cwd + '\nКопировать путь'} onClick={() => copy(owner.cwd, 'путь')}>
        <Folder aria-hidden /><span className="ellipsis">{basename(owner.cwd)}</span></button>}
      </div>
      {details?.invocation ? (
        <div className="chat-command-argv">
          {details.kind === 'argv' && <span className="muted">Аргументы запуска</span>}
          <pre tabIndex={0} aria-label="Запуск команды">{safeToolText(details.invocation)}</pre>
          <IconButton size="sm" label="Копировать команду" icon={<Clipboard />} onClick={() => copy(safeToolText(details.invocation), 'команда')} />
        </div>
      ) : <p className="muted">Точный запуск неизвестен.</p>}
      <div className="chat-command-info muted">
        <span>{status === 'completed' ? (exitCode == null || exitCode === 0 ? 'Завершена' : 'Завершена с ошибкой') : status === 'failed' ? 'Ошибка' : status === 'cancelled' ? 'Остановлена'
          : status === 'lost' ? 'Процесс потерян' : running ? 'Выполняется' : 'Состояние не подтверждено'}</span>
        {started != null && Number.isFinite(started) && <span title={fullTime(started)}>Запуск в {new Date(started).toLocaleTimeString('ru-RU')}</span>}
        {started != null && ended != null && Number.isFinite(ended - started) && ended >= started && <span>Длительность: {clock(ended - started)}</span>}
        {exitCode != null && Number.isFinite(exitCode) && <span>Код выхода: {exitCode}</span>}
      </div>
      {last.current?.tool?.bgShell ? <BackgroundOutput shell={last.current.tool.bgShell} /> : details?.output.trim() ? <div>
        <strong>Последние строки вывода</strong>
        <pre className="chat-command-output" tabIndex={0} aria-label="Последние строки вывода">{safeToolText(details.output)}</pre>
      </div> : null}
      <StopCommand owner={command.owner} id={command.id} />
    </section>
  )
}
