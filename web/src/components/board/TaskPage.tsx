import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { Bot, ChevronDown, Copy, Ellipsis, FileText, GitBranch, ExternalLink, EyeOff, GitMerge, History, Link2, Lock, Paperclip, Pencil, Play, Plus, Send, Settings2, SquareArrowOutUpRight, Trash2, User, UserPlus, Wrench, X } from 'lucide-react'
import { api, ApiError, errorText, tryApi } from '../../api'
import { closeDetail, openDialog, openPr, openSession, openTask, openWorktree, setState, toast, upsert, useFeature, useStore, without, upsertSession, wtKey } from '../../store'
import { AgentGitLine } from '../AgentGit'
import { COLUMNS, fullTime, PRIORITY, relTime, statusLabel } from '../../lib/format'
import { cardKey, expectedBinding, hidesOnDelete, isImported, pendingDeps, settleTask, taskKey, trackerReference } from '../../lib/tasks'
import { useNow } from '../../lib/useNow'
import { loadDraft, saveDraft } from '../../lib/draft'
import { openChatFile } from '../../lib/git'
import type { Session, Task, TaskPort, TaskStatus } from '../../types'
import { Branch, Skeleton, StatusIcon, statusText } from '../bits'
import { Markdown } from '../Markdown'
import { ChipsInput } from '../ChipsInput'
import { Button, Checkbox, Disclosure, IconButton, MenuButton, Popover, Segmented, Select, SuggestInput } from '../ui'
import { useSettings } from '../../lib/agents'
import { HandoffPopover, ReworkPopover, StartPopover } from './Rework'
import { TargetsLine } from '../ReleaseTargets'
import { PrChip, PrGlyph } from '../PrChip'
import { TaskReport } from './TaskReport'
import { reportGitRoot, taskReports } from './taskReportData'
import { branchPrIdentity, prIdentity, taskPulls } from '../../lib/prStateModel'
import { loadPrsMine } from '../../lib/prsMine'
import { useVisibleRefresh } from '../../lib/useVisibleRefresh'
import { openPrSettings, usePr } from '../../lib/pr'
import { AgentBadge, chipChat, TaskQuickAction, type BoardCtx } from './TaskCard'
import { Modal } from '../ui/Dialog'
import { agentChip, chipStates } from '../../lib/agentChip'
import { batchTargets } from '../../lib/taskBatch'
import { taskProject } from '../../lib/taskProjects'
import { PLAN_STATE, dur, sessionVisualState } from '../../lib/sessionState'
import { runAction, useActionJob } from '../../lib/jobs'
import { moveTask } from '../../lib/actions'
import { deliver } from '../../lib/outbox'
import { copy } from '../WorktreeMenu'
import { listedChat, taskAttentionChat } from '../../lib/pending'
import { DetailBar } from '../DetailPage'
import { materialUrl, taskMaterials, type TrackerCard } from './taskMaterials'

async function patchTask(task: Task, fields: Partial<Task>, optimistic = true) {
  const pending = optimistic ? { ...task, ...fields } : task
  if (optimistic) setState((s) => ({ tasks: settleTask(s.tasks, task, pending) }))
  const t = await tryApi<Task>('PATCH', `/tasks/${encodeURIComponent(task.id)}`, { ...fields, ...expectedBinding(task) })
  setState((s) => ({ tasks: settleTask(s.tasks, pending, t ?? task) }))
  return t
}

/** Only an acknowledged save of this edit may clear it. A refresh can arrive while typing. */
function useDraft(task: Task, field: 'title' | 'branch' | 'description') {
  const key = `task:${task.id}:${field}`
  const value = task[field] ?? ''
  const [draft, setDraftState] = useState(() => loadDraft<string>(key))
  const set = (v: string) => {
    const next = v === value ? null : v
    setDraftState(next)
    saveDraft(key, next)
  }
  const save = async (v: string) => {
    if (draft === null) return
    set(v)
    if (v === value) return
    const result = await patchTask(task, { [field]: field === 'branch' && !v ? null : v }, false)
    if (!result || (result[field] ?? '') !== v) return
    if (loadDraft(key) === v) saveDraft(key, null)
    setDraftState(current => current === v ? null : current)
  }
  return [draft ?? value, set, save] as const
}

/** The tracker's status and the local board column have separate actions. */
export function TaskPage({ task, ctx, openTracker }: { task: Task | undefined; ctx: BoardCtx; openTracker?: boolean }) {
  if (!task) {
    return (
      <div className="detail-page" tabIndex={-1}>
        <DetailBar back="Задачи" />
        <div className="empty">
          <h2>Задачи больше нет</h2>
          <p>Её удалили с доски.</p>
          <button type="button" className="btn" onClick={closeDetail}>К задачам</button>
        </div>
      </div>
    )
  }
  // Перепривязка сохраняет местный id, но меняет документы и допустимые переходы статуса.
  return <TaskBody key={JSON.stringify([task.id, task.source, task.externalId])} task={task} ctx={ctx} openTracker={openTracker} />
}

