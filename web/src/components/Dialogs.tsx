import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { FolderPlus } from 'lucide-react'
import { api, errorText, qs, tryApi } from '../api'
import { closeDialog, showPanel, openWorktree, setState, toast, upsert, useFeature, useStore, type DialogRequest } from '../store'
import { adoptSession, sessionActionKey, newChatInFolder } from '../lib/actions'
import { loadWorktrees } from '../ws'
import { basename, isAbsolutePath, normPath } from '../lib/format'
import { loadDraft, saveDraft } from '../lib/draft'
import type { GitSuggest, Session, Task, Workspace, Worktree } from '../types'
import { Modal } from './ui/Dialog'
import { CleanupDialog, DeleteWorktreeDialog, WorktreeInfoDialog } from './WorktreeMenu'
import { Button, Checkbox, Chip, Disclosure, Segmented, Select } from './ui'
import { BranchRefPicker } from './pickers/BranchRefPicker'
import { modeHint, modeShort, useSettings } from '../lib/agents'
import { pendingDeps, taskKey } from '../lib/tasks'
import { loadPr } from '../lib/pr'
import { FolderPicker } from './FolderPicker'
import { RecoveryDialog } from './RecoveryDialog'
import { archiveSession, deleteSession, isLive } from '../lib/sessionActions'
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
    case 'session-delete': return <SessionDeleteDialog id={d.id} />
    case 'confirm': return <ConfirmDialog request={d} />
    case 'session-archive': return <SessionArchiveDialog id={d.id} />
    case 'session-perms': return <SessionPermsDialog id={d.id} />
    case 'bind-task': return <BindTaskDialog id={d.id} />
    case 'folder-chat': return <FolderPicker title="Новый чат в папке" submitLabel="Начать чат здесь" onClose={closeDialog} onPick={(p) => { closeDialog(); void newChatInFolder(p) }} />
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
  const [mode, setSrc] = useState<'folder' | 'git' | 'new'>('folder')
  const src = mode === 'new' && !createOn ? 'folder' : mode
  const [parentInput, setParent] = useState<string | null>(null)
  const [newName, setNewName] = useState('')
  const [initGit, setInitGit] = useState(false)
  const [path, setPath] = useState('')
  const [folderName, setFolderName] = useState('')
  const [url, setUrl] = useState('')
  const [dest, setDest] = useState('')
  const [cloneName, setCloneName] = useState('')
  const [picking, setPicking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, run, step] = useBusy()
  const pathId = useId()
  const browse = useRef<HTMLButtonElement>(null)
  const parent = parentInput ?? defaultParent
  const destination = src === 'new' ? parent : src === 'git' ? dest : path
  const target = isAbsolutePath(destination) ? destination.trim() : from || defaultParent
  const validFolder = isAbsolutePath(path)
  const validName = !!newName.trim() && !/[<>:"/\\|?*\x00-\x1f]/.test(newName.trim()) && !/[.]$/.test(newName.trim())
  const validClone = !!url.trim() && (!dest.trim() || isAbsolutePath(dest))
  const validNew = createOn && validName && (!parentInput || isAbsolutePath(parent))
  const action = src === 'new' ? 'Создать проект' : src === 'git' ? 'Клонировать проект' : 'Добавить папку'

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
        <input id={pathId} className="input mono" data-initial-focus={src === 'folder' || undefined}
          placeholder={placeholder} value={value} aria-invalid={!!value && !isAbsolutePath(value)} onChange={(e) => setValue(e.target.value)} />
        <Button ref={browse} icon={<FolderPlus aria-hidden />} onClick={() => setPicking(true)}>Выбрать…</Button>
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
        {src === 'new' ? <>
          <label className="field">
            <span>Имя проекта</span>
            <input className="input" placeholder="Например, inventory-service" value={newName} onChange={(e) => setNewName(e.target.value)} />
            {newName.trim() && !validName && <span className="field-error">Введите имя новой папки без недопустимых символов.</span>}
          </label>
          {parent && <p className="field-hint workspace-location">В папке <span className="mono">{parent}</span></p>}
          <Checkbox checked={initGit} onChange={setInitGit}>Инициализировать Git</Checkbox>
          <Disclosure className="workspace-options" summary="Изменить папку назначения">
            {folderField('Родительская папка', parent, setParent, 'Абсолютный путь')}
          </Disclosure>
        </> : src === 'git' ? <>
          <label className="field">
            <span>URL репозитория</span>
            <input className="input mono" data-initial-focus aria-label="URL репозитория" placeholder="https://git.example/team/repo.git" value={url} onChange={(e) => setUrl(e.target.value)} />
          </label>
          <Disclosure className="workspace-options" summary="Папка назначения и название">
            {folderField('Куда клонировать', dest, setDest, projectsRoot || 'Папка проектов')}
            <label className="field"><span>Название в списке</span>
              <input className="input" placeholder="По имени репозитория" value={cloneName} onChange={(e) => setCloneName(e.target.value)} />
            </label>
          </Disclosure>
        </> : <>
          {folderField('Папка проекта', path, setPath, 'Абсолютный путь')}
          <Disclosure className="workspace-options" summary="Название в списке">
            <label className="field"><span>Название проекта</span>
              <input className="input" placeholder={path ? basename(path) : 'По имени папки'} value={folderName} onChange={(e) => setFolderName(e.target.value)} />
            </label>
          </Disclosure>
        </>}
        {offline && <p className="field-hint" role="status">Нет связи с сервером. Введённые данные сохранены в форме.</p>}
        {error && <p className="field-error" role="alert">{error}</p>}
      </fieldset>
    </Modal>
    {picking && <FolderPicker title={src === 'folder' ? 'Папка проекта' : 'Папка назначения'}
      initial={target} onClose={() => finishPick()} onPick={finishPick} />}
  </>
}

