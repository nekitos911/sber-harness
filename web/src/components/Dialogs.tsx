import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { bindingTaskKey } from '../../../server/task-intent.js'
import { Folder, FolderOpen, FolderPlus, Folders, GitBranch } from 'lucide-react'
import { api, errorText, qs, tryApi } from '../api'
import { closeDialog, getState, setDraft, showPanel, openWorktree, panelChatId, setState, toast, upsert, useFeature, useStore, type DialogRequest } from '../store'
import { adoptSession, sessionActionKey } from '../lib/actions'
import { failedProjectStep, projectActions, readProjectForm, saveProjectForm, type ProjectForm } from '../lib/projectStart'
import { loadWorktrees } from '../ws'
import { basename, isAbsolutePath, normPath } from '../lib/format'
import { loadDraft, saveDraft } from '../lib/draft'
import type { GitSuggest, Session, Task, Workspace, Worktree } from '../types'
import { Modal } from './ui/Dialog'
import { CleanupDialog, DeleteWorktreeDialog, WorktreeInfoDialog } from './WorktreeMenu'
import { Button, Checkbox, Chip, Disclosure, Segmented, Select } from './ui'
import { BranchRefPicker } from './pickers/BranchRefPicker'
import { ModelPicker } from './pickers/ModelPicker'
import '../styles/chat-setup.css'
import { approvalOption } from './AgentModes'
import { modeHint, useSettings } from '../lib/agents'
import { pendingDeps, taskKey } from '../lib/tasks'
import { loadPr } from '../lib/pr'
import { FolderPicker } from './FolderPicker'
import { RecoveryDialog } from './RecoveryDialog'
import { archiveSession, deleteSession, deletionPreview, isLive } from '../lib/sessionActions'
import { runAction, useActionJob } from '../lib/jobs'
import { Markdown } from './Markdown'
import { useWhere as useStartWhere } from './board/Rework'
import { GenerateButton, GenerateStatus, useGenerate } from './GenerateMessage'
import { currentVia, gitAction, gitActionKey } from '../lib/agentGit'

export function Dialogs() {
  const d = useStore((s) => s.dialog)
  if (!d) return null
  return <DialogSwitch key={JSON.stringify(d)} d={d} />
}

function DialogSwitch({ d }: { d: DialogRequest }) {
  switch (d.kind) {
    case 'workspace': return <WorkspaceDialog from={d.from} stay={d.stay} />
    case 'chat': return <ChatDialog workspaceId={d.workspaceId} cwd={d.cwd} />
    case 'terminal': return <TerminalDialog workspaceId={d.workspaceId} cwd={d.cwd} />
    case 'worktree': return <WorktreeDialog workspaceId={d.workspaceId} />
    case 'pr': return <PrDialog cwd={d.cwd} base={d.base} />
    case 'start': return <StartDialog taskId={d.taskId} />
    case 'wt-delete': return <DeleteWorktreeDialog workspaceId={d.workspaceId} path={d.path} />
    case 'wt-info': return <WorktreeInfoDialog workspaceId={d.workspaceId} path={d.path} />
    case 'wt-cleanup': return <CleanupDialog workspaceId={d.workspaceId} />
    case 'recovery': return <RecoveryDialog />
    case 'session-delete': return <SessionDeleteDialog key={d.id} id={d.id} />
    case 'confirm': return <ConfirmDialog request={d} />
    case 'session-archive': return <SessionArchiveDialog id={d.id} />
    case 'session-perms': return <SessionPermsDialog id={d.id} />
    case 'bind-task': return <BindTaskDialog id={d.id} />
    case 'folder-chat': return <ChatDialog startInFolder />
  }
}

/** Submit state of a dialog; the job id goes with the request so the server's steps show on the button. */
function useBusy(key?: string, label = 'Выполняем действие') {
  const local = useId()
  const actionKey = key ?? local
  const job = useActionJob(actionKey)
  const [error, setError] = useState<string | null>(null)
  const run = (fn: (jobId: string) => Promise<unknown>) => {
    setError(null)
    return runAction(actionKey, label, fn, { inline: true, confirmOutcome: !!key, onError: setError })
  }
  return [!!job && !job.error, run, job?.step, job?.error ?? error, !!job?.error] as const
}

function ConfirmDialog({ request: d }: { request: Extract<DialogRequest, { kind: 'confirm' }> }) {
  const [busy, run, step, error] = useBusy()
  return <Modal title={d.title} submitLabel={d.ok} danger={d.danger} busy={busy} progress={step} lockWhileBusy
    onClose={closeDialog} onSubmit={() => {
      if (!d.wait) { closeDialog(); d.onConfirm(); return }
      return run(async () => { if (await d.onConfirm()) closeDialog() })
    }}>
    <p>{d.text}</p>
    {error && <p className="field-error" role="alert">{error}</p>}
  </Modal>
}

// ---------- workspace ----------