function TaskBody({ task, ctx, openTracker = false }: { task: Task; ctx: BoardCtx; openTracker?: boolean }) {
  const titleId = useId()
  const details = useRef<HTMLElement>(null)
  const now = useNow()
  const board = useStore(s => s.settings?.board)
  const trackerOn = useStore((s) => s.integrations.tasks)
  const connected = useStore((s) => s.conn === 'open')
  const [panel, setPanel] = useState<'assign' | 'send' | 'link' | 'remove' | 'edit' | 'launch' | null>(null)
  const { card, loading, failure, retry } = useTrackerCard(task, trackerOn && !!task.externalId)
  const materials = taskMaterials(task, card)
  const resources = materials.docs.length + materials.attachments.length
  const [trackerOpen, setTrackerOpen] = useState(openTracker)
  const closePanel = () => {
    panelRef.current?.closest('.detail-page')?.querySelector<HTMLButtonElement>('.task-menu')?.focus()
    setPanel(null)
  }
  const panelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!panel) return
    panelRef.current?.focus({ preventScroll: true })
    panelRef.current?.scrollIntoView({ block: 'nearest' })
  }, [panel])

  const key = taskKey(task, ctx.byId)
  const parent = task.parentId ? ctx.byId.get(task.parentId) : undefined
  const session = task.assigneeSessionId ? ctx.sessions.get(task.assigneeSessionId) : undefined
  const blocked = pendingDeps(task, ctx.byId)
  const attention = taskAttentionChat(task, ctx.sessions)
  const owner = ctx.owners.get(task.id)
  const chatTarget = attention ?? owner?.session ?? session
  const handoffRef = useRef<HTMLButtonElement>(null)
  const reworkOn = useFeature('rework')
  const gitRoot = useStore(s => reportGitRoot(task, session, s.workspaces))
  const project = task.workspaceId ? ctx.workspaces.get(task.workspaceId) : undefined
  const gitTargets = !task.workspaceId || taskProject(project) && project.isGit
  const hasReport = !!taskReports(task, session).current
  const reworkable = reworkOn && !!session && (!hasReport || task.status === 'done') && (session.status !== 'running' || task.status === 'review')
  const [pop, setPop] = useState<'start' | 'rework' | 'handoff' | null>(null)
  const startRef = useRef<HTMLButtonElement>(null)
  const primaryRef = useRef<HTMLButtonElement>(null)
  const patch = (fields: Partial<Task>) => patchTask(task, fields)
  const statusKey = `move-task:${task.id}`
  const statusJob = useActionJob(statusKey)
  const syncsTracker = board?.moveSyncsTracker && trackerOn && !!task.externalId

  const imported = isImported(task)
  const trackerUrl = materialUrl(task.externalUrl)
  const column = <Select size="sm" label={syncsTracker ? 'Изменить колонку и статус в трекере' : 'Колонка на доске'} disabled={!connected || !!statusJob} busy={!!statusJob}
    value={task.status} display={statusJob ? 'Меняем…' : <><span className="col-mark" data-s={task.status} aria-hidden />{statusLabel(task.status, board)}</>}
    onChange={(v) => void moveTask(task, v as TaskStatus)} options={COLUMNS.map(c => ({ value: c.id, label: statusLabel(c.id, board) }))} />
  const hide = hidesOnDelete(task)
  const removeKey = `remove-task:${task.id}`
  const removeJob = useActionJob(removeKey)
  const remove = () => runAction(removeKey, hide ? 'Скрываем задачу' : 'Удаляем задачу', async () => {
    await api('DELETE', `/tasks/${encodeURIComponent(task.id)}`, expectedBinding(task))
    setState((s) => ({ tasks: hide ? settleTask(s.tasks, task, { ...task, hidden: true }) : without(s.tasks, task.id) }))
    closeDetail()
    toast(hide ? 'Задача скрыта' : 'Задача удалена', 'ok')
  }, { confirmOutcome: true })


  return (
    <div className="detail-page task-detail" role="region" aria-label={`${cardKey(task)} · ${task.title}`} tabIndex={-1}>
      <DetailBar back="Задачи" crumbs={<>
        {parent && <><button type="button" className="dp-crumb" onClick={() => ctx.onOpen(parent.id)} data-tip={`Родительская задача: ${parent.title}`}>{cardKey(parent)}</button><span aria-hidden>/</span></>}
        <span className="mono" data-tip={task.id}>{cardKey(task)}</span>
      </>}>
        {trackerUrl && (
          <>
            <a className="icon-btn" href={trackerUrl} target="_blank" rel="noreferrer noopener" aria-label="Открыть в трекере" data-tip="Открыть в трекере">
              <ExternalLink />
            </a>
            <IconButton label="Скопировать ссылку на задачу" icon={<Copy />} onClick={() => copy(trackerUrl, 'ссылка на задачу')} />
          </>
        )}
        <MenuButton className="task-menu" label="Ещё действия" icon={<Ellipsis />} align="right" items={[
          { label: 'Изменить задачу', icon: <Pencil />, onSelect: () => setPanel('edit') },
          { label: 'Параметры запуска', icon: <Settings2 />, onSelect: () => setPanel('launch') },
          { label: 'Назначить агенту…', icon: <UserPlus />, disabled: !!owner, onSelect: () => setPanel('assign') },
          ...(trackerUrl ? [
            { label: 'Отправить ссылку в чат…', icon: <Send />, onSelect: () => setPanel('link') },
          ] : []),
          { label: 'Передать задачу в существующий чат…', icon: <Send />, disabled: !!owner, onSelect: () => setPanel('send') },
          ...(!task.hidden ? [{ label: hide ? 'Скрыть с доски' : 'Удалить задачу', icon: hide ? <EyeOff /> : <Trash2 />, danger: !hide, divider: true, onSelect: () => setPanel('remove') }] : []),
        ]} />
      </DetailBar>

      <div className="dp-scroll">
        <header className="dp-head">
          <div className="dp-title">
            <h1 className="dp-title-text">{task.title}</h1>
          </div>
          <div className="dp-primary">
            <TaskQuickAction task={task} ctx={ctx} />
            {reworkable && !attention && <Button ref={primaryRef} size="sm" variant="ghost" icon={<Wrench />} onClick={() => setPop('rework')}>Доработать</Button>}
            {reworkable && !attention && <ReworkPopover task={task} anchor={primaryRef} open={pop === 'rework'} onClose={() => setPop(null)} />}
          </div>
          <div className="dp-sub">
            {imported && (trackerOn && task.externalId ?
              <Button size="sm" className="task-status-trigger" onClick={() => setTrackerOpen((open) => !open)}
                aria-haspopup="dialog" aria-label={`Изменить статус в трекере · ${task.externalStatus ?? 'Неизвестен'}`}>
                <span>В трекере</span> <strong>{task.externalStatus || 'Неизвестен'}</strong> <ChevronDown aria-hidden />
              </Button>
              : <span className="muted">Трекер не подключён{task.externalStatus && ` · Последний статус — ${task.externalStatus}`}</span>)}
            {imported && <span className="muted">{syncsTracker ? 'Доска и трекер' : 'На доске'}</span>}{column}
            {project && <span className="task-project-name ellipsis" data-tip={project.path}>{project.name}</span>}
            {task.hidden && <span className="chip">скрыта с доски</span>}
            <span className="muted" data-tip={`обновлено ${fullTime(task.updatedAt)}`}>
              {task.status === 'in_progress' && task.takenAt ? `в работе · ${relTime(task.takenAt, now)}` : `обновлено ${relTime(task.updatedAt, now)}`}
            </span>
            <Button className="task-details-jump" size="sm" variant="ghost" onClick={() => {
              details.current?.focus({ preventScroll: true })
              details.current?.scrollIntoView({ block: 'start' })
            }}>{resources ? `Материалы · ${resources}` : 'Сведения о задаче'}</Button>
          </div>
        </header>

        {(attention || blocked.length > 0) && (
          <div className="dp-task-attention">
            {attention && <div>
              <strong>{statusText(attention)}</strong>
              <span className="ellipsis" data-tip={attention.title}>{attention.title}</span>
            </div>}
            {blocked.length > 0 && <div>
              <Lock aria-hidden /><strong>Ждёт завершения</strong>
              {blocked.map((id) => {
                const dependency = ctx.byId.get(id)
                return dependency && <Button key={id} size="sm" variant="ghost" tip={dependency.title} onClick={() => ctx.onOpen(id)}>{cardKey(dependency)}</Button>
              })}
            </div>}
          </div>
        )}
        <div className="task-layout">
          <div className="dp-body">
            {trackerOpen && trackerOn && task.externalId && <TrackerStatus task={task} onClose={() => setTrackerOpen(false)} />}
            <TaskReport task={task} session={session} rework={!attention} />
            {owner && <Disclosure className="batch-plan drawer-more dp-fold" summary={<h3>Задачи координатора</h3>}>
              {batchTargets(owner.session).map(target => {
                const card = ctx.byId.get(target.taskId)
                const project = target.workspaceId && ctx.workspaces.get(target.workspaceId)
                return <div key={target.taskId}>
                  <button type="button" className="link" disabled={!card || card.id === task.id} onClick={() => ctx.onOpen(target.taskId)}>
                    {target.externalId || target.taskId} {card?.title}
                  </button>
                  <span className="muted">{project && project.name} · {PLAN_STATE[target.state]}</span>
                </div>
              })}
            </Disclosure>}
            {task.hidden && (
              <div className="drawer-note">
                Задача скрыта с доски.
                <button type="button" className="btn btn-sm" onClick={() => void patch({ hidden: false })}>Вернуть на доску</button>
              </div>
            )}
            {task.snapshot && (task.snapshot.title !== task.title || task.snapshot.description !== task.description) && (
              <div className="drawer-note" data-tip={task.snapshot.title}>
                После взятия в работу задача изменилась в трекере (снимок от {fullTime(task.snapshot.at)}).
              </div>
            )}
            {!session && !owner && <UnboundChat task={task} taskKey={key} />}
            {panel && <div ref={panelRef} tabIndex={-1} onKeyDown={e => {
              if (e.key === 'Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing) {
                e.preventDefault()
                e.stopPropagation()
                closePanel()
              }
            }} role="group" aria-label={panel === 'remove' ? 'Подтверждение' : panel === 'edit' ? 'Изменить задачу' : panel === 'launch' ? 'Параметры запуска' : 'Передача задачи'}>
              {panel === 'remove' && (
                <div className="drawer-note drawer-confirm">
                  <span>{hide ? `Скрыть ${cardKey(task)} с доски? В трекере задача останется.`
                    : `Удалить локальную задачу ${task.id}${task.externalId ? ` (${task.externalId})` : ''} без возможности восстановления?`}</span>
                  <Button size="sm" variant={hide ? "secondary" : "danger"} busy={!!removeJob && !removeJob.error} disabled={!!removeJob?.error} onClick={() => void remove()}>{removeJob?.error ? "Проверьте результат" : hide ? "Скрыть" : "Удалить"}</Button>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={closePanel}>Отмена</button>
                </div>
              )}
              {!owner && panel === 'assign' && <AssignForm task={task} onDone={closePanel} />}
              {((panel === 'send' && !owner) || panel === 'link') && <SendForm key={panel} task={task} linkOnly={panel === 'link'} onDone={closePanel} />}
              {panel === 'edit' && <section className="task-edit-panel dp-card">
                <h2 className="dp-card-head">Изменить задачу <Button size="sm" onClick={closePanel}>Готово</Button></h2>
                {task.source && <p className="field-hint">При синхронизации название и приоритет обновятся из трекера.</p>}
                <label htmlFor={titleId}>Название</label>
                <TitleField id={titleId} task={task} />
                {!task.source && <DescriptionField task={task} />}
                <div className="props">
                  <Prop label="Приоритет"><Select size="sm" label="Приоритет" value={task.priority ?? ''} onChange={(v) => void patch({ priority: (v || null) as Task['priority'] })}
                    options={[{ value: '', label: 'Без приоритета' }, ...(['high', 'medium', 'low'] as const).map((p) => ({ value: p, label: PRIORITY[p] }))]} /></Prop>
                  <Prop label="Зависимости"><DepsField task={task} ctx={ctx} onChange={(deps) => void patch({ deps })} /></Prop>
                  <Prop label="Метки"><ChipsInput values={task.labels} label="метку" onChange={(labels) => void patch({ labels })} /></Prop>
                </div>
              </section>}
              {panel === 'launch' && <section className="task-edit-panel dp-card">
                <h2 className="dp-card-head">Параметры запуска <Button size="sm" onClick={closePanel}>Готово</Button></h2>
                <WorkSummary task={task} />
                {gitTargets && <TargetsLine targets={task.targets} workspaceId={task.workspaceId} onChange={(targets) => void patch({ targets })} />}
                {!session && !owner && (
                  <div className="row">
                    {!chatTarget && <>
                      <Button ref={handoffRef} size="sm" disabled={!connected || blocked.length > 0} onClick={() => setPop('handoff')}>Передать с уточнениями…</Button>
                      <HandoffPopover task={task} anchor={handoffRef} open={pop === 'handoff'} onClose={() => setPop(null)} />
                    </>}
                    <button ref={startRef} type="button" className="btn btn-sm" disabled={blocked.length > 0} onClick={() => setPop('start')}><Play />Взять в работу в проекте…</button>
                    <StartPopover task={task} anchor={startRef} open={pop === 'start'} onClose={() => setPop(null)} />
                  </div>
                )}
              </section>}
            </div>}
            {(panel !== 'edit' || task.source) && <TaskDescription task={task} card={card} loading={loading} />}
            <Subtasks task={task} ctx={ctx} editing={panel === 'edit'} />
            {!!task.worktrees?.length && <TaskWorktrees task={task} />}
            {(gitRoot || task.pr || task.ports.some(p => p.pull)) && <TaskPrs task={task} mainCwd={gitRoot} />}
            {gitTargets && (task.targets.length > 1 || !!task.publishTargets?.length) && <Ports task={task} />}
            <Activity task={task} sessions={ctx.sessions} />
          </div>
          <aside className="task-facts" aria-label="Сведения о задаче" tabIndex={-1} ref={details}>
            <TaskMaterials task={task} data={materials} cwd={project?.path} trackerUrl={trackerUrl} />
            {(failure || card?.linksStatus === 'unavailable') && <div className="task-source-error" role="status">
              <span>{failure ? 'Не удалось обновить материалы.' : 'Не удалось загрузить связи.'}</span>
              <button type="button" className="link" onClick={retry}>Повторить</button>
              {failure && <details><summary>Подробности</summary>{failure}</details>}
            </div>}
            <section>
              <h2>Сведения о задаче</h2>
              <div className="props">
                <Prop label="Исполнитель">
                  {session ? <><span className="ellipsis" data-tip={session.title}>{ctx.agents.get(session.agent)?.label ?? session.agent}</span>
                    <TaskAgent task={task} session={session} ctx={ctx} /></>
                    : owner ? <span>Координатор · {PLAN_STATE[owner.state]}</span> : 'Не назначен'}
                </Prop>
                <Prop label="Приоритет">{task.priority ? PRIORITY[task.priority] : 'Не указан'}</Prop>
                {task.branch && <Prop label="Ветка"><span className="mono">{task.branch}</span></Prop>}
                {task.labels.length > 0 && <Prop label="Метки">{task.labels.join(', ')}</Prop>}
                {task.deps.length > 0 && <Prop label="Зависимости">{task.deps.map(id =>
                  <button key={id} type="button" className="link" disabled={!ctx.byId.has(id)} data-tip={ctx.byId.get(id)?.title} onClick={() => ctx.onOpen(id)}>{ctx.byId.get(id)?.externalId || id}</button>)}</Prop>}
                <Prop label="Создана">{fullTime(task.createdAt)}</Prop>
              </div>
            </section>
            {materials.links.length > 0 && <TrackerLinks task={task} links={materials.links} />}
          </aside>
        </div>
      </div>
    </div>
  )
}

