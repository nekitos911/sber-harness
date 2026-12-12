import { ChevronRight, Ellipsis, GitBranch, House } from 'lucide-react'
import { useState } from 'react'
import { openSession, openWorktreeOverview, panelChatId, showPanel, useStore, wtKey } from '../../store'
import { Changes } from './OverviewTab'
import { useGit, useGitWatch, useRelatedWorktrees } from '../../lib/git'
import { PR_STATE, usePr } from '../../lib/pr'
import type { Session, Task, Workspace, Worktree } from '../../types'
import { filePosition, FilesTab } from './FilesTab'
import { workerName, workerPlan } from '../../lib/workerName'
import { worktreeCaption } from '../../lib/workContext'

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
  const inventories = useStore((s) => s.worktrees)
  const tasks = useStore((s) => s.tasks)
  const [full, setFull] = useState(() => section === 'files' && !!filePosition(cwd))
  const [others, setOthers] = useState(false)
  const owner = observed.here.find((s) => s.id === id)
  const team = id ? observed.here : []
  const targets = owner?.workRoute?.state !== 'selection_required' ? owner?.workRoute?.workspaceIds ?? [] : []
  const paths = new Set(team.map((s) => wtKey(s.worktreePath || s.cwd)))
  const relevant = projects.filter((p) => {
    if (!p.isGit) return false
    if (within(p.path, cwd) || targets.includes(p.id)) return true
    if (team.some((s) => s.workspaceId === p.id || within(s.cwd, p.path) || s.includeDirs?.some((d) => within(d, p.path)))) return true
    return inventories[p.id]?.some((w) => paths.has(wtKey(w.path)))
  })
  const missing = relevant.some(p => !inventories[p.id]) || team.some(s => s.workspaceId && s.worktreePath &&
    !inventories[s.workspaceId]?.some(w => wtKey(w.path) === wtKey(s.worktreePath!)))
  const rows: Tree[] = []
  for (const project of relevant) {
    for (const tree of inventories[project.id] ?? []) {
      const workers = team.filter((s) => wtKey(s.worktreePath || s.cwd) === wtKey(tree.path))
      const linked = workers.length > 0 || team.some((s) => s.orchestrationPlan?.nodes.some((n) => n.integrationPath && wtKey(n.integrationPath) === wtKey(tree.path)))
      const edited = !!id && observed.list.some((r) => r.edited && wtKey(r.path) === wtKey(tree.path))
      const target = tree.main && targets.includes(project.id)
      const reference = (!!id && observed.seen.some((r) => wtKey(r.path) === wtKey(tree.path))) || team.some((s) => s.includeDirs?.some((d) => within(d, tree.path)))
      rows.push({ project, tree, workers, group: linked || edited ? 'work' : target ? 'target' : reference ? 'reference' : 'other' })
    }
  }
  const render = (r: Tree) => <TreeRow key={r.tree.path} row={r} section={section} tasks={tasks} />
  const current = rows.filter((r) => r.group === 'work')
  const selected = rows.filter((r) => r.group === 'target')
  const reference = rows.filter((r) => r.group === 'reference')
  const other = rows.filter((r) => r.group === 'other')
  return <div className="wpanel-section panel-tree-list">
    {(current.length > 0 || !selected.length) && <h3>Рабочие окружения{current.length ? ' · ' + current.length : ''}</h3>}
    {current.map(render)}
    {!relevant.length && section === 'changes' && <Changes list={observed.messages} sessions={team} cwd={cwd} />}
    {!!selected.length && <><h3>Целевые репозитории</h3>{selected.map(render)}</>}
    {!current.length && !selected.length && <p className="muted">{missing ? 'Уточняем рабочие окружения исполнителей…' : !onlyRelated && other.length ? 'Откройте рабочую копию из списка ниже.' : 'У чата нет связанных рабочих копий.'}</p>}
    {!!reference.length && <details><summary>Справочные папки · {reference.length}</summary>{reference.map(render)}</details>}
    {!onlyRelated && !!other.length && <details open={others} onToggle={(e) => setOthers(e.currentTarget.open)}><summary>Другие деревья · {other.length}</summary>{others && other.map(render)}</details>}
    {section === 'files' && <details open={full} onToggle={(e) => setFull(e.currentTarget.open)}><summary>Полное дерево папки</summary>{full && <FilesTab cwd={cwd} status={null} />}</details>}
  </div>
}

function TreeRow({ row: { project, tree, group, workers }, section, tasks }: { row: Tree; section: Section; tasks: Task[] }) {
  const summary = section === 'changes' && (group === 'work' || group === 'target') && !tree.orphan && tree.available !== false
  useGitWatch(summary ? tree.path : null)
  const git = useGit(summary ? tree.path : null)
  const prOn = useStore((s) => s.integrations.pr)
  const pr = usePr(summary && prOn && git?.status?.branch ? tree.path : null)
  const status = git?.status
  const checks = tasks.filter((t) => t.checks && workers.some((w) => w.id === t.checks!.workerSessionId))
  const branch = status ? status.branch : tree.branch
  const unavailable = tree.orphan || tree.available === false
  const place = !tree.main && worktreeCaption(tree)
  const where = place && place !== branch ? place : ''
  const count = status?.files.length ?? tree.dirty
  const condition = unavailable ? 'Дерево недоступно' : git?.error ? 'Git недоступен'
    : count != null ? count > 0 ? 'Изменений: ' + count : 'Чисто' : summary ? 'Чтение Git…' : ''
  const PlaceIcon = tree.main ? House : GitBranch
  return <div className="team-environment">
    <button type="button" className="linked-wt" disabled={unavailable} title={tree.path}
      onClick={() => { openWorktreeOverview(tree.path); showPanel(section) }}>
      <PlaceIcon className="tree-go" aria-hidden />
      <span className="linked-wt-name">
        <strong className="ellipsis">{project.name}{where && ' / ' + where}</strong>
        <span className="ellipsis muted">{[branch || (tree.detached ? 'Detached HEAD' : ''), condition].filter(Boolean).join(' · ')}</span>
      </span>
      <ChevronRight className="tree-go" aria-hidden />
    </button>
    <details className="team-environment-details"><summary aria-label={'Сведения об окружении ' + project.name}
      title="Сведения об окружении"><Ellipsis aria-hidden /></summary>
      <div>
        <span>{tree.main ? 'Основная рабочая копия' : 'Рабочее дерево'}</span>
        <code>{tree.path}</code>{tree.head && <code>HEAD {tree.head}</code>}
        {status?.totals && <span>+{status.totals.added} −{status.totals.removed}</span>}
        {status && <span>{status.upstream ? status.upstream + ' · ↑' + status.ahead + ' ↓' + status.behind : 'Нет upstream'}</span>}
        {pr && typeof pr === 'object' && 'state' in pr && <a href={pr.url} target="_blank" rel="noopener noreferrer">PR #{pr.index} · {PR_STATE[pr.state]}</a>}
        {workers.map(w => <WorkerLink key={w.id} worker={w} />)}
        {checks.map(t => <span key={t.id}>Проверки · {{ passed: 'пройдены', failed: 'не пройдены', running: 'выполняются', interrupted: 'прерваны' }[t.checks!.state]}</span>)}
      </div>
    </details>
  </div>
}

function WorkerLink({ worker }: { worker: Session }) {
  const plan = useStore(st => workerPlan(worker, st.sessions))
  const name = workerName(worker, plan)
  return <button className="link-btn" type="button" data-tip={name.details} onClick={() => openSession(worker.id)}>{name.primary}</button>
}