// ---------- where: project + worktree ----------

interface Where { workspaceId: string; cwd: string }

function useWhere(init: Partial<Where>): [Where, (w: Where) => void] {
  // «Проект» is a project, never the projects folder itself (that one is «Все проекты»)
  const workspaces = useStore((s) => s.workspaces).filter((w) => w.kind !== 'root')
  const given = workspaces.find((w) => w.id === init.workspaceId)
  const first = given ?? workspaces[0]
  return useState<Where>({ workspaceId: first?.id ?? '', cwd: (given && init.cwd) || first?.path || '' })
}

function WhereFields({ value, onChange }: { value: Where; onChange: (w: Where) => void }) {
  const all = useStore((s) => s.workspaces)
  const workspaces = useMemo(() => all.filter((w) => w.kind !== 'root'), [all])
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

function ChatDialog(init: Partial<Where>) {
  const agents = useStore((s) => s.agents)
  const enabled = useMemo(() => agents.filter((a) => a.enabled), [agents])
  const rootWs = useStore((s) => s.workspaces.find((w) => w.kind === 'root'))
  const foldersOn = useFeature('folders')
  const dirsOn = useFeature('include-dirs')
  // «Где»: the projects folder unless the dialog was opened for a particular project/worktree.
  const forRoot = !init.cwd || init.workspaceId === rootWs?.id || (!!rootWs && normPath(init.cwd) === normPath(rootWs.path))
  const [place, setPlace] = useState<Place>(rootWs && forRoot ? 'root' : 'project')
  const [folder, setFolder] = useState<string | null>(null)
  const [picking, setPicking] = useState<'folder' | 'dir' | null>(null)
  const [dirs, setDirs] = useState<string[]>([])
  const [where, setWhere] = useWhere(init)
  const target: { cwd: string; workspaceId?: string } | null =
    place === 'root' ? (rootWs ? { cwd: rootWs.path, workspaceId: rootWs.id } : null)
      : place === 'folder' ? (folder ? { cwd: folder } : null)
        : where.cwd ? { cwd: where.cwd, workspaceId: where.workspaceId || undefined } : null
  const defaultAgent = useStore((s) => s.defaultAgent)
  const [agentId, setAgentId] = useState((enabled.find((a) => a.id === defaultAgent) ?? enabled[0])?.id ?? '')
  const agent = enabled.find((a) => a.id === agentId)
  const [mode, setMode] = useState(agent?.approvalMode ?? '')
  const [role, setRole] = useState<'solo' | 'coordinator'>('solo')
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [busy, run, step, error, unconfirmed] = useBusy(sessionActionKey('chat', { cwd: target?.cwd }), 'Создаём чат')

  return (
    <Modal
      title="Новый чат с настройками"
      submitLabel={prompt.trim() ? 'Начать' : 'Создать'}
      busy={busy}
      progress={step || (busy ? "Создаём чат…" : undefined)}
      lockWhileBusy
      disabled={unconfirmed || !agent || !target}
      wide
      onClose={closeDialog}
      onSubmit={() => run(async (jobId) => {
        let ws = target!.workspaceId
        if (place === 'folder') { // a folder outside the projects: registered first, like «Новый чат в папке…»
          const created = await api<Workspace>('POST', '/workspaces', { path: target!.cwd, kind: 'folder' })
          if (!created) return
          ws = created.id
        }
        const s = await api<Session>('POST', '/sessions', {
          kind: 'chat', agent: agentId, cwd: target!.cwd, workspaceId: ws,
          title: title.trim() || undefined, prompt: prompt.trim() || undefined, role, approvalMode: mode || undefined,
          includeDirs: dirsOn && dirs.length ? dirs : undefined,
        }, { jobId })
        if (!s) return
        closeDialog()
        adoptSession(s)
      })}
    >
      <fieldset className="dialog-fields" disabled={busy}>
      {error && <p className="field-error" role="alert">{error}</p>}
      {(rootWs || foldersOn) && (
        <div className="field">
          <span>Где</span>
          <Segmented label="Где запустить чат" value={place} onChange={(v) => { setPlace(v); if (v === 'folder' && !folder) setPicking('folder') }}
            options={[
              ...(rootWs ? [{ value: 'root' as const, label: 'Все проекты', hint: rootWs.path }] : []),
              { value: 'project' as const, label: 'Проект' },
              ...(foldersOn ? [{ value: 'folder' as const, label: folder ? `Папка: ${basename(folder)}` : 'Папка…', hint: folder ?? 'Выбрать любую папку' }] : []),
            ]} />
          {place === 'root' && rootWs && <span className="field-hint">Агент видит все проекты в <span className="mono">{rootWs.path}</span>.</span>}
          {place === 'folder' && folder && <span className="field-hint mono">{folder} <button type="button" className="link" onClick={() => setPicking('folder')}>изменить</button></span>}
        </div>
      )}
      {place === 'project' && <WhereFields value={where} onChange={setWhere} />}
      {dirsOn && (
        <div className="field">
          <span>Доп. папки</span>
          <div className="chips-row">
            {dirs.map((d) => <Chip key={d} mono tip={d} onRemove={() => setDirs(dirs.filter((x) => x !== d))} removeLabel={`Убрать ${d}`}>{basename(d)}</Chip>)}
            <Button size="sm" variant="ghost" icon={<FolderPlus />} onClick={() => setPicking('dir')}>папка</Button>
          </div>
          <span className="field-hint">Агенту будут доступны и эти папки (как /dir add в CLI).</span>
        </div>
      )}
      {picking && (
        <FolderPicker
          title={picking === 'folder' ? 'Где запустить чат' : 'Дополнительная папка'}
          initial={picking === 'folder' ? folder : null}
          onClose={() => { setPicking(null); if (place === 'folder' && !folder) setPlace(rootWs ? 'root' : 'project') }}
          onPick={(p) => { if (picking === 'folder') setFolder(p); else if (!dirs.includes(p)) setDirs([...dirs, p]); setPicking(null) }}
        />
      )}
      <label className="field">
        <span>Первое сообщение</span>
        <textarea className="textarea" rows={5} autoFocus placeholder="Что нужно сделать? Можно оставить пустым." value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      </label>
      <Disclosure className="dialog-more" summary={<span>Ещё: {agent?.label ?? agentId} · {modeShort(mode)}{role === 'coordinator' ? ' · координатор' : ''}</span>}>
      <div className="dialog-grid">
        <label className="field">
          <span>Агент</span>
          <Select
            label="Агент"
            size="lg"
            value={agentId}
            onChange={(id) => { setAgentId(id); setMode(enabled.find((a) => a.id === id)?.approvalMode ?? '') }}
            options={enabled.map((a) => ({ value: a.id, label: a.label, hint: a.id === defaultAgent ? 'по умолчанию' : undefined }))}
          />
          {!enabled.length && <span className="field-error">Нет включённых агентов в конфигурации</span>}
        </label>
        <label className="field">
          <span>Режим подтверждений</span>
          <Select
            label="Режим подтверждений" compactHints
            size="lg"
            value={mode}
            onChange={setMode}
            options={(agent?.approvalModes ?? []).map((m) => ({ value: m, label: modeShort(m), hint: modeHint(m, agent?.approvalModeLabels) }))}
          />
        </label>
      </div>
      <div className="dialog-grid">
        <div className="field">
          <span id="role-label">Роль</span>
          <Segmented
            label="Роль"
            value={role}
            onChange={setRole}
            options={[{ value: 'solo', label: 'Один агент' }, { value: 'coordinator', label: 'Координатор', hint: 'Разбивает работу и запускает исполнителей' }]}
          />
        </div>
        <label className="field">
          <span>Название</span>
          <input className="input" placeholder="по первому сообщению" value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
      </div>
      {role === 'coordinator' && (
        <p className="field-hint">Координатор разбивает работу на задачи и запускает исполнителей, каждого в своём чате.</p>
      )}
      </Disclosure>
      </fieldset>
    </Modal>
  )
}

// ---------- terminal ----------

function TerminalDialog(init: Partial<Where>) {
  const agents = useStore((s) => s.agents)
  const shell = useStore((s) => s.shell)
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
          kind: 'terminal', agent: program, cwd: where.cwd, workspaceId: where.workspaceId || undefined,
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
            { value: 'shell', label: 'Оболочка', hint: shell || undefined },
            ...agents.filter((a) => a.enabled).map((a) => ({ value: a.id, label: a.label, hint: 'интерактивный режим CLI' })),
          ]}
        />
      </label>
      <label className="field">
        <span>Команда при запуске</span>
        <input className="input mono" placeholder={program === 'shell' ? 'например, npm run dev' : 'по умолчанию: CLI агента'} value={command} onChange={(e) => setCommand(e.target.value)} />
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
          <span>Координатор раздаст {kids.length} {kids.length === 1 ? 'подзадачу' : kids.length < 5 ? 'подзадачи' : 'подзадач'}{kidRepos.length ? <> по репозиториям: {kidRepos.join(', ')}</> : null}; каждая в своём рабочем дереве на ветке <span className="mono">{branch}</span>.</span>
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
  const generate = async () => {
    const r = await gen.run()
    if (!r || typed.current) return
    generated.current = true
    setTitle(r.title)
    setBody(r.body)
  }

  useEffect(() => {
    api<GitSuggest>('GET', `/git/suggest${qs({ cwd })}`).then((s) => {
      setSuggest(s)
      // Prefill only what the user hasn't typed yet (and not over what the agent wrote).
      if (!generated.current) {
        setTitle((v) => v || s.pr.title)
        setBody((v) => v || s.pr.body)
      }
      setBase((v) => v || s.pr.base)
    }, (e) => toast(`Не удалось подготовить PR: ${errorText(e)}`, 'error'))
  }, [cwd])

  const targets = tasks.find((t) => t.id === suggest?.taskId)?.targets ?? []
  const over = bytes(title.trim()) > PR_TITLE_BYTES || bytes(body) > PR_BODY_BYTES

  return (
    <Modal
      title="Создать pull request"
      submitLabel="Создать PR"
      busy={busy}
      progress={operation?.step || step || "Создаём PR…"}
      lockWhileBusy
      disabled={!!operation || !title.trim() || !base.trim() || over}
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
      <p className="muted" style={{ marginTop: -6 }}>
        {suggest?.branch ? <>Из <span className="mono">{suggest.branch}</span> · {basename(cwd)}</> : basename(cwd)}
      </p>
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
          : <textarea className="textarea" rows={10} aria-labelledby="pr-body-label" aria-invalid={bytes(body) > PR_BODY_BYTES} value={body} disabled={gen.running} data-generating={gen.running || undefined} onChange={(e) => edit({ body: e.target.value })} />}
      </div>
      <Disclosure className="dialog-more" summary={<span>Ещё: в ветку <span className="mono">{base || '…'}</span></span>}>
        <label className="field">
          <span>В ветку</span>
          <BranchRefPicker cwd={cwd} label="Целевая ветка PR" value={base} onChange={(v) => edit({ base: v })} suggested={[suggest?.pr.base, ...targets].filter((t): t is string => !!t)} />
        </label>
      </Disclosure>
      </fieldset>
    </Modal>
  )
}