/** The agent as on the board card: the harness's check / review explained, else the chat's live state; a click opens the chat. */
function TaskAgent({ task, session, ctx }: { task: Task; session: Session; ctx: BoardCtx }) {
  const now = useNow()
  if (chipStates(task)) return <AgentBadge task={task} session={session} ctx={ctx} />
  const c = agentChip(task, chipChat(session), null, now, dur)
  return (
    <button type="button" className="agent-badge" data-s={sessionVisualState(session)} data-tip={c.tip} aria-label={`${c.text}. ${c.tip}`} onClick={() => openSession(session.id)}>
      <StatusIcon session={session} />{c.text}
    </button>
  )
}

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <span className="prop-label">{label}</span>
      <div className="prop-value">{children}</div>
    </>
  )
}

function TitleField({ id, task }: { id: string; task: Task }) {
  const [v, setV, save] = useDraft(task, 'title')
  return (
    <textarea
      id={id}
      className="drawer-title"
      aria-label="Название задачи"
      rows={1}
      value={v}
      onChange={(e) => setV(e.target.value.replace(/\n/g, ' '))}
      onBlur={() => void save(v.trim() || task.title)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setV(task.title) }
      }}
      ref={(el) => {
        if (!el || CSS.supports('field-sizing', 'content')) return
        el.style.height = 'auto'
        el.style.height = `${el.scrollHeight}px`
      }}
    />
  )
}

function BranchField({ task }: { task: Task }) {
  const [v, setV, save] = useDraft(task, 'branch')
  return (
    <input
      className="input mono"
      placeholder="создаётся при запуске"
      aria-label="Рабочая ветка задачи"
      data-tip={task.branch ?? undefined}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => void save(v.trim().replace(/\s/g, '-'))}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
    />
  )
}

function DescriptionField({ task }: { task: Task }) {
  const [v, setV, save] = useDraft(task, 'description')
  return <label className="field">Описание
    <textarea className="textarea" rows={8} aria-label="Описание задачи (markdown)" value={v}
      placeholder="Что сделать, критерии готовности, ссылки. Поддерживается Markdown."
      onChange={e => setV(e.target.value)}
      onBlur={() => void save(v)} />
  </label>
}

/**
 * Where the work happens, as one line: repository · base → branch · agent. The values fill themselves
 * (task repo or the only one, targets, branch from the template, default agent); the pencil opens the fields.
 */