function WorkspaceDialog({ from, stay }: { from?: string; stay?: boolean }) {
  const projectsRoot = useStore((s) => s.workspaces.find((w) => w.kind === 'root')?.path)
  const defaultParent = useStore((s) => s.defaultProjectsDir) || projectsRoot || ''
  const offline = useStore((s) => s.conn === 'closed')
  const createOn = useFeature('workspace-create')
  const firstChat = useFeature('workspace-first-chat')
  const [project, setProject] = useState(readProjectForm)
  const { parent: parentInput, name: newName, initGit, attempt } = project
  const [mode, setSrc] = useState<'folder' | 'git' | 'new'>(firstChat && attempt ? 'new' : 'folder')
  const src = mode === 'new' && !createOn ? 'folder' : mode
  function editProject(change: Partial<ProjectForm>) {
    const next = { ...project, ...change }
    setProject(next)
    if (firstChat) saveProjectForm(next)
  }
  const setParent = (value: string) => editProject({ parent: value })
  const [path, setPath] = useState('')
  const [folderName, setFolderName] = useState('')
  const [url, setUrl] = useState('')
  const [destInput, setDest] = useState<string | null>(null)
  const dest = destInput ?? defaultParent
  const [cloneName, setCloneName] = useState('')
  const [picking, setPicking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, run, step] = useBusy()
  const pathId = useId()
  const browse = useRef<HTMLButtonElement>(null)
  const pathInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const el = pathInput.current
    if (el && document.activeElement !== el) el.scrollLeft = el.scrollWidth
  }, [src, parentInput, destInput, path, defaultParent])
  const parent = parentInput ?? defaultParent
  const destination = src === 'new' ? parent : src === 'git' ? dest : path
  const target = isAbsolutePath(destination) ? destination.trim() : from || defaultParent
  const validFolder = isAbsolutePath(path)
  const validName = !!newName.trim() && !/[<>:"/\\|?*\x00-\x1f]/.test(newName.trim()) && !/[.]$/.test(newName.trim()) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(newName.trim())
  const validClone = !!url.trim() && !url.trim().startsWith('-') && isAbsolutePath(dest)
  const validNew = createOn && validName && isAbsolutePath(parent)
  const action = src === 'new' ? firstChat && attempt ? projectActions[attempt.step] : 'Создать проект'
    : src === 'git' ? 'Клонировать проект' : 'Добавить папку'

  async function startProject() {
    const requestId = attempt?.requestId ?? crypto.randomUUID()
    const location = parent.trim()
    const pending = { requestId, step: attempt?.step ?? 'check' as const }
    editProject({ parent: location, attempt: pending })
    try {
      const { workspace, session } = await api<{ workspace: Workspace; session: Session }>('POST', '/workspaces/start',
        { requestId, parent: location, name: newName.trim(), initGit })
      setState(s => ({ workspaces: upsert(s.workspaces, workspace) }))
      const existing = getState().drafts[session.id]
      if (project.draft && existing && existing !== project.draft) {
        setError('В чате уже есть другой черновик. Скопируйте этот текст и очистите поле, чтобы открыть чат.')
        editProject({ parent: location, attempt: { requestId, step: 'chat' } })
        return
      }
      if (project.draft && !existing) setDraft(session.id, project.draft)
      saveProjectForm(null)
      closeDialog()
      adoptSession(session)
    } catch (e) {
      const step = failedProjectStep(e) ?? attempt?.step
      editProject({ parent: location, attempt: step ? { requestId, step } : undefined })
      setError(errorText(e))
    }
  }

  function finishPick(selected?: string) {
    if (selected) {
      if (src === 'new') setParent(selected)
      else if (src === 'git') setDest(selected)
      else setPath(selected)
      setError(null)
    }
    setPicking(false)
    requestAnimationFrame(() => browse.current?.focus())
  }

  function folderField(label: string, value: string, setValue: (text: string) => void, placeholder: string) {
    return <div className="field">
      <label htmlFor={pathId}>{label}</label>
      <div className="workspace-path">
        <input ref={pathInput} id={pathId} className="input mono" data-initial-focus={src === 'folder' || undefined}
          placeholder={placeholder} value={value} title={value} aria-invalid={!!value && !isAbsolutePath(value)} onChange={(e) => setValue(e.target.value)} />
        <Button ref={browse} busy={picking} icon={<FolderPlus aria-hidden />} onClick={() => setPicking(true)}>Выбрать…</Button>
      </div>
      {value && !isAbsolutePath(value) && <span className="field-error">Введите абсолютный путь.</span>}
    </div>
  }

  return <>
    <Modal title="Добавить проект" submitLabel={action} busy={busy} progress={step} lockWhileBusy
      disabled={offline || picking || !(src === 'new' ? validNew : src === 'git' ? validClone : validFolder)}
      onClose={closeDialog}
      onSubmit={() => run(async () => {
        setError(null)
        if (src === 'new' && firstChat) return startProject()
        try {
          const ws = src === 'new'
            ? await api<Workspace>('POST', '/workspaces/create', { parent: parent.trim() || undefined, name: newName.trim(), initGit })
            : src === 'git'
              ? await api<Workspace>('POST', '/workspaces/clone', { url: url.trim(), dest: dest.trim() || undefined, name: cloneName.trim() || undefined })
              : await api<Workspace>('POST', '/workspaces', { path: path.trim(), name: folderName.trim() || undefined })
          setState((s) => ({ workspaces: s.workspaces.some((w) => w.id === ws.id) ? s.workspaces : [...s.workspaces, ws] }))
          if (!stay) openWorktree(ws.path)
          toast(`Проект «${ws.name}» ${src === 'new' ? 'создан' : 'добавлен'}`, 'ok')
          closeDialog()
        } catch (e) { setError(errorText(e)) }
      })}
    >
      <fieldset className="workspace-form" disabled={busy || picking} onChange={() => error && setError(null)}>
        <Segmented label="Способ добавления проекта" value={src} onChange={(mode) => { setSrc(mode); setError(null) }}
          options={[
            { value: 'folder', label: 'Открыть папку' },
            ...(createOn ? [{ value: 'new' as const, label: 'Новый проект' }] : []),
            { value: 'git', label: 'Клонировать' },
          ]} />
        <div className="workspace-fields" key={src} data-start={src === 'new' && firstChat || undefined}>
          {src === 'new' ? <>
            {firstChat && attempt ? <div className="project-start-status">
              <strong>{attempt.step === 'check' ? 'Проверим, что уже создано' : 'Папка создана'}</strong>
              <span className="mono">{parent.replace(/[\\/]$/, '') + (parent.includes('\\') ? '\\' : '/') + newName.trim()}</span>
              <Button variant="ghost" size="sm" onClick={() => { editProject({ attempt: undefined }); setError(null) }}>Другой проект</Button>
            </div> : <>
              <label className="field">
                <span>Имя проекта</span>
                <input className="input" autoFocus placeholder="Например, inventory-service" value={newName} onChange={e => editProject({ name: e.target.value })} />
                {newName.trim() && !validName && <span className="field-error">Введите имя новой папки без недопустимых символов.</span>}
              </label>
              {folderField('Родительская папка', parent, setParent, 'Абсолютный путь')}
              <Checkbox checked={initGit} onChange={value => editProject({ initGit: value })}>Создать репозиторий Git</Checkbox>
            </>}
            {firstChat && <label className="field">
              <span>Черновик первого сообщения</span>
              <textarea className="input" rows={2} placeholder="Откроется в чате без отправки" value={project.draft}
                onChange={e => editProject({ draft: e.target.value })} />
            </label>}
          </> : src === 'git' ? <>
            <label className="field">
              <span>URL репозитория</span>
              <input className="input mono" data-initial-focus aria-label="URL репозитория" placeholder="https://git.example/team/repo.git" value={url} onChange={(e) => setUrl(e.target.value)} />
            </label>
            {folderField('Родительская папка', dest, setDest, 'Абсолютный путь')}
            <label className="field"><span>Название в списке</span>
              <input className="input" placeholder="По имени репозитория" value={cloneName} onChange={(e) => setCloneName(e.target.value)} />
            </label>
          </> : <>
            {folderField('Папка проекта', path, setPath, 'Абсолютный путь')}
            <label className="field"><span>Название в списке</span>
              <input className="input" placeholder={path ? basename(path) : 'По имени папки'} value={folderName} onChange={(e) => setFolderName(e.target.value)} />
            </label>
            <p className="field-hint">Можно открыть обычную папку или репозиторий Git.</p>
          </>}
          {offline && <p className="field-hint" role="status">Нет связи с сервером. Введённые данные сохранены в форме.</p>}
          {error && <p className="field-error" role="alert">{error}</p>}
        </div>
      </fieldset>
    </Modal>
    {picking && <FolderPicker title={src === 'folder' ? 'Папка проекта' : 'Папка назначения'}
      initial={target} onClose={() => finishPick()} onPick={finishPick} />}
  </>
}

