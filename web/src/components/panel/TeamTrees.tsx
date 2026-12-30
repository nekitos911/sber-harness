import { ChevronRight, FolderGit2, GitBranch, GitCompare, House, Info, MessageSquare } from 'lucide-react'
import { useMemo, useState } from 'react'
import { openSession, openWorktreeOverview, panelChatId, showPanel, useStore, wtKey } from '../../store'
import { Changes } from './OverviewTab'
import { useGit, useGitWatch, useRelatedWorktrees } from '../../lib/git'
import { PR_STATE, usePr } from '../../lib/pr'
import type { Session, Task, Workspace, Worktree } from '../../types'
import { checkStatusLabels } from '../../lib/agentChip'
import { filePosition, FilesTab } from './FilesTab'
import { builtInLabel, workerName, workerPlan } from '../../lib/workerName'
import { duplicateChatLabels, projectLabels, worktreeCaption } from '../../lib/workContext'
import { useSbPrefs } from '../WorkspaceParams'
import { teamTreeLinks } from '../../lib/teamTrees'
import { StatusIcon } from '../bits'
import { Button } from '../ui'
import './TeamTrees.css'

type Section = 'files' | 'changes'
type Tree = { project: Workspace; tree: Worktree; group: 'work' | 'target' | 'reference' | 'other'; workers: Session[] }
const within = (path: string, root: string) => wtKey(path) === wtKey(root) || wtKey(path).startsWith(wtKey(root).replace(/\/$/, '') + '/')

export function TeamTrees({ cwd, section }: { cwd: string; section: Section }) {
  const id = useStore(panelChatId)
  const observed = useRelatedWorktrees(cwd, id)
  return <TeamTreeList cwd={cwd} section={section} observed={observed} id={id} />
}

export function TeamTreeList({ cwd, section, observed, id, onlyRelated = false }: {
  cwd: string; section: Section; id: string | null; observed: ReturnType<typeof useRelatedWorktrees>; onlyRelated?: boolean
}) {
  const projects = useStore((s) => s.workspaces)
  const { projectNames } = useSbPrefs()
  const labels = useMemo(() => projectLabels(projects, projectNames), [projects, projectNames])
  const inventories = useStore((s) => s.worktrees)
  const tasks = useStore((s) => s.tasks)
  const [full, setFull] = useState(() => section === 'files' && !!filePosition(cwd))
  const [others, setOthers] = useState(false)
  const owner = observed.here.find((s) => s.id === id)
  const team = id ? observed.here : []
  const sessions = useStore(s => s.sessions)
  const duplicates = useMemo(() => duplicateChatLabels(sessions), [sessions])
  const targets = owner?.workRoute?.state !== 'selection_required' ? owner?.workRoute?.workspaceIds ?? [] : []
  const { byTree, unlisted } = teamTreeLinks(team, inventories)
  const relevant = projects.filter((p) => {
    if (!p.isGit) return false
    if (within(p.path, cwd) || targets.includes(p.id)) return true
    if (team.some((s) => s.workspaceId === p.id || within(s.cwd, p.path) || s.includeDirs?.some((d) => within(d, p.path)))) return true
    return inventories[p.id]?.some((w) => byTree.has(w))
  })
  const missing = relevant.some(p => !inventories[p.id])
  const rows: Tree[] = []
  for (const project of relevant) {
    for (const tree of inventories[project.id] ?? []) {
      const workers = byTree.get(tree) ?? []
      const linked = workers.length > 0 || team.some((s) => s.orchestrationPlan?.nodes.some((n) => n.integrationPath && wtKey(n.integrationPath) === wtKey(tree.path)))
      const edited = !!id && observed.list.some((r) => r.edited && wtKey(r.path) === wtKey(tree.path))
      const target = tree.main && targets.includes(project.id)
      const reference = (!!id && observed.seen.some((r) => wtKey(r.path) === wtKey(tree.path))) || team.some((s) => s.includeDirs?.some((d) => within(d, tree.path)))
      rows.push({ project, tree, workers, group: linked || edited ? 'work' : target ? 'target' : reference ? 'reference' : 'other' })
    }
  }
  const render = (r: Tree) => <TreeRow key={r.tree.path} row={r} section={section} tasks={tasks}
    projectName={labels.get(r.project.id) || r.project.name} duplicates={duplicates} />
  const current = rows.filter((r) => r.group === 'work')
  const selected = rows.filter((r) => r.group === 'target')
  const reference = rows.filter((r) => r.group === 'reference')
  const other = rows.filter((r) => r.group === 'other')
  if (!relevant.length && !unlisted.length && section === 'changes') {
    if (onlyRelated) return null
    if (!id) return <div className="wpanel-empty">Откройте чат, чтобы увидеть его правки файлов.</div>
    return <Changes list={observed.messages} sessions={team} cwd={cwd} standalone />
  }
  return <div className="wpanel-section panel-tree-list">
    {(current.length > 0 || !selected.length) && <h3>Рабочие деревья{current.length ? ' · ' + current.length : ''}</h3>}
    {current.map(render)}
    {!!unlisted.length && <>
      <p className="muted">{unlisted.length === 1 ? 'Дерево пока не найдено' : 'Деревья пока не найдены'}</p>
      {unlisted.map(w => <WorkerLink key={w.id} worker={w} duplicate={duplicates.get(w.id)} />)}
    </>}
    {!onlyRelated && !relevant.length && section === 'changes' && <Changes list={observed.messages} sessions={team} cwd={cwd} />}
    {!!selected.length && <><h3>Целевые репозитории</h3>{selected.map(render)}</>}
    {!current.length && !selected.length && !unlisted.length && <p className="muted">{missing ? 'Ищем рабочие деревья исполнителей…' : !onlyRelated && other.length ? 'Откройте рабочую копию из списка ниже.' : 'У чата нет связанных рабочих копий.'}</p>}
    {!!reference.length && <details><summary>Справочные папки · {reference.length}</summary>{reference.map(render)}</details>}
    {!onlyRelated && !!other.length && <details open={others} onToggle={(e) => setOthers(e.currentTarget.open)}><summary>Другие деревья · {other.length}</summary>{others && other.map(render)}</details>}
    {section === 'files' && <details open={full} onToggle={(e) => setFull(e.currentTarget.open)}><summary>Полное дерево папки</summary>{full && <FilesTab cwd={cwd} status={null} />}</details>}
  </div>
}