function WorkSummary({ task }: { task: Task }) {
  const workspaces = useStore((s) => s.workspaces)
  const agents = useStore((s) => s.agents)
  const defaultAgent = useStore((s) => s.defaultAgent)
  const settings = useSettings()
  const tasks = useStore((s) => s.tasks)
  const [open, setOpen] = useState(false)
  // Only the task's own repository is shown as its repository: a guess is not a choice.
  const repo = workspaces.find(w => taskProject(w) && w.id === task.workspaceId)
  const branches = !task.workspaceId || repo?.isGit
  const key = taskKey(task, new Map(tasks.map((t) => [t.id, t])))
  const branch = task.branch ?? (settings?.git.branchTemplate || 'feature/{key}').replaceAll('{key}', key)
  const agent = agents.find((a) => a.id === defaultAgent)?.label ?? defaultAgent ?? ''
  const patch = (fields: Partial<Task>) => patchTask(task, fields)
  return (
    <div className="work-summary">
      <div className="work-line">
        <span>{repo ? repo.name : <span className="muted">{task.workspaceId ? 'Проект недоступен' : task.worktrees?.length ? 'По рабочим деревьям' : 'Проект выберет агент'}</span>}</span>
        {branches && <><span className="muted">·</span>
          <span className="mono" data-tip={task.branch ? undefined : 'создастся при запуске'}>{branch}</span></>}
        {agent && <><span className="muted">·</span><span>{agent}</span></>}
        <IconButton size="sm" label={open ? 'Скрыть поля' : 'Изменить проект'} icon={<Pencil />} onClick={() => setOpen(!open)} aria-expanded={open} />
      </div>
      <div className="collapse" data-open={open}>
        <div>
          {open && (
            <div className="props work-fields">
              <Prop label="Проект">
                <Select label="Проект задачи" value={task.workspaceId ?? ''} onChange={(v) => void patch({ workspaceId: v || null })}
                  options={[{ value: '', label: 'Не выбран (агент решит)' }, ...workspaces.filter(taskProject).map(w => ({ value: w.id, label: w.name, hint: task.suggestedWorkspace?.id === w.id ? (task.suggestedWorkspace.reason ?? 'возможно') : w.path }))]} />
              </Prop>
              {branches && <Prop label="Ветка"><BranchField task={task} /></Prop>}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/** «Рабочие деревья задачи»: where the work is (also those the agent created itself): repo · branch · changes. */
function TaskWorktrees({ task }: { task: Task }) {
  const workspaces = useStore((s) => s.workspaces)
  const list = task.worktrees ?? []
  if (!list.length) return <span className="muted">Пока нет</span>
  return (
      <ul className="task-wts">
        {list.map((w) => (
          <li key={w.path}>
            <button type="button" className="task-wt" onClick={() => openWorktree(w.path)} data-tip={w.path}>
              <GitBranch aria-hidden />
              <span>{workspaces.find((x) => x.id === w.workspaceId)?.name ?? w.path.split(/[\\/]/).slice(-2, -1)[0]}</span>
              <span className="mono muted ellipsis">{w.branch ?? ''}</span>
              {(w.dirty ?? 0) > 0 && <span className="wt-stat num">±{w.dirty}</span>}
            </button>
          </li>
        ))}
      </ul>
  )
}

function DepsField({ task, ctx, onChange }: { task: Task; ctx: BoardCtx; onChange: (d: string[]) => void }) {
  const board = useStore(s => s.settings?.board)
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const button = useRef<HTMLButtonElement>(null)

  const toggle = (id: string) => onChange(task.deps.includes(id) ? task.deps.filter((d) => d !== id) : [...task.deps, id])
  const needle = q.trim().toLowerCase()
  const options = [...ctx.byId.values()].filter((t) => t.id !== task.id && (!needle || `${t.id} ${cardKey(t)} ${t.title}`.toLowerCase().includes(needle)))

  return (
    <div className="deps">
      <div className="chips">
        {task.deps.map((d) => {
          const dep = ctx.byId.get(d)
          const waiting = dep && dep.status !== 'done'
          return (
            <span key={d} className={waiting ? 'chip chip-fail' : 'chip chip-done'} data-tip={dep ? `${dep.title} (${statusLabel(dep.status, board)})` : 'задача удалена'}>
              {waiting && <Lock aria-hidden />}
              <button type="button" className="chip-link mono" onClick={() => dep && ctx.onOpen(d)}>{dep ? cardKey(dep) : d}</button>
              <button type="button" className="chip-x" aria-label={`Убрать зависимость ${dep ? cardKey(dep) : d}`} onClick={() => toggle(d)}><X /></button>
            </span>
          )
        })}
        <button ref={button} type="button" className="chip" aria-label="Добавить зависимость" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Plus aria-hidden />
          Добавить
        </button>
      </div>
      <Popover anchor={button} open={open} onClose={() => setOpen(false)} placement="bottom-end" label="Зависимости задачи" className="deps-menu">
          <input className="input" autoFocus placeholder="Поиск задачи" aria-label="Поиск задачи" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="deps-list">
            {options.map((t) => (
              <div key={t.id} className="deps-option">
                <Checkbox checked={task.deps.includes(t.id)} onChange={() => toggle(t.id)}>
                  <span className="mono muted">{cardKey(t)}</span> {t.title}
                </Checkbox>
              </div>
            ))}
            {options.length === 0 && <p className="muted" style={{ padding: 8 }}>Нет задач</p>}
          </div>
      </Popover>
    </div>
  )
}

interface Transitions { current: string; transitions: { id: string; label: string }[] }

/**
 * A direct transition is separate from optional board.moveSyncsTracker synchronization.
 * Newer servers list the allowed transitions; older ones take a free-text status.
 */
function TrackerStatus({ task, onClose }: { task: Task; onClose: () => void }) {
  const connected = useStore((s) => s.conn === 'open')
  const tasks = useStore((s) => s.tasks)
  const known = useMemo(() => [...new Set(tasks.map((t) => t.externalStatus).filter((x): x is string => !!x))], [tasks])
  const [list, setList] = useState<Transitions | null | 'loading'>('loading')
  const [status, setStatus] = useState('')
  const [comment, setComment] = useState('')
  const [withComment, setWithComment] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [why, setWhy] = useState<string | null>(null) // the tracker did not give the list (not: an older server)

  useEffect(() => {
    const controller = new AbortController()
    setList('loading')
    setStatus('')
    setError('')
    setWhy(null)
    queueMicrotask(async () => {
      if (controller.signal.aborted) return
      try {
        const r = await api<Transitions>('GET', `/tasks/${encodeURIComponent(task.id)}/transitions`, undefined, { signal: controller.signal })
        if (!controller.signal.aborted) setList(Array.isArray(r?.transitions) ? r : null)
      } catch (e) {
        if (controller.signal.aborted) return
        setList(null)
        if (e instanceof ApiError && e.status !== 404 && e.status !== 501) setWhy(e.message)
      }
    })
    return () => controller.abort()
  }, [task.id, task.externalStatus])

  const transitions = list && list !== 'loading' ? list.transitions : null
  const label = transitions ? transitions.find((t) => t.id === status)?.label : status.trim()
  const canSubmit = connected && list !== 'loading' && !!label && !!status.trim()
  const submit = async () => {
    if (!canSubmit || busy) return
    setBusy(true)
    setError('')
    const body = transitions ? { transition: status } : { status: status.trim() }
    try {
      const res = await api<Task | { ok: true }>('POST', `/tasks/${encodeURIComponent(task.id)}/tracker-status`, {
        ...body, ...expectedBinding(task), comment: withComment && comment.trim() || undefined,
      })
      if (res && 'id' in res) setState((s) => ({ tasks: settleTask(s.tasks, task, res) }))
      if (res && 'externalStatus' in res && res.externalStatus && res.externalStatus !== current) toast(`Статус в трекере · ${res.externalStatus}`, 'ok')
      else toast('Переход отправлен. Новый статус пока не подтверждён.', 'info')
      onClose()
    } catch (e) { setError(errorText(e)) }
    finally { setBusy(false) }
  }
  const current = (list && list !== 'loading' ? list.current : null) ?? task.externalStatus ?? 'неизвестен'
  return (
    <Modal title={`Статус ${task.externalId} в трекере`} submitLabel="Изменить в трекере"
      busy={busy} lockWhileBusy disabled={!canSubmit} onSubmit={() => void submit()} onClose={onClose}>
      <div className="task-transition">
        <p>Сейчас <strong>{current}</strong></p>
        {list === 'loading' ? (
          <Skeleton rows={1} label="Загрузка переходов…" />
        ) : transitions ? (
          <Select label="Переход в трекере" value={status} onChange={setStatus} disabled={!transitions.length || busy}
            placeholder={transitions.length ? 'Выберите переход…' : 'Нет доступных переходов'}
            options={transitions.map((t) => ({ value: t.id, label: t.label }))} />
        ) : (
          <>
            <SuggestInput label="Новый статус в трекере" placeholder="Новый статус" value={status} onChange={setStatus} suggestions={known} />
            {why && <p className="field-hint">Не удалось загрузить переходы. Введите точное название статуса. {why}</p>}
          </>
        )}
        {list !== 'loading' && (!transitions || transitions.length > 0) && <Disclosure summary="Добавить комментарий" open={withComment} onToggle={setWithComment}>
          <textarea className="textarea" rows={2} disabled={busy} aria-label="Комментарий к смене статуса" value={comment} onChange={(e) => setComment(e.target.value)} />
        </Disclosure>}
        {error && <p className="field-error" role="alert">{error}</p>}
      </div>
    </Modal>
  )
}

function TaskReference({ task, code, title }: { task?: Task; code: string; title?: string }) {
  const template = useStore(s => s.settings?.integrations?.tasks?.urlTemplate)
  const text = [code, title || task?.title].filter(Boolean).join(' · ')
  if (task) return <button type="button" className="link" onClick={() => openTask(task.id)}>{text}</button>
  const href = template?.includes('{key}') && /^[A-Z][A-Z0-9_]*-\d+$/i.test(code)
    ? materialUrl(template.replaceAll('{key}', encodeURIComponent(code))) : null
  return href ? <a href={href} target="_blank" rel="noopener noreferrer">{text} <ExternalLink aria-hidden /></a> : <strong>{text}</strong>
}

function useTrackerCard(task: Task, enabled: boolean) {
  const [card, setCard] = useState<TrackerCard>()
  const [failure, setFailure] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    setFailure('')
    // Skip a card that unmounted before the tracker request could start.
    queueMicrotask(async () => {
      if (controller.signal.aborted) return
      try {
        const result = await api<TrackerCard>('GET', `/tasks/${encodeURIComponent(task.id)}/external`, undefined, { signal: controller.signal })
        if (controller.signal.aborted) return
        if (result && typeof result === 'object' && 'key' in result && result.key !== task.externalId) {
          setFailure('Привязка задачи изменилась. Откройте её ещё раз.')
        } else if (result && typeof result === 'object' && !Array.isArray(result)) setCard(result)
        else setFailure('Трекер не вернул карточку.')
      } catch (e) { if (!controller.signal.aborted) setFailure(errorText(e)) }
    })
    return () => controller.abort()
  }, [task.id, task.externalId, enabled, attempt])
  return { card, failure, loading: enabled && !card && !failure, retry: () => setAttempt(n => n + 1) }
}

function TaskDescription({ task, card, loading }: { task: Task; card?: TrackerCard; loading: boolean }) {
  const trackerDescription = typeof card?.description === 'string' && card.description.trim()
  const local = !task.source && task.description?.trim()
  const description = local || trackerDescription || task.description?.trim()
  const fields = card?.fields && typeof card.fields === 'object' ? Object.entries(card.fields).filter(([, v]) => v != null && v !== '') : []
  return <section className="task-description">
    <h2><FileText aria-hidden />Описание{!local && isImported(task) && description && <span>{trackerDescription ? 'Из трекера' : 'Сохранённая копия'}</span>}</h2>
    <div className="task-document">
      {description ? <Markdown text={description} />
        : loading ? <Skeleton rows={2} label="Загрузка описания…" /> : <p className="muted">{isImported(task) ? 'Описание недоступно.' : 'Описание пока не добавлено.'}</p>}
      {local && trackerDescription && local !== trackerDescription && <Disclosure summary="Описание из трекера">
        <Markdown text={trackerDescription} />
      </Disclosure>}
      {fields.length > 0 && <Disclosure summary="Данные из трекера">
        <div className="props">{fields.map(([k, v]) =>
          <Prop key={k} label={k}><span className="prop-text">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</span></Prop>)}</div>
      </Disclosure>}
    </div>
  </section>
}

function TaskMaterials({ task, data, cwd, trackerUrl }: {
  task: Task; data: ReturnType<typeof taskMaterials>; cwd?: string; trackerUrl: string | null
}) {
  const tasks = useStore(st => st.tasks)
  const { attachments, docs, related } = data
  return <>
    {attachments.length > 0 && <section className="task-materials" aria-label="Вложения">
      <h2>Вложения <span className="num">{attachments.length}</span></h2>
      {attachments.map(({ name, href }) => <div className="task-material" key={href ?? name}>
        <Paperclip aria-hidden />
        <div className="task-material-main">
          {href ? <a href={href} target="_blank" rel="noreferrer noopener">{name} <ExternalLink aria-hidden /></a>
            : <><strong>{name}</strong>{trackerUrl ? <a href={trackerUrl} target="_blank" rel="noreferrer noopener">Открыть задачу в трекере <ExternalLink aria-hidden /></a>
              : <small>Адрес файла недоступен</small>}</>}
        </div>
      </div>)}
    </section>}
    {docs.length > 0 && <section className="task-materials" aria-label="Ссылки и документы">
      <h2>Ссылки и документы <span className="num">{docs.length}</span></h2>
      {docs.map(doc => {
        const source = doc.ticket && doc.ticket !== task.externalId ? `Из задачи ${doc.ticket}`
          : doc.href ? (isImported(task) ? 'Ссылка из трекера' : 'Ссылка из задачи') : 'Файл проекта'
        return <div className="task-material" key={doc.href ?? doc.path}>
          {doc.href ? <Link2 aria-hidden /> : <FileText aria-hidden />}
          <div className="task-material-main">
            {doc.href ? <a href={doc.href} target="_blank" rel="noreferrer noopener" data-tip={doc.path}>
              {doc.label} <ExternalLink aria-hidden />
            </a> : cwd && !/(?:^|[\\/])\.\.(?:[\\/]|$)|^[\\/]/.test(doc.path)
              ? <button className="link" type="button" onClick={() => void openChatFile(cwd, doc.path)}>{doc.label}</button>
              : <strong>{doc.label}</strong>}
            <small data-tip={doc.path} data-tip-trunc>{source} · {doc.href ? new URL(doc.href).hostname : doc.path}</small>
          </div>
        </div>
      })}
    </section>}
    {related.length > 0 && <section className="task-materials" aria-label="Связанные задачи">
      <h2>Связанные задачи <span className="num">{related.length}</span></h2>
      {related.map(item => {
        const match = trackerReference(tasks, task.source, item.key)
        return <div key={item.key} className="task-material">
          <Link2 aria-hidden />
          <div className="task-material-main">
            <TaskReference task={match} code={item.key} title={item.title} />
            <small>{item.label && `${item.label} · `}Связь в трекере{item.unavailable && ' · Данные недоступны'}</small>
          </div>
        </div>
      })}
    </section>}
  </>
}

/** «Связи» from the tracker: decomposition children first (with titles when they are on the board), then the rest. */
function TrackerLinks({ task, links }: { task: Task; links: NonNullable<TrackerCard['links']> }) {
  const tasks = useStore((s) => s.tasks)
  const linksOn = useFeature('tracker-links')
  const [busy, setBusy] = useState(false)
  const me = task.externalId
  const kids = links.filter((l) => /decompos/i.test(l.type) && l.from === me).map((l) => l.to)
  const other = links.filter((l) => !(/decompos/i.test(l.type) && l.from === me))
  const onBoard = (key: string) => trackerReference(tasks, task.source, key)
  const missing = kids.filter((k) => !onBoard(k))
  const importKids = async () => {
    setBusy(true)
    const r = await tryApi<{ imported: number; updated: number; failed?: { key: string; error: string }[] }>(
      'POST', `/tasks/${encodeURIComponent(task.id)}/import-children`, expectedBinding(task))
    setBusy(false)
    if (r?.failed?.length) toast(`Не удалось добавить подзадачи (${r.failed.length}). ${r.failed[0].key} — ${r.failed[0].error}`, 'error')
    else if (r) toast(`Подзадачи: новых ${r.imported}, обновлено ${r.updated}`, 'ok')
  }
  return (
    <div className="tracker-links">
      <h4>Связи <span className="num">{links.length}</span></h4>
      {[...kids.map(code => ({ code, type: 'Подзадача' })), ...other.map(l => ({ code: l.from === me ? l.to : l.from, type: l.type }))].map(({ code, type }, i) => (
        <div key={`${code}-${i}`} className="link-row">
          <TaskReference code={code} task={onBoard(code)} />
          <span className="muted">{type}</span>
        </div>
      ))}
      {missing.length > 0 && linksOn && (
        <Disclosure summary="Импорт подзадач">
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void importKids()}>{busy ? 'Добавляем…' : `Добавить подзадачи на доску (${missing.length})`}</button>
        </Disclosure>
      )}
    </div>
  )
}

const PORT_STATUS: Record<TaskPort['status'], { label: string; cls: string }> = {
  applying: { label: 'переносится', cls: 'chip chip-run' },
  clean: { label: 'перенесено', cls: 'chip chip-done' },
  conflict: { label: 'конфликт', cls: 'chip chip-run' },
  blocked: { label: 'заблокировано', cls: 'chip chip-fail' },
  done: { label: 'готово', cls: 'chip chip-done' },
  failed: { label: 'ошибка', cls: 'chip chip-fail' },
}

const CHECK_STATUS: Record<NonNullable<TaskPort['check']>['state'], string> = {
  running: 'проверяется', passed: 'проверено', failed: 'проверка не прошла',
  awaiting: 'нет команды проверки', stale: 'проверка устарела', interrupted: 'проверка прервана',
}

function currentPorts(task: Task, target: string) {
  const active = new Map(task.ports.filter((row) => row.primary).map((row) => [row.repoId, row.fingerprint]))
  const rows = new Map<string, TaskPort>()
  for (const row of task.ports) {
    if (row.target === target && (!active.has(row.repoId) || active.get(row.repoId) === row.fingerprint)) {
      rows.set(row.repoId ?? '', row)
    }
  }
  return [...rows.values()]
}

function Ports({ task }: { task: Task }) {
  const [busy, setBusy] = useState<string | null>(null)
  const retry = async () => {
    setBusy('checks')
    await tryApi('POST', `/tasks/${encodeURIComponent(task.id)}/target-checks`, {})
    setBusy(null)
  }
  const port = async (target: string) => {
    setBusy(target)
    const res = await tryApi<TaskPort>('POST', `/tasks/${encodeURIComponent(task.id)}/port`, { target })
    setBusy(null)
    if (!res) return
    if (res.status === 'conflict') toast(`Конфликт при переносе в ${target}: агент разбирается`, 'info')
    else toast(`Перенесено в ${target}`, 'ok')
    if (res.sessionId) openSession(res.sessionId)
  }
  return (
    <section className="dp-card">
      <h3 className="dp-card-head">Перенос и проверки</h3>
      {!task.branch && <p className="field-hint">Перенос станет доступен, когда у задачи появится рабочая ветка.</p>}
      <div className="ports">
        {task.targets.flatMap((target, index) => {
          const rows = currentPorts(task, target)
          return (rows.length ? rows : [null]).map((p) => (
            <div key={`${target}:${p?.repoId ?? ''}`} className="port-row">
              <GitMerge aria-hidden />
              <span className="mono ellipsis" data-tip={target}>{target}</span>
              <span className={p && index ? PORT_STATUS[p.status].cls : 'chip'} title={p?.reason}>
                {index === 0 ? 'основная' : p ? PORT_STATUS[p.status].label : 'ожидает оригинал'}
              </span>
              {p?.check && <span className="chip" title={p.check.reason ?? p.check.output}>{CHECK_STATUS[p.check.state]}</span>}
              {p?.head && <span className="mono muted" title={p.head}>{p.head.slice(0, 8)}</span>}
              <span className="grow" />
              {p?.sessionId && (
                <button type="button" className="icon-btn icon-btn-sm" aria-label="Открыть чат портирования" data-tip="Открыть чат" onClick={() => openSession(p.sessionId!)}>
                  <SquareArrowOutUpRight />
                </button>
              )}
              {index > 0 && !task.ports.some((row) => row.primary) && (!p || p.status === 'failed') && (
                <button type="button" className="btn btn-sm" disabled={!task.branch || busy !== null} onClick={() => void port(target)}>
                  {busy === target ? 'Переносим…' : `Перенести изменения в ${target}`}
                </button>
              )}
              {p?.branch && <span className="port-branch"><Branch name={p.branch} /></span>}
            </div>
          ))
        })}
      </div>
      {task.ports.some((row) => row.primary) && <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => void retry()}>Повторить проверки</button>}
    </section>
  )
}