// ---------- where: project + worktree ----------

interface Where { workspaceId: string; cwd: string }

function useLocations(projectsOnly = false) {
  const all = useStore(s => s.workspaces)
  return useMemo(() => all.filter(w => w.kind !== 'root' && (!projectsOnly || w.kind !== 'folder')), [all, projectsOnly])
}

function useWhere(init: Partial<Where>, projectsOnly = false): [Where, (w: Where) => void] {
  const workspaces = useLocations(projectsOnly)
  const given = workspaces.find((w) => w.id === init.workspaceId)
  const first = given ?? workspaces[0]
  return useState<Where>({ workspaceId: first?.id ?? '', cwd: (given && init.cwd) || first?.path || '' })
}

function WhereFields({ value, onChange, projectsOnly }: { value: Where; onChange: (w: Where) => void; projectsOnly?: boolean }) {
  const workspaces = useLocations(projectsOnly)
  const worktrees = useStore((s) => s.worktrees[value.workspaceId])
  const ws = workspaces.find((w) => w.id === value.workspaceId)

  // asked again each time: worktrees made since the list was loaded (by agents too) must be there
  useEffect(() => {
    if (ws?.isGit) void loadWorktrees(ws.id)
  }, [ws?.id, ws?.isGit])

  if (!workspaces.length) return <p className="field-hint">Сначала добавьте проект (кнопка с папкой в боковой панели).</p>

  const options: Worktree[] = worktrees?.length ? [...worktrees] : ws ? [{ path: ws.path, branch: null, head: '', main: true }] : []
  if (value.cwd && !options.some((o) => o.path === value.cwd)) options.push({ path: value.cwd, branch: null, head: '', main: false })

  return (
    <div className="dialog-grid">
      <label className="field">
        <span>Проект</span>
        <Select
          label="Проект"
          size="lg"
          value={value.workspaceId}
          onChange={(id) => onChange({ workspaceId: id, cwd: workspaces.find((w) => w.id === id)?.path ?? '' })}
          options={workspaces.map((w) => ({ value: w.id, label: w.name, hint: w.path }))}
        />
      </label>
      <label className="field">
        <span>Рабочая копия</span>
        <Select
          label="Рабочая копия"
          size="lg"
          value={value.cwd}
          onChange={(cwd) => onChange({ ...value, cwd })}
          options={options.map((o) => ({ value: o.path, label: o.branch ?? basename(o.path), hint: o.main ? 'основная копия' : o.path }))}
        />
      </label>
    </div>
  )
}

// ---------- chat ----------

type Place = 'root' | 'project' | 'folder'

