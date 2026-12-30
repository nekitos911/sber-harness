import { useEffect, useState, type ReactNode } from 'react'
import { ArrowLeft, ChevronRight, FolderPlus } from 'lucide-react'
import type { Settings, Workspace } from '../../types'
import { openDialog, setState, useStore } from '../../store'
import { loadWorktrees } from '../../ws'
import { tryApi } from '../../api'
import { worktreeCaption, worktreeHead } from '../../lib/workContext'
import { useSbPrefs } from '../WorkspaceParams'
import { ProjectIcon, ProjectIdentity } from '../ProjectIdentity'
import { ProjectAgentAccess } from '../ProjectAgentAccess'
import { Button, Input, Select } from '../ui'
import { WorkArea } from './OrchestrationPreferences'
import { ProjectPath } from './ProjectPicker'
import { Row } from './Row'
import { settingsProjects, terminalOptions, withTerminalProfile } from './projectSettings'
import './ProjectPreferences.css'

type Props = { form: Settings; update: (next: Settings) => void }
const kind = (workspace: Workspace) => workspace.isGit ? 'Git' : 'Папка'

export function TerminalSettings({ form, update, workspaceId }: Props & { workspaceId?: string }) {
  const profiles = useStore(s => s.shellProfiles)
  const terminal = form.terminal
  if (!terminal) return null
  const label = workspaceId ? 'Оболочка проекта' : 'Оболочка по умолчанию'
  return <section className="settings-section" data-search={'терминал shell ' + profiles.map(p => p.label).join(' ')}>
    <h2>Терминал</h2>
    <div className="set-rows">
      <Row label={label} hint={<>Только для новых обычных терминалов. Агент запускается отдельно.</>}>
        <Select label={label} {...terminalOptions(terminal, profiles, workspaceId)}
          onChange={value => update({ ...form, terminal: withTerminalProfile(terminal, value, workspaceId) })} />
      </Row>
    </div>
  </section>
}

export function ProjectDirectory({ open, filter, onFilter }: {
  open: (id: string) => void; filter?: string; onFilter: (value: string) => void
}) {
  const projects = settingsProjects(useStore(s => s.workspaces))
  const { projectNames } = useSbPrefs()
  const query = filter?.toLowerCase().trim()
  const shown = query ? projects.filter(ws => [projectNames[ws.id], ws.name, ws.path]
    .some(field => field?.toLowerCase().includes(query))) : projects
  return <section id="set-projects" className="settings-section project-directory" data-search="настройки проекта название значок папка репозиторий доверие папке">
    <h2>Проекты</h2>
    {filter !== undefined && (projects.length > 4 || filter) && <div className="project-filter">
      <Input type="search" aria-label="Найти проект" placeholder="Название или путь" value={filter}
        onChange={e => onFilter(e.target.value)}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Escape' && filter) { e.preventDefault(); onFilter('') }
          if (e.key === 'Enter') { e.preventDefault(); if (shown.length === 1) open(shown[0].id) }
        }} />
      <span role="status">{shown.length ? `${shown.length} из ${projects.length}` : 'Нет совпадений'}</span>
    </div>}
    {projects.length ? <div className="set-rows">
      {shown.map(ws => <button key={ws.id} type="button" className="set-row project-entry" onClick={() => open(ws.id)} data-tip={ws.path}>
        <ProjectIcon workspace={ws} />
        <span className="project-entry-text"><strong>{projectNames[ws.id] || ws.name}</strong>
          <span className="git-path mono" dir="rtl"><bdi dir="ltr">{ws.path}</bdi></span></span>
        <span className="project-entry-kind">{kind(ws)}</span><ChevronRight aria-hidden />
      </button>)}
    </div> : <div className="git-empty">
      <p>Добавьте репозиторий или папку, чтобы настроить проект.</p>
      <Button size="sm" icon={<FolderPlus />} onClick={() => openDialog({ kind: 'workspace', stay: true })}>Добавить проект</Button>
    </div>}
  </section>
}

export function ProjectPreferences({ workspace: ws, form, update, children }: Props & { workspace: Workspace; children: ReactNode }) {
  const { projectNames } = useSbPrefs()
  const [adding, setAdding] = useState(false)
  const tools = (tool: 'hooks' | 'mcp') => setState({ settingsCategory: 'MCP', settingsProject: { id: ws.id, tool } })
  const register = async () => {
    setAdding(true)
    try { await tryApi('POST', '/workspaces', { path: ws.path }) }
    finally { setAdding(false) }
  }
  return <>
    <section className="settings-section project-heading">
      <Button size="sm" variant="ghost" icon={<ArrowLeft />} onClick={() => setState({ settingsProject: undefined })}>Все проекты</Button>
      <h2><ProjectIcon workspace={ws} /><span>{ws.kind === 'folder' ? 'Настройки папки' : 'Настройки проекта'} «<bdi>{projectNames[ws.id] || ws.name}</bdi>»</span></h2>
      <div><span className="project-entry-kind">{kind(ws)}</span><ProjectPath path={ws.path} /></div>
    </section>
    <ProjectIdentity workspace={ws} />
    {ws.kind === 'folder' ? <section className="settings-section">
      <h2>Папка чата</h2>
      <div className="git-empty"><p>Добавьте папку в проекты, чтобы настроить зону работы и проверки.</p>
        <Button size="sm" disabled={adding} onClick={() => void register()}>Добавить в проекты</Button></div>
    </section> : form.orchestration?.workAreaByWorkspace && <section className="settings-section">
      <h2>Работа над задачами</h2>
      <div className="set-rows"><WorkArea workspaceId={ws.id} form={form} update={update} /></div>
    </section>}
    <TerminalSettings form={form} update={update} workspaceId={ws.id} />
    {ws.kind !== 'folder' && <ProjectAgentAccess workspaceId={ws.id} form={form} update={update} />}
    {children}
    {ws.isGit && ws.kind !== 'folder' && <ProjectTrees workspace={ws} />}
    <section className="settings-section">
      <h2>Инструменты</h2>
      <div className="set-rows">
        <Row label="Каталог проекта" hint="Открывается в области этого проекта. Общие правила профиля действуют во всех проектах.">
          <div className="project-tools"><Button onClick={() => tools('mcp')}>MCP</Button><Button onClick={() => tools('hooks')}>Хуки</Button></div>
        </Row>
      </div>
    </section>
  </>
}

function ProjectTrees({ workspace }: { workspace: Workspace }) {
  const trees = useStore(s => s.worktrees[workspace.id])
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    void loadWorktrees(workspace.id).finally(() => setLoading(false))
  }, [workspace.id])
  return <section className="settings-section git-scope">
    <h2>Рабочие деревья</h2>
    {trees?.length ? <div className="set-rows">{trees.map(tree =>
      <Row key={tree.path} label={tree.main ? 'Основное дерево' : worktreeCaption(tree)}
        hint={[tree.main && tree.branch, worktreeHead(tree)].filter(Boolean).join(' · ')}>
        <ProjectPath path={tree.path} />
      </Row>)}</div> : <p className="set-note" role="status">{loading ? 'Загрузка деревьев…' : 'Нет сведений о рабочих деревьях.'}</p>}
  </section>
}