function TreeRow({ row: { tree, group, workers }, section, tasks, projectName, duplicates }: {
  row: Tree; section: Section; tasks: Task[]; projectName: string; duplicates: Map<string, string>
}) {
  const active = group === 'work' || group === 'target'
  const unavailable = tree.orphan || tree.available === false
  const summary = section === 'changes' && active && !unavailable
  useGitWatch(summary ? tree.path : null)
  const git = useGit(summary ? tree.path : null)
  const prOn = useStore((s) => s.integrations.pr)
  const pr = usePr(summary && prOn && git?.status?.branch ? tree.path : null)
  const status = git?.status
  const checks = tasks.filter((t) => t.checks && workers.some((w) => w.id === t.checks!.workerSessionId))
  const branch = status ? status.branch : tree.branch
  const place = !tree.main && worktreeCaption(tree)
  const where = place && place !== branch && place !== tree.branch ? place : ''
  const count = status?.files.length ?? tree.dirty
  const condition = unavailable ? 'Дерево недоступно' : git?.error ? 'Git недоступен'
    : count != null ? count > 0 ? 'Изменений: ' + count : 'Чисто' : summary ? 'Чтение Git…' : ''
  const PlaceIcon = tree.main ? House : GitBranch
  const openTree = (tab: Section) => { openWorktreeOverview(tree.path); showPanel(tab) }
  const label = [projectName, where, branch].filter(Boolean).join(' · ')
  return <div className="team-environment" role="group" aria-label={label}>
    <button type="button" className="linked-wt" disabled={unavailable}
      data-tip={unavailable ? tree.path : (section === 'files' ? 'Открыть файлы' : 'Открыть изменения') + '\n' + tree.path}
      onClick={() => openTree(section)}>
      <PlaceIcon className="tree-go" aria-hidden />
      <span className="linked-wt-name">
        <strong className="ellipsis">{projectName}{where && ' / ' + where}</strong>
        <span className="team-tree-state muted">
          {(branch || tree.detached) && <span className="ellipsis" data-tip={branch || undefined} data-tip-trunc>{branch || 'Detached HEAD'}</span>}
          {condition && <span className="num">{condition}</span>}
        </span>
      </span>
      {!unavailable && <ChevronRight className="tree-go" aria-hidden />}
    </button>
    <details className="team-environment-details"><summary aria-label={'Сведения о дереве ' + label}
      data-tip="Путь и сведения Git"><Info aria-hidden /></summary>
      <div>
        <span>{tree.main ? 'Основная рабочая копия' : 'Рабочее дерево'}</span>
        <code>{tree.path}</code>{tree.head && <code>HEAD {tree.head}</code>}
        {status?.totals && <span>+{status.totals.added} −{status.totals.removed}</span>}
        {status && <span>{status.upstream ? status.upstream + ' · ↑' + status.ahead + ' ↓' + status.behind : 'Нет upstream'}</span>}
      </div>
    </details>
    {workers.map(w => <WorkerLink key={w.id} worker={w} duplicate={duplicates.get(w.id)} />)}
    {active && !unavailable && <div className="team-tree-actions">
      <Button size="sm" variant="ghost" icon={<FolderGit2 />} tip={tree.path}
        aria-label={'Файлы · ' + label} onClick={() => openTree('files')}>Файлы</Button>
      <Button size="sm" variant="ghost" icon={<GitCompare />} tip={tree.path}
        aria-label={'Изменения · ' + label} onClick={() => openTree('changes')}>Изменения</Button>
      {pr && typeof pr === 'object' && 'state' in pr && <a href={pr.url} target="_blank" rel="noopener noreferrer">PR #{pr.index} · {PR_STATE[pr.state]}</a>}
    </div>}
    {checks.map(t => <div key={t.id} className="team-tree-check muted">Проверки · {checkStatusLabels[t.checks!.state]}</div>)}
  </div>
}

function WorkerLink({ worker, duplicate }: { worker: Session; duplicate?: string }) {
  const plan = useStore(st => workerPlan(worker, st.sessions))
  const name = workerName(worker, plan)
  return <Button className="team-tree-chat" variant="ghost" size="sm" tip={name.details} onClick={() => openSession(worker.id)}>
    <StatusIcon session={worker} />
    <span className="ellipsis">{name.teamRole && name.teamRole + ' · '}{duplicate || name.primary || 'Исполнитель'}</span>
    <span className="team-chat-action" data-tip={worker.virtual ? builtInLabel(worker) + ' · только чтение' : undefined}>
      <MessageSquare aria-hidden />{worker.virtual ? 'Читать' : 'Чат'}
    </span>
  </Button>
}