function ChatDialog(init: Partial<Where> & { startInFolder?: boolean }) {
  const agents = useStore((s) => s.agents)
  const enabled = useMemo(() => agents.filter((a) => a.enabled), [agents])
  const rootWs = useStore((s) => s.workspaces.find((w) => w.kind === 'root'))
  const foldersOn = useFeature('folders')
  const dirsOn = useFeature('include-dirs')
  const [where, setWhere] = useWhere(init, foldersOn)
  const hasProject = !!where.workspaceId
  const requested = useStore(s => s.workspaces.find(w => w.id === init.workspaceId))
  // The starting directory is only a browsing hint. A folder needs explicit selection.
  const initialDir = useStore(s => {
    const id = panelChatId(s)
    const chatDir = id && s.sessions.find(session => session.id === id)?.cwd
    return chatDir || init.cwd || (s.view.kind === 'wt' && s.view.cwd)
      || requested?.path || rootWs?.path || s.defaultProjectsDir || null
  })
  const [place, setPlace] = useState<Place>(() => {
    if (foldersOn && (init.startInFolder || requested?.kind === 'folder')) return 'folder'
    if (rootWs && (!hasProject || (!init.cwd && !init.workspaceId) || init.workspaceId === rootWs.id
      || (init.cwd && normPath(init.cwd) === normPath(rootWs.path)))) return 'root'
    return hasProject || !foldersOn ? 'project' : 'folder'
  })
  const [folder, setFolder] = useState<string | null>(null)
  const [picking, setPicking] = useState<'folder' | 'dir' | null>(null)
  const [dirs, setDirs] = useState<string[]>([])
  const target: { cwd: string; workspaceId?: string } | null =
    place === 'root' ? (rootWs ? { cwd: rootWs.path, workspaceId: rootWs.id } : null)
      : place === 'folder' ? (folder ? { cwd: folder } : null)
        : where.cwd ? { cwd: where.cwd, workspaceId: where.workspaceId || undefined } : null
  const defaultAgent = useStore((s) => s.defaultAgent)
  const [agentId, setAgentId] = useState((enabled.find((a) => a.id === defaultAgent) ?? enabled[0])?.id ?? '')
  const agent = enabled.find((a) => a.id === agentId)
  const [mode, setMode] = useState(agent?.approvalMode ?? '')
  const [model, setModel] = useState<string | null>(null)
  const [role, setRole] = useState<'solo' | 'coordinator'>('solo')
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [busy, run, step, error, unconfirmed] = useBusy(sessionActionKey('chat', { cwd: target?.cwd }), 'Создаём чат')

  const extraDirs = dirs.filter(d => !target || normPath(d) !== normPath(target.cwd))
  const hint = modeHint(mode, agent?.approvalModeLabels)
  return (
    <Modal
      title="Новый чат с настройками"
      submitLabel={prompt.trim() ? 'Отправить' : 'Создать чат'}
      busy={busy}
      progress={step || (busy ? "Создаём чат…" : undefined)}
      lockWhileBusy
      disabled={unconfirmed || !agent || !target || !!picking}
      wide
      onClose={closeDialog}
      onSubmit={() => run(async (jobId) => {
        if (!target || picking) return
        let ws = target.workspaceId
        if (place === 'folder') { // a folder outside the projects: registered first, like «Новый чат в папке…»
          const created = await api<Workspace>('POST', '/workspaces', { path: target.cwd, kind: 'folder' })
          if (!created) return
          ws = created.id
        }
        const s = await api<Session>('POST', '/sessions', {
          kind: 'chat', agent: agentId, model: model ?? undefined, cwd: target.cwd, workspaceId: ws,
          title: title.trim() || undefined, prompt: prompt.trim() || undefined, role, approvalMode: mode || undefined,
          includeDirs: dirsOn && extraDirs.length ? extraDirs : undefined,
        }, { jobId })
        if (!s) return
        closeDialog()
        adoptSession(s)
      })}
    >
      <fieldset className="chat-setup" disabled={busy}>
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="chat-location-choice">
          {(rootWs || foldersOn) && <Segmented label="Рабочая папка" size="md" value={place} onChange={setPlace}
            options={[
              ...(rootWs ? [{ value: 'root' as const, label: <><Folders aria-hidden />Общая папка</> }] : []),
              ...(hasProject ? [{ value: 'project' as const, label: <><GitBranch aria-hidden />Проект</> }] : []),
              ...(foldersOn ? [{ value: 'folder' as const, label: <><Folder aria-hidden />Папка</> }] : []),
            ]} />}
          <div className="chat-location-fields">
            {place === 'root' && <p>Агент видит все проекты в общей папке. Для работы здесь Git не нужен.</p>}
            {place === 'project' && <WhereFields projectsOnly={foldersOn} value={where} onChange={setWhere} />}
            {place === 'folder' && <div className="chat-folder-choice">
              <p>Агент начнёт работу в выбранной папке. Git не нужен.</p>
              <Button icon={<FolderOpen />} data-initial-focus={!folder || undefined} onClick={() => setPicking('folder')}>
                {folder ? 'Сменить папку' : 'Выбрать папку'}
              </Button>
            </div>}
            {target && <div className="chat-location-path mono" tabIndex={0} data-tip={target.cwd}>{target.cwd}</div>}
          </div>
          {dirsOn && <div className="chat-extra-folders">
            <Button size="sm" variant="ghost" icon={<FolderPlus />} onClick={() => setPicking('dir')}
              tip="Дать агенту доступ ещё к одной папке">Добавить папку</Button>
            {extraDirs.map(d => <Chip key={d} tip={d} onRemove={() => setDirs(dirs.filter(x => x !== d))} removeLabel={`Убрать ${d}`}>
              <span className="ellipsis">{basename(d) || d}</span>
            </Chip>)}
          </div>}
        </div>
        {picking && <FolderPicker
          title={picking === 'folder' ? 'Рабочая папка' : 'Дополнительная папка'}
          initial={(picking === 'folder' ? folder : target?.cwd) || initialDir}
          onClose={() => setPicking(null)}
          onPick={path => {
            if (picking === 'folder') setFolder(path)
            else if (!dirs.some(d => normPath(d) === normPath(path)) && (!target || normPath(target.cwd) !== normPath(path))) {
              setDirs([...dirs, path])
            } else toast('Эта папка уже доступна агенту')
            setPicking(null)
          }}
        />}

        <div className="chat-setup-composer">
          <textarea rows={4} data-initial-focus aria-label="Первое сообщение" placeholder="Что нужно сделать?"
            value={prompt} onChange={e => setPrompt(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                e.preventDefault()
                e.currentTarget.form?.requestSubmit()
              }
            }} />
          <div className="chat-setup-controls">
            <div className="field">
              <span>Агент</span>
              <Select label="Агент" value={agentId} disabled={!enabled.length}
                onChange={id => {
                  setAgentId(id)
                  setModel(null)
                  setMode(enabled.find(a => a.id === id)?.approvalMode ?? '')
                }}
                options={enabled.map(a => ({ value: a.id, label: a.label, hint: a.id === defaultAgent ? 'По умолчанию' : undefined }))}
              />
            </div>
            {agent && <div className="field">
              <span>Модель</span>
              <ModelPicker key={agentId} agentId={agentId} variant="field" label="Модель" emptyText="По умолчанию"
                value={model} onChange={setModel} disabled={busy} />
            </div>}
            {!!agent?.approvalModes.length && <div className="field">
              <span>Режим</span>
              <Select label="Режим подтверждений" compactHints value={mode} description={hint} placeholder="По умолчанию"
                onChange={setMode} options={agent.approvalModes.map(m => approvalOption(m, agent.approvalModeLabels))} />
            </div>}
          </div>
          {hint && <p className="chat-setup-hint">{hint}</p>}
          {!enabled.length && <p className="field-error">Включите агента в настройках.</p>}
        </div>
        <Disclosure className="chat-setup-more" summary={role === 'coordinator' ? 'Координатор и название чата' : 'Роль и название чата'}>
          <div className="dialog-grid">
            <div className="field">
              <span>Роль</span>
              <Segmented label="Роль" value={role} onChange={setRole}
                options={[{ value: 'solo', label: 'Один агент' }, { value: 'coordinator', label: 'Координатор' }]} />
            </div>
            <label className="field">
              <span>Название чата</span>
              <input className="input" placeholder="По первому сообщению" value={title} onChange={e => setTitle(e.target.value)} />
            </label>
          </div>
          {role === 'coordinator' && <p className="chat-setup-hint">Координатор распределяет задачи между агентами. У каждого будет свой чат.</p>}
        </Disclosure>
      </fieldset>
    </Modal>
  )
}