function Subtasks({ task, ctx, editing }: { task: Task; ctx: BoardCtx; editing: boolean }) {
  const board = useStore(s => s.settings?.board)
  const workspaces = useStore((s) => s.workspaces).filter(taskProject)
  const kids = ctx.kids.get(task.id) ?? []
  const done = kids.filter((k) => k.status === 'done').length
  const [adding, setAdding] = useState(false)
  const [title, setTitle] = useState('')
  const [picked, setRepo] = useState<string>()
  const repo = picked ?? task.workspaceId ?? ''
  const missing = !!repo && !workspaces.some(w => w.id === repo)

  const actionKey = `create-subtask:${task.id}`
  const job = useActionJob(actionKey)
  const busy = !!job && !job.error
  const composing = useRef(false)
  const add = () => {
    if (!title.trim() || composing.current || missing) return
    return runAction(actionKey, 'Создаём подзадачу', async () => {
      const t = await api<Task>('POST', '/tasks', { title: title.trim(), parentId: task.id, workspaceId: repo || undefined })
      setState((s) => ({ tasks: upsert(s.tasks, t) }))
      setTitle('')
      toast(`Подзадача ${t.id} создана`, 'ok')
    }, { inline: true, confirmOutcome: true })
  }

  if (!kids.length && !editing) return null
  return (
    <section className="dp-card">
      <h3 className="dp-card-head">
        Подзадачи
        {kids.length > 0 && <span className="muted num" style={{ fontWeight: 400 }}>{done}/{kids.length}</span>}
        {editing && <button type="button" className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={() => setAdding(!adding)} aria-expanded={adding}>
          <Plus />
          Добавить подзадачу
        </button>}
      </h3>
      {kids.length > 0 && (
        <>
          <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={kids.length} aria-valuenow={done} aria-label="Готово подзадач">
            <span style={{ transform: `scaleX(${done / kids.length})` }} />
          </div>
          <div>
            {kids.map((k) => (
              <button key={k.id} type="button" className="subtask" onClick={() => ctx.onOpen(k.id)}>
                <span className="col-mark" data-s={k.status} aria-label={statusLabel(k.status, board)} />
                <span className="mono muted ellipsis" data-tip={cardKey(k)}>{cardKey(k)}</span>
                <span className="ellipsis grow" data-tip={k.title} data-tip-trunc>{k.title}</span>
                {k.workspaceId && <span className="chip">{ctx.workspaces.get(k.workspaceId)?.name ?? k.workspaceId}</span>}
              </button>
            ))}
          </div>
        </>
      )}
      {kids.length === 0 && !adding && <p className="field-hint">Для каждой подзадачи можно выбрать свой проект.</p>}
      {editing && adding && (
        <form className="subtask-form" onSubmit={(e) => { e.preventDefault(); void add() }}>
          <input className="input" autoFocus placeholder="Название подзадачи" aria-label="Название подзадачи" value={title} readOnly={busy} onChange={(e) => setTitle(e.target.value)}
            onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }} />
          <Select label="Проект подзадачи" value={repo} onChange={setRepo} placeholder="Проект…" options={workspaces.map(w => ({ value: w.id, label: w.name, hint: w.path }))} />
          <Button type="submit" size="sm" busy={busy} disabled={!title.trim() || missing || !!job?.error}>{busy ? "Создаём…" : job?.error ? "Проверьте результат" : "Добавить"}</Button>
        </form>
      )}
    </section>
  )
}