/** «Удалить «…»?» — the chat's history goes with it; a running agent is stopped first. */
function SessionDeleteDialog({ id }: { id: string }) {
  const s = useStore((st) => st.sessions.find((x) => x.id === id))
  const [busy, run, step] = useBusy()
  if (!s) return null
  const running = isLive(s)
  return (
    <Modal title={`Удалить «${s.title || s.id}»?`} submitLabel={running ? 'Остановить и удалить' : 'Удалить'} danger busy={busy} lockWhileBusy progress={step}
      onClose={closeDialog} onSubmit={() => run(async () => { if (await deleteSession(s)) closeDialog() })}>
      <p>История чата будет удалена. {running ? 'Агент сейчас работает, он будет остановлен.' : 'Если она ещё понадобится, лучше убрать чат в архив.'}</p>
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
    <Modal title="Разрешения этого чата" submitLabel="Готово" onClose={closeDialog} onSubmit={closeDialog}>
      {list.length ? (
        <div className="chips-row">{list.map((p) => <Chip key={p} mono onRemove={() => void remove(p)} removeLabel={`Убрать ${p}`}>{p}</Chip>)}</div>
      ) : <p className="muted">Отдельных разрешений нет: действуют общие из настроек агента.</p>}
      <p className="field-hint">Появляются, когда в карточке разрешения выбрано «Разрешать всегда в этой сессии».</p>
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
  const key = /[A-Z][A-Z0-9_]+-\d+/.exec(ref)?.[0] ?? null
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
        toast(`Задача ${key} привязана${r.worktrees.length ? ` · рабочих деревьев: ${r.worktrees.length}` : ''}${r.renamed.length ? ` · ветка: ${r.renamed.join(', ')}` : ''}`, 'ok')
        closeDialog()
      })}
    >
      <p className="muted">Чат работал без задачи. Укажите её: ветка и рабочие деревья, которые сделал агент, будут связаны с задачей, а коммит начнётся с её ключа: «{key ?? 'КЛЮЧ'} текст коммита».</p>
      <div className="field">
        <span>Задача</span>
        <input className="input" autoFocus aria-label="Ключ или ссылка на задачу" placeholder="PROJ-123 или ссылка на задачу" value={ref} onChange={(e) => setRef(e.target.value)} />
        {ref.trim() && !key && <span className="field-error">Не вижу ключа задачи, например PROJ-123</span>}
      </div>
      <Checkbox checked={rename} onChange={setRename}>Переименовать ветку по правилу веток задач (feature/{key ?? 'КЛЮЧ'}), если она ещё не отправлена</Checkbox>
    </Modal>
  )
}