// ---------- terminal ----------

function TerminalDialog(init: Partial<Where>) {
  const agents = useStore((s) => s.agents)
  const shell = useStore((s) => s.shell)
  const profiles = useStore(s => s.shellProfiles)
  const [where, setWhere] = useWhere(init)
  const [program, setProgram] = useState('shell')
  const [command, setCommand] = useState('')
  const [title, setTitle] = useState('')
  const [busy, run, step, error, unconfirmed] = useBusy(sessionActionKey('terminal', where), 'Открываем терминал')

  return (
    <Modal
      title="Новый терминал"
      submitLabel="Открыть"
      busy={busy}
      progress={step || (busy ? "Открываем терминал…" : undefined)}
      lockWhileBusy
      disabled={unconfirmed || !where.cwd}
      onClose={closeDialog}
      onSubmit={() => run(async (jobId) => {
        const s = await api<Session>('POST', '/sessions', {
          kind: 'terminal', agent: program.startsWith('shell:') ? 'shell' : program,
          shellProfile: program.startsWith('shell:') ? program.slice(6) : undefined, cwd: where.cwd, workspaceId: where.workspaceId || undefined,
          title: title.trim() || undefined, command: command.trim() || undefined,
        }, { jobId })
        if (!s) return
        closeDialog()
        adoptSession(s)
      })}
    >
      <fieldset className="dialog-fields" disabled={busy}>
      {error && <p className="field-error" role="alert">{error}</p>}
      <WhereFields value={where} onChange={setWhere} />
      <label className="field">
        <span>Программа</span>
        <Select
          label="Программа"
          size="lg"
          value={program}
          onChange={setProgram}
          options={[
            { value: 'shell', label: 'По умолчанию', hint: shell || undefined },
            ...profiles.map(p => ({ value: 'shell:' + p.id, label: p.label })),
            ...agents.filter((a) => a.enabled).map((a) => ({ value: a.id, label: a.label, hint: 'интерактивный режим CLI' })),
          ]}
        />
      </label>
      <label className="field">
        <span>Команда при запуске</span>
        <input className="input mono" placeholder={program.startsWith('shell') ? 'например, npm run dev' : 'по умолчанию: CLI агента'} value={command} onChange={(e) => setCommand(e.target.value)} />
      </label>
      <label className="field">
        <span>Название</span>
        <input className="input" placeholder="Терминал" value={title} onChange={(e) => setTitle(e.target.value)} />
      </label>
      </fieldset>
    </Modal>
  )
}

// ---------- worktree ----------

function WorktreeDialog({ workspaceId }: { workspaceId?: string }) {
  const workspaces = useStore((s) => s.workspaces)
  const git = useMemo(() => workspaces.filter((w) => w.isGit), [workspaces])
  const [repo, setRepo] = useState(workspaceId ?? git[0]?.id ?? '')
  const [name, setName] = useState('')
  const [base, setBase] = useState('')
  const [busy, run, step, error, unconfirmed] = useBusy(`worktree:${repo}:${name.trim()}`, 'Создаём рабочее дерево')
  return (
    <Modal
      title="Новое рабочее дерево"
      submitLabel="Создать"
      busy={busy}
      progress={step || (busy ? "Создаём рабочее дерево…" : undefined)}
      lockWhileBusy
      disabled={unconfirmed || !name.trim() || !repo}
      onClose={closeDialog}
      onSubmit={() => run(async (jobId) => {
        const wt = await api<Worktree>('POST', `/workspaces/${encodeURIComponent(repo)}/worktrees`, { name: name.trim(), base: base.trim() || undefined }, { jobId })
        if (!wt) return
        await loadWorktrees(repo)
        openWorktree(wt.path)
        toast(`Рабочее дерево ${wt.branch ?? name} создано`, 'ok')
        closeDialog()
      })}
    >
      <fieldset className="dialog-fields" disabled={busy}>
      {error && <p className="field-error" role="alert">{error}</p>}
      {!git.length && <span className="field-error">Нет git-репозиториев. Сначала добавьте проект.</span>}
      <label className="field">
        <span>Проект</span>
        <Select label="Репозиторий" size="lg" value={repo} onChange={(id) => { setRepo(id); setBase('') }} options={git.map((w) => ({ value: w.id, label: w.name, hint: w.path }))} />
      </label>
      <label className="field">
        <span>Ветка рабочего дерева</span>
        <input className="input mono" autoFocus placeholder="feature/JIRA-1234" value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <div className="field">
        <span>База новой ветки</span>
        <BranchRefPicker key={repo} cwd={git.find((w) => w.id === repo)?.path} label="Базовая ветка" value={base} onChange={setBase} worktree />
      </div>
      </fieldset>
    </Modal>
  )
}

// ---------- take a task into work ----------

function StartDialog({ taskId }: { taskId: string }) {
  const task = useStore((s) => s.tasks.find((t) => t.id === taskId))
  return task ? <StartForm task={task} /> : null
}