/** «Журнал» as a timeline of events: who, what, when; an entry with a link (a PR created) opens it. */
function Activity({ task, sessions }: { task: Task; sessions: Map<string, Session> }) {
  const now = useNow()
  const log = task.log.filter((l) => typeof l.text === 'string' && l.text.trim()) // technical entries without text stay hidden
  if (!log.length) return null
  return (
    <section className="dp-events" aria-label="Журнал задачи">
      <h3 className="dp-card-head"><History aria-hidden />Журнал <span className="count">{log.length}</span></h3>
      <ol className="timeline">
        {log.map((l, i) => {
          const chat = sessions.get(l.by)
          const Icon = l.by === 'user' ? User : l.by === 'harness' ? Settings2 : Bot
          const url = materialUrl(l.data?.url)
          return (
            <li key={i}>
              <span className="timeline-dot" aria-hidden><Icon /></span>
              <span className="timeline-text">
                {chat ? <button type="button" className="timeline-by" onClick={() => openSession(chat.id)} data-tip="Открыть чат">{chat.title}</button>
                  : <strong className="timeline-by">{l.by === 'user' ? 'вы' : l.by}</strong>}
                {' '}<span className="activity-text">{l.text}</span>
                {url && <> <a href={url} target="_blank" rel="noreferrer noopener">открыть</a></>}
                {' '}<span className="muted" data-tip={fullTime(l.at)}>{relTime(l.at, now)}</span>
              </span>
            </li>
          )
        })}
      </ol>
    </section>
  )
}