function StartForm({ task }: { task: Task }) {
  const agents = useStore((s) => s.agents)
  const defaultAgent = useStore((s) => s.defaultAgent)
  const enabled = useMemo(() => agents.filter((a) => a.enabled), [agents])
  const [agent, setAgent] = useState((enabled.find((a) => a.id === defaultAgent) ?? enabled[0])?.id ?? '')
  const [notes, setNotes] = useState('')
  const [busy, run, step, error, unconfirmed] = useBusy(`start:${task.id}`, 'Запускаем задачу')
  const tasks = useStore((s) => s.tasks)
  const workspaces = useStore((s) => s.workspaces)
  const settings = useSettings()
  const where = useStartWhere(task) // «Где»: the projects folder (the agent picks repositories) or one repository

  // What «Запустить» will do, said before the click.
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const key = taskKey(task, byId)
  const kids = tasks.filter((t) => t.parentId === task.id)
  const waiting = pendingDeps(task, byId)
  const needsRepo = !kids.length && !where.body
  const branch = (settings?.git.branchTemplate || 'feature/{key}').replaceAll('{key}', key)
  const agentLabel = enabled.find((a) => a.id === agent)?.label ?? agent
  const kidRepos = [...new Set(kids.map((k) => workspaces.find((w) => w.id === k.workspaceId)?.name).filter(Boolean))]
  const gitOnly = kids.every(k => workspaces.some(w => w.id === k.workspaceId && w.isGit && !w.kind))

  return (
    <Modal
      title={`Взять в работу ${task.externalId ?? task.id}`}
      submitLabel={kids.length ? 'Запустить координатора' : 'Запустить'}
      busy={busy}
      progress={step || (busy ? "Запускаем задачу…" : undefined)}
      lockWhileBusy
      disabled={unconfirmed || !agent || waiting.length > 0 || needsRepo}
      onClose={closeDialog}
      onSubmit={() => run(async (jobId) => {
        const s = await api<Session & { jumped?: boolean }>('POST', `/tasks/${encodeURIComponent(task.id)}/start`, { agent, notes: notes.trim() || undefined, ...(kids.length ? {} : where.body) }, { jobId })
        if (!s) return
        closeDialog()
        if (s.jumped) toast('Задача уже в работе: открыта её текущая сессия')
        adoptSession(s)
      })}
    >
      <fieldset className="dialog-fields" disabled={busy}>
      {error && <p className="field-error" role="alert">{error}</p>}
      <p className="muted" style={{ marginTop: -6 }}>{task.title}</p>
      <div className="start-plan" data-blocked={waiting.length > 0 || needsRepo || undefined}>
        {waiting.length > 0 ? (
          <span>Ждёт: {waiting.join(', ')}. Сначала закончите зависимости.</span>
        ) : kids.length ? (
          <span>Координатор распределит {kids.length} {kids.length === 1 ? 'подзадачу' : kids.length < 5 ? 'подзадачи' : 'подзадач'} по проектам{kidRepos.length ? <> ({kidRepos.join(', ')})</> : null}.
            {gitOnly && <> Для каждой подзадачи будет отдельное рабочее дерево на ветке <span className="mono">{branch}</span>.</>}</span>
        ) : needsRepo ? (
          <span>Выберите, где работать.</span>
        ) : (
          <span>Агент {agentLabel}</span>
        )}
      </div>
      {!kids.length && where.field}
      <label className="field">
        <span>Заметки</span>
        <textarea className="textarea" rows={3} autoFocus placeholder="Необязательно: уточнения к задаче, которые получит агент" value={notes} onChange={(e) => setNotes(e.target.value)} />
      </label>
      {enabled.length > 1 && (
        <Disclosure className="dialog-more" summary={<span>Ещё: другой агент</span>}>
          <label className="field">
            <span>Агент</span>
            <Select label="Агент" size="lg" value={agent} onChange={setAgent} options={enabled.map((a) => ({ value: a.id, label: a.label, hint: a.id === defaultAgent ? 'по умолчанию' : undefined }))} />
          </label>
        </Disclosure>
      )}
      </fieldset>
    </Modal>
  )
}

// ---------- pull request ----------

// sourcecontrol limits are bytes of UTF-8, not characters: a Cyrillic letter takes two.
const PR_TITLE_BYTES = 100
const PR_BODY_BYTES = 512
const utf8 = new TextEncoder()
const bytes = (s: string) => utf8.encode(s).length

function ByteCount({ value, limit }: { value: string; limit: number }) {
  const n = bytes(value)
  return <span className="byte-count num" data-over={n > limit || undefined} aria-live="polite">{n}/{limit} байт</span>
}

function PrDialog({ cwd, base: initBase }: { cwd: string; base?: string }) {
  const tasks = useStore((s) => s.tasks)
  const draftKey = `pr:${normPath(cwd)}|${initBase ?? ''}`
  const [saved] = useState(() => loadDraft<{ title: string; body: string; base: string }>(draftKey)) // typed before closing or a reload
  const [suggest, setSuggest] = useState<GitSuggest | null>(null)
  const [title, setTitle] = useState(saved?.title ?? '')
  const [body, setBody] = useState(saved?.body ?? '')
  const [base, setBase] = useState(saved?.base || initBase || '')
  // Only typed text is a draft; the prefill is fetched again next time.
  const edit = (next: { title?: string; body?: string; base?: string }) => {
    if (next.title !== undefined || next.body !== undefined) { typed.current = true; if (gen.running) gen.cancel() }
    const d = { title, body, base, ...next }
    setTitle(d.title)
    setBody(d.body)
    setBase(d.base)
    saveDraft(draftKey, d)
  }
  const [preview, setPreview] = useState(false)
  const [busy, run, step] = useBusy()
  const operation = useActionJob(gitActionKey(cwd))
  const [error, setError] = useState<string | null>(null)
  // the agent writes title and description (feature git-generate): only on «✨» — no background run while the dialog sits open
  const gen = useGenerate(cwd, 'pr', base || null)
  const typed = useRef(!!saved)
  const generated = useRef(false)
  const [target, setTarget] = useState({ base: saved?.base || initBase || undefined })
  const [loadingTarget, setLoadingTarget] = useState(true)
  const [targetError, setTargetError] = useState('')
  const selectTarget = (value: string) => {
    if (value === base && !targetError) return
    if (gen.running) gen.cancel()
    setTarget({ base: value })
    setBase(value)
    saveDraft(draftKey, { title, body: body === suggest?.pr.body ? '' : body, base: value })
  }
  const generate = async () => {
    const r = await gen.run()
    if (!r || typed.current) return
    generated.current = true
    setTitle(r.title)
    setBody(r.body)
  }

  useEffect(() => {
    const request = new AbortController()
    setLoadingTarget(true)
    setTargetError('')
    api<GitSuggest>('GET', `/git/suggest${qs({ cwd, base: target.base })}`, undefined, { signal: request.signal }).then((s) => {
      if (request.signal.aborted) return
      setSuggest(s)
      // Prefill only what the user hasn't typed yet (and not over what the agent wrote).
      if (!generated.current) {
        setTitle((v) => !v || v === suggest?.pr.title ? s.pr.title : v)
        setBody((v) => !v || v === suggest?.pr.body ? s.pr.body : v)
      }
      setBase((v) => v || s.pr.base)
    }, (e) => { if (!request.signal.aborted) setTargetError(errorText(e)) })
      .finally(() => { if (!request.signal.aborted) setLoadingTarget(false) })
    return () => request.abort()
  }, [cwd, target])

  const targets = tasks.find((t) => t.id === suggest?.taskId)?.targets ?? []
  const sameBranch = !!suggest?.branch && suggest.branch === base.trim().replace(/^refs\/heads\//, '')
  const over = bytes(title.trim()) > PR_TITLE_BYTES || bytes(body) > PR_BODY_BYTES

  return (
    <Modal
      title="Создать пулл-реквест"
      submitLabel="Создать PR"
      busy={busy}
      progress={operation?.step || step || "Создаём PR…"}
      lockWhileBusy
      disabled={!!operation || !title.trim() || !base.trim() || sameBranch || over || loadingTarget || !!targetError || gen.running}
      wide
      onClose={closeDialog}
      onSubmit={() => run(async () => {
        setError(null)
        // through the agent (git.via «agent»): the dialog closes, the Changes panel follows the agent's turn
        const res = await gitAction<{ url: string; existing?: boolean }>(cwd, 'pr', { title: title.trim(), body, base: base.trim(), expectedHead: suggest?.head }, currentVia(), () => saveDraft(draftKey, null), setError)
        if (!res) return
        if (res === 'agent') { showPanel('changes'); closeDialog(); return }
        toast(res.existing ? 'PR уже открыт' : 'Pull request создан', res.existing ? 'info' : 'ok', res.url)
        saveDraft(draftKey, null)
        loadPr(cwd, true)
        closeDialog()
      })}
    >
      <fieldset className="dialog-fields" disabled={busy}>
      {(operation?.error || error) && <p className="field-error" role="alert">{operation?.error || error}</p>}
      <div className="pr-project" data-tip={cwd}><Folder aria-hidden /><span className="ellipsis">{basename(cwd) || cwd}</span></div>
      <div className="pr-branches">
        <div className="field">
          <span>Исходная ветка</span>
          <div className="pr-source" data-tip={suggest?.branch || undefined} data-tip-trunc>
            <GitBranch aria-hidden /><span className="ellipsis">{suggest?.branch || (loadingTarget ? 'Загрузка…' : '—')}</span>
          </div>
        </div>
        <div className="field">
          <span>Целевая ветка</span>
          <BranchRefPicker cwd={cwd} label="Целевая ветка PR" value={sameBranch ? '' : base} source={suggest?.branch}
            onChange={selectTarget} suggested={[initBase, ...targets].filter((t): t is string => !!t && t !== suggest?.branch)} />
        </div>
      </div>
      {sameBranch && <p className="field-hint" role="status">Выберите ветку, в которую нужно внести изменения.</p>}
      {targetError && <div className="row"><span className="field-error" role="alert">{targetError}</span>
        <button type="button" className="btn btn-sm" onClick={() => setTarget({ ...target })}>Повторить</button></div>}
      <label className="field">
        <span className="row" style={{ justifyContent: 'space-between' }}>
          <span className="row">Заголовок <GenerateButton g={gen} onClick={() => { typed.current = false; void generate() }} /></span>
          <ByteCount value={title.trim()} limit={PR_TITLE_BYTES} />
        </span>
        <input className="input" aria-invalid={bytes(title.trim()) > PR_TITLE_BYTES} value={title} disabled={gen.running} data-generating={gen.running || undefined} onChange={(e) => edit({ title: e.target.value })} placeholder={suggest ? '' : 'Загрузка…'} />
      </label>
      <GenerateStatus g={gen} onRetry={() => void generate()} />
      <div className="field">
        <span className="row" style={{ justifyContent: 'space-between' }}>
          <span id="pr-body-label">Описание <ByteCount value={body} limit={PR_BODY_BYTES} /></span>
          <Segmented size="sm" label="Режим описания" value={preview ? 'view' : 'edit'} onChange={(v) => setPreview(v === 'view')} options={[{ value: 'edit', label: 'Текст' }, { value: 'view', label: 'Просмотр' }]} />
        </span>
        {preview
          ? <div className="md-preview">{body.trim() ? <Markdown text={body} /> : <p className="muted">Пусто</p>}</div>
          : <textarea className="textarea" rows={6} aria-labelledby="pr-body-label" aria-invalid={bytes(body) > PR_BODY_BYTES} value={body} disabled={gen.running} data-generating={gen.running || undefined} onChange={(e) => edit({ body: e.target.value })} />}
      </div>
      </fieldset>
    </Modal>
  )
}

/** «Удалить «…»?» — the chat's history goes with it; a running agent is stopped first. */
function SessionDeleteDialog({ id }: { id: string }) {
  const s = useStore((st) => st.sessions.find((x) => x.id === id))
  const [busy, run, step, error] = useBusy()
  const [include, setInclude] = useState(true)
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof deletionPreview>>>()
  const [failure, setFailure] = useState('')
  const [attempt, setAttempt] = useState(0)
  const initial = useRef(s)
  useEffect(() => {
    let active = true
    setFailure('')
    if (initial.current) void deletionPreview(initial.current).then(
      result => { if (active) setPreview(result) },
      e => { if (active) setFailure(errorText(e)) },
    )
    return () => { active = false }
  }, [attempt])
  if (!s) return null
  const running = isLive(s)
  const count = preview?.children.length ?? 0
  const remaining = (preview?.remaining ?? 0) + (include ? 0 : count)
  const label = count && !include ? 'Удалить только этот чат' : 'Удалить'
  return (
    <Modal title={`Удалить «${s.title || s.id}»?`} submitLabel={running ? 'Остановить и ' + label.toLowerCase() : label}
      danger busy={busy} disabled={!preview || preview.sending} lockWhileBusy progress={step}
      onClose={closeDialog} onSubmit={() => run(async () => { if (preview && await deleteSession(s, preview, include)) closeDialog() })}>
      <p>История удалённых чатов исчезнет навсегда. {running ? 'Работающий агент будет остановлен.' : 'Чтобы сохранить историю, выберите «В архив» в меню чата.'}</p>
      {!preview && !failure && <p role="status">Проверяем состояние чата…</p>}
      {failure && <p role="alert">Не удалось проверить чат. {failure} <button type="button" className="btn btn-sm" onClick={() => setAttempt(n => n + 1)}>Повторить</button></p>}
      {!!preview?.queued && <p>Вместе с чатом удалятся сообщения в очереди ({preview.queued}).</p>}
      {preview?.sending ? <p role="alert">Приём сообщения не подтверждён. Проверьте исходящие сообщения в чате.</p>
        : preview?.localWork && <p>В чате остались черновики или незавершённые действия. После удаления они могут быть потеряны.</p>}
      {count > 0 && <Checkbox checked={include} disabled={busy} onChange={setInclude}>
        Удалить также завершённые чаты исполнителей ({count})
      </Checkbox>}
      {remaining > 0 && <p>Чатов с сохранённой историей — {remaining}. Завершённые могут перейти в архив, остальные останутся в списке.</p>}
      {!!preview?.kept && <p>Чаты с черновиками, вложениями или незавершёнными действиями останутся открытыми.</p>}
      {error && <p className="field-error" role="alert">{error}</p>}
    </Modal>
  )
}

/** Archiving a chat that still works: it is stopped first (PATCH archived + stop: true). */
function SessionArchiveDialog({ id }: { id: string }) {
  const s = useStore((st) => st.sessions.find((x) => x.id === id))
  const [busy, run, step] = useBusy()
  if (!s) return null
  return (
    <Modal title={`Убрать «${s.title || s.id}» в архив?`} submitLabel="Остановить и убрать в архив" busy={busy} lockWhileBusy progress={step}
      onClose={closeDialog} onSubmit={() => run(async () => { if (await archiveSession(s, true, { stop: true })) closeDialog() })}>
      <p>{s.turnClosing ? 'Агент заканчивает ход' : 'Агент сейчас работает'}, он будет остановлен. История чата сохранится.</p>
    </Modal>
  )
}

/** «Разрешения этого чата»: tool patterns allowed for this chat only (granted from permission cards); × removes one. */
function SessionPermsDialog({ id }: { id: string }) {
  const [savingDelegation, runDelegation] = useBusy()
  const s = useStore((st) => st.sessions.find((x) => x.id === id))
  if (!s) return null
  const list = s.allowedTools ?? []
  const remove = async (p: string) => {
    const saved = await tryApi<Session>('PATCH', `/sessions/${encodeURIComponent(id)}`, { allowedTools: list.filter((x) => x !== p) })
    if (saved) setState((st) => ({ sessions: upsert(st.sessions, saved) }))
  }
  return (
    <Modal title="Разрешения этого чата" submitLabel="Готово" cancelLabel={null} onClose={closeDialog} onSubmit={closeDialog}>
      {list.length ? (
        <div className="chips-row">{list.map((p) => <Chip key={p} mono onRemove={() => void remove(p)} removeLabel={`Убрать ${p}`}>{p}</Chip>)}</div>
      ) : <p className="muted">Для этого чата действуют общие разрешения агента.</p>}
      <p className="field-hint">{list.length ? 'Удаление разрешения действует сразу.' : 'Здесь появятся правила, которые вы разрешите для этого чата.'}</p>
      {!s.parentId && s.kind === 'chat' && !s.archived && <>
        <Checkbox checked={!!s.delegateReadApprovals} disabled={savingDelegation} onChange={(enabled) => void runDelegation(async () => {
          const saved = await tryApi<Session>('POST', `/sessions/${encodeURIComponent(id)}/approval-delegation`, { enabled })
          if (saved) setState((st) => ({ sessions: upsert(st.sessions, saved) }))
        })}>Поручить координатору разрешения на чтение</Checkbox>
        <p className="field-hint">Для исполнителей плана в режиме ACP. Координатор может разрешить одно чтение в рабочем дереве.</p>
      </>}
    </Modal>
  )
}

// ---------- bind a task to a chat ----------

/**
 * «Привязать задачу»: the chat worked from a sentence («поправь X в сервисе»), the tracker task comes now — its
 * worktrees and branch go to the task, and the commit then starts with the task key.
 */
function BindTaskDialog({ id }: { id: string }) {
  const [ref, setRef] = useState('')
  const [rename, setRename] = useState(true)
  const [busy, run] = useBusy()
  const settings = useSettings()
  const key = settings && bindingTaskKey(ref.trim(), settings.integrations?.tasks?.urlTemplate)
  return (
    <Modal
      title="Привязать задачу"
      submitLabel="Привязать"
      busy={busy} lockWhileBusy
      disabled={!key}
      onClose={closeDialog}
      onSubmit={() => run(async () => {
        const r = await tryApi<{ task: Task; renamed: string[]; worktrees: unknown[] }>('POST', `/sessions/${id}/task`, { ref: ref.trim(), rename })
        if (!r) return
        toast(`Задача ${r.task.externalId || r.task.id} привязана${r.worktrees.length ? ` · рабочих деревьев: ${r.worktrees.length}` : ''}${r.renamed.length ? ` · ветка: ${r.renamed.join(', ')}` : ''}`, 'ok')
        closeDialog()
      })}
    >
      <p className="muted">Чат работал без задачи. Укажите её: ветка и рабочие деревья, которые сделал агент, будут связаны с задачей, а коммит начнётся с её ключа: «{key ?? 'КЛЮЧ'} текст коммита».</p>
      <div className="field">
        <span>Задача</span>
        <input className="input" autoFocus aria-label="Ключ или ссылка на задачу" placeholder="PROJ-123 или ссылка на задачу" value={ref} onChange={(e) => setRef(e.target.value)} />
        {ref.trim() && !key && <span className="field-error">{settings ? 'Укажите один ключ или точную ссылку из настроенного трекера' : 'Загружаем настройки трекера…'}</span>}
      </div>
      <Checkbox checked={rename} onChange={setRename}>Переименовать ветку по правилу веток задач (feature/{key ?? 'КЛЮЧ'}), если она ещё не отправлена</Checkbox>
    </Modal>
  )
}