function AssignForm({ task, onDone }: { task: Task; onDone: () => void }) {
  const agents = useStore((s) => s.agents)
  const workspaces = useStore((s) => s.workspaces).filter(taskProject)
  const enabled = agents.filter((a) => a.enabled)
  const [agent, setAgent] = useState(enabled[0]?.id ?? '')
  const [worktree, setWorktree] = useState<'new' | 'current'>('new')
  const [picked, setRepo] = useState<string>()
  const repo = picked ?? task.workspaceId ?? (workspaces.length === 1 ? workspaces[0].id : '')
  const selected = workspaces.find(w => w.id === repo)
  const actionKey = `start:${task.id}`
  const job = useActionJob(actionKey)
  const busy = !!job && !job.error
  const submit = () => runAction(actionKey, 'Назначаем агента', async () => {
    if (!selected) return
    const s = await api<Session>('POST', `/tasks/${encodeURIComponent(task.id)}/assign`, {
      agent, workspaceId: selected.id, worktree: selected.isGit ? worktree : 'current',
    })
    setState((st) => ({ sessions: upsertSession(st.sessions, s) }))
    onDone()
    openSession(s.id)
  }, { confirmOutcome: true })
  return (
    <div className="drawer-form">
      <label className="field">
        <span>Агент</span>
        <Select label="Агент" value={agent} onChange={setAgent} options={enabled.map((a) => ({ value: a.id, label: a.label }))} />
      </label>
      <label className="field">
        <span>Проект</span>
        <Select label="Проект" value={repo} onChange={setRepo} options={workspaces.map(w => ({ value: w.id, label: w.name, hint: w.path }))} />
      </label>
      {selected?.isGit && <div className="field">
        <span>Рабочая копия</span>
        <Segmented label="Рабочая копия" value={worktree} onChange={setWorktree} options={[{ value: 'new', label: 'Новая ветка' }, { value: 'current', label: 'Текущая' }]} />
      </div>}
      <div className="row">
        <Button variant="primary" busy={busy} disabled={!agent || !selected || !!job?.error} onClick={() => void submit()}>
          {busy ? 'Назначаем…' : job?.error ? 'Проверьте результат' : 'Назначить'}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={onDone}>Отмена</Button>
      </div>
    </div>
  )
}

function SendForm({ task, linkOnly, onDone }: { task: Task; linkOnly: boolean; onDone: () => void }) {
  const sessions = useStore((s) => s.sessions)
  const chats = sessions.filter(listedChat)
  const [target, setTarget] = useState(linkOnly ? '' : chats[0]?.id ?? '')
  const actionKey = linkOnly ? `send-link:${task.id}:${target}` : `start:${task.id}`
  const job = useActionJob(actionKey)
  const busy = !!job && !job.error
  const link = linkOnly ? task.externalUrl : null
  if (!chats.length) return <div className="drawer-form">
    <p className="field-hint">Откройте чат, чтобы отправить {link ? 'ссылку' : 'задачу'}.</p>
    {link && <Button size="sm" icon={<Copy />} onClick={() => copy(link, 'ссылка на задачу')}>Скопировать ссылку</Button>}
    <Button size="sm" variant="ghost" onClick={onDone}>Закрыть</Button>
  </div>
  const submit = () => runAction(actionKey, link ? 'Передаём ссылку' : 'Передаём задачу', async () => {
    if (link) {
      // The chat's outbox owns the receipt and recovery if the response goes missing.
      const delivery = deliver(target, link, 'queue')
      onDone()
      openSession(target)
      await delivery
    } else {
      const session = await api<Session>('POST', `/tasks/${encodeURIComponent(task.id)}/assign`, { sessionId: target })
      setState((s) => ({ sessions: upsertSession(s.sessions, session) }))
      onDone()
      openSession(session.id)
    }
  }, { confirmOutcome: !link })
  return (
    <div className="drawer-form">
      <label className="field" style={{ gridColumn: '1 / -1' }}>
        <span>Чат</span>
        <Select label="Чат" value={target} onChange={setTarget} options={chats.map((c) => ({ value: c.id, label: c.title, hint: statusText(c) }))} />
      </label>
      {link && <p className="field-hint break-url">{link}</p>}
      <div className="row">
        <Button variant="primary" disabled={!chats.some(c => c.id === target) || !!job?.error} busy={busy} onClick={() => void submit()}>{busy ? 'Передаём…' : job?.error ? 'Проверьте результат' : link ? 'Отправить ссылку' : 'Отправить задачу'}</Button>
        <Button variant="ghost" disabled={busy} onClick={onDone}>Отмена</Button>
      </div>
    </div>
  )
}

/** A port has its own branch. Without a port, a single task branch can have several PRs. */
function TaskPrs({ task, mainCwd }: { task: Task; mainCwd: string | null }) {
  const enabled = useStore((s) => s.integrations.pr)
  const ownJob = useStore(s => mainCwd && s.agentGit[wtKey(mainCwd)]?.taskId === task.id)
  const filters = useFeature('prs-filters')
  const multiple = task.targets.length > 1 || !!task.publishTargets?.length
  const lookup = enabled && filters && multiple && !!task.branch && task.targets.some(target => !currentPorts(task, target).length)
  const list = useStore(s => lookup ? s.prsMine['tracked|all'] : undefined)
  const refresh = () => loadPrsMine('tracked', true, 'all')
  useVisibleRefresh(lookup ? task.id : null, () => {
    if (list && typeof list === 'object' && 'at' in list && Date.now() - list.at < 60_000) return
    refresh()
  })
  const tracked = list && typeof list === 'object' && 'items' in list ? list : null
  const byTarget = taskPulls(task, tracked?.items ?? [])
  if ((!task.targets.length && !task.pr) || (!task.branch && !task.pr && !task.assigneeSessionId && !task.ports.length)) return null
  return (
    <section className="dp-card">
      <h3 className="dp-card-head">Пулл-реквесты</h3>
      {mainCwd && ownJob && <AgentGitLine cwd={mainCwd} />}
      {!enabled && !task.pr && !task.ports.some(p => p.pull?.index) ? (
        <div className="pr-off"><span className="muted">PR-сервис не подключён.</span><button type="button" className="btn btn-sm" onClick={openPrSettings}>Настроить</button></div>
      ) : (
        <div className="ports">
          {multiple
            ? task.targets.flatMap((target) => {
                const rows = currentPorts(task, target)
                const known = byTarget.get(target) ?? (!lookup && target === task.targets[0] ? task.pr : null)
                if (!rows.length && known) {
                  return [<PrRow key={target} task={task} target={target} cwd={null} branch={task.branch} known={known} />]
                }
                if (!rows.length && lookup && (!tracked || tracked.refreshError || tracked.errors.length)) {
                  return [<div className="port-row" key={target}><span className="mono ellipsis">{target}</span>
                    {list == null ? <span className="muted">Проверяем PR…</span> :
                      <button type="button" className="btn btn-sm" onClick={refresh}>Повторить проверку PR</button>}</div>]
                }
                return (rows.length ? rows : [null]).map((row) =>
                  <TargetPrRow key={`${target}:${row?.repoId ?? ''}`} task={task} target={target} row={row} />)
              })
            : <PrRow task={task} target={task.targets[0]} cwd={enabled ? mainCwd : null} branch={task.branch} known={task.pr ?? null} />}
        </div>
      )}
    </section>
  )
}

function TargetPrRow({ task, target, row }: { task: Task; target: string; row: TaskPort | null }) {
  const [busy, setBusy] = useState(false)
  const read = async () => {
    setBusy(true)
    await tryApi('POST', `/tasks/${encodeURIComponent(task.id)}/target-pr-status`, { cwd: row?.cwd, base: target })
    setBusy(false)
  }
  const pull = row?.pull
  const requested = task.publishTargets?.includes(target)
  const unknown = pull?.state === 'unknown' || pull?.state === 'pending'
  const found = pull?.url && pull.index && (pull.state === 'open' || pull.state === 'merged' || pull.state === 'declined')
  return (
    <div className="port-row">
      <GitMerge aria-hidden />
      <span className="mono ellipsis" title={row?.branch ?? target}>{target}</span>
      <span className="grow" />
      {found && <TaskPrLink pr={{ index: pull.index!, url: pull.url!, state: pull.state as 'open' | 'merged' | 'declined', updatedAt: 0 }}
        task={task} workspaceId={row?.workspaceId ?? task.workspaceId} head={row?.branch} base={target} />}
      {!requested ? <span className="muted">PR не запрошен</span> :
        row?.check?.state !== 'passed' ? <span className="muted">ожидает проверки</span> :
          (unknown || found) && row.cwd ? (
            <button type="button" className="btn btn-sm" title={pull?.reason} disabled={busy} onClick={() => void read()}>{busy ? 'Сверяем…' : 'Сверить PR'}</button>
          ) : !found && <span className="muted" title={pull?.reason}>{pull?.state === 'failed' ? 'Публикация заблокирована' : 'ожидает публикации'}</span>}
    </div>
  )
}

function TaskPrLink({ task, pr, workspaceId, head, base }: {
  task: Task; pr: NonNullable<Task['pr']>; workspaceId: string | null; head?: string | null; base?: string
}) {
  const detail = useFeature('pr-detail')
  const mine = useFeature('prs-mine')
  const identity = branchPrIdentity(pr)
  const item = useStore(s => {
    for (const list of Object.values(s.prsMine)) {
      if (!list || typeof list !== 'object' || !('items' in list)) continue
      const match = list.items.find(p => p.index === pr.index && p.base === base && (!head || p.head === head) &&
        (p.url === pr.url || identity === prIdentity(p)))
      if (match) return match
    }
  })
  const target = item ?? (workspaceId && identity && head && base ? {
    ...pr, workspaceId, repo: identity.split('#')[0], head, base, title: task.title,
    taskId: task.id, taskKey: task.externalId ?? task.id, mergeable: null, reviewers: [],
  } : null)
  if (!mine || !detail || !target) return <PrChip pr={pr} />
  return <button type="button" className="btn btn-sm" onClick={() => openPr(target)}>
    <PrGlyph pr={pr} />Открыть PR #{pr.index}
  </button>
}

function PrRow({ task, target, cwd, branch, known }: { task: Task; target: string; cwd: string | null; branch: string | null; known: Task['pr'] }) {
  const pr = usePr(known ? null : cwd)
  const live = pr && typeof pr === 'object' && !('error' in pr) && pr.base === target ? pr : null
  const shown = known ?? live
  return (
    <div className="port-row">
      <GitMerge aria-hidden />
      <span className="mono ellipsis" data-tip={`${branch ?? 'ветки нет'} → ${target}`}>{target}</span>
      <span className="grow" />
      {shown ? <TaskPrLink pr={shown} task={task} workspaceId={task.workspaceId} head={branch} base={target} /> : !cwd || !branch ? (
        <span className="muted">ветки ещё нет</span>
      ) : pr && typeof pr === 'object' && 'error' in pr ? (
        <span className="muted" title={pr.error}>Статус PR не подтверждён</span>
      ) : pr === undefined ? (
        <span className="muted">проверяем…</span>
      ) : (
        <button type="button" className="btn btn-sm" onClick={() => openDialog({ kind: 'pr', cwd, base: target })}>Создать PR в {target}</button>
      )}
    </div>
  )
}

/** A chat that names this task (its key or link) but is not bound to it: «Привязать» gives the task its agent. */
function UnboundChat({ task, taskKey: key }: { task: Task; taskKey: string }) {
  const bindOn = useFeature('bind-task')
  const chat = useStore((s) => s.sessions.find((x) => x.kind === 'chat' && !x.virtual && !x.archived && !x.taskId
    && (x.title.includes(key) || (!!task.externalUrl && x.title.includes(task.externalUrl)))))
  const [busy, setBusy] = useState(false)
  if (!bindOn || !chat) return null
  const bind = async () => {
    setBusy(true)
    const r = await tryApi<{ task: Task; session: Session }>('POST', `/sessions/${encodeURIComponent(chat.id)}/task`, { ref: key })
    setBusy(false)
    if (r) setState((s) => ({ tasks: upsert(s.tasks, r.task), sessions: upsertSession(s.sessions, r.session) }))
  }
  return (
    <div className="drawer-note">
      <span>Над задачей, похоже, работает чат «{chat.title}», но он к ней не привязан.</span>
      <button type="button" className="btn btn-sm" onClick={() => openSession(chat.id)}>Открыть</button>
      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void bind()}>{busy ? 'Привязываю…' : 'Привязать'}</button>
    </div>
  )
}
