import { useMemo, useRef, useState } from 'react'
import { ClipboardCopy, Copy, Files, Folder, FolderOpen, GitBranch, GitCompare, House, ListChecks, MessagesSquare, SquareTerminal } from 'lucide-react'
import type { Session } from '../../types'
import { openSession, openTask, openWorktreeOverview, showPanel, useFeature, useStore, wtKey } from '../../store'
import { basename, ROLE } from '../../lib/format'
import { newTerminal } from '../../lib/actions'
import { chatLocation, worktreeCaption } from '../../lib/workContext'
import { Menu } from '../ui/Menu'
import { BranchPicker } from '../pickers/BranchPicker'
import { copy, openFolder, REVEAL } from '../WorktreeMenu'
import { useSbPrefs } from '../WorkspaceParams'

const kindNames = { main: 'Основная рабочая копия', linked: 'Рабочее дерево', tree: 'Рабочая копия', root: 'Общая папка', folder: 'Папка' }

export function ChatLocation({ session }: { session: Session }) {
  const spaces = useStore(st => st.workspaces)
  const trees = useStore(st => st.worktrees)
  const { cwd, worktreePath, worktreeKind, workspaceId } = session
  const { workspace, tree, root, kind } = useMemo(() => chatLocation({ cwd, worktreePath, worktreeKind, workspaceId }, spaces, trees),
    [cwd, worktreePath, worktreeKind, workspaceId, spaces, trees])
  const agent = useStore(st => st.agents.find(a => a.id === session.agent)?.label ?? session.agent)
  const observed = useStore(st => st.git[wtKey(root)]?.status?.branch)
  const parent = useStore(st => st.sessions.find(s => s.id === session.parentId) ??
    (session.plan && st.sessions.find(s => s.orchestrationPlan?.id === session.plan!.planId &&
      s.orchestrationPlan.nodes.some(n => n.sessionId === session.id))))
  const folderOp = useFeature('open')
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const git = !!(tree || worktreePath)
  const branch = observed !== undefined ? observed : tree ? tree.branch : git ? session.branch : null
  const detached = git && !branch && (tree?.detached || observed === null && !!tree?.head)
  const projectNames = useSbPrefs().projectNames
  const repo = workspace ? projectNames[workspace.id] || workspace.name : undefined
  const location = workspace?.kind === 'root' && wtKey(workspace.path) === wtKey(root) ? 'Общая папка' : kind === 'linked' && repo ? repo + (tree && worktreeCaption(tree) !== branch ? ' / ' + worktreeCaption(tree) : '')
    : workspace && wtKey(workspace.path) === wtKey(root) ? repo : basename(root)
  const role = session.virtual ? 'Внутренний субагент CLI' : session.system ? 'Служебный агент'
    : session.role !== 'solo' ? ROLE[session.role] : null
  const taskId = session.taskId
  const LocationIcon = kind === 'main' ? House : kind === 'linked' ? GitBranch : Folder
  const runtime = [agent, session.transport === 'acp' ? 'ACP' : session.transport === 'headless' ? 'Headless' : null, role].filter(Boolean).join(' · ')
  const details = [kindNames[kind], cwd, runtime].join('\n')
  const panel = (tab: 'files' | 'changes') => { openWorktreeOverview(root); showPanel(tab) }
  return <div className="chat-meta" aria-label="Рабочее окружение">
    <button className="chat-location-button" type="button" ref={anchor} aria-haspopup="menu" aria-expanded={open}
      aria-label={location + ' · ' + kindNames[kind]} data-tip={details} onClick={() => setOpen(v => !v)}>
      <LocationIcon aria-hidden />{location}</button>
    <Menu anchor={anchor} open={open} onClose={() => setOpen(false)} placement="top-start" label="Рабочее окружение"
      items={[
        { label: 'Обзор рабочей папки', icon: <LocationIcon />, tip: root, onSelect: () => openWorktreeOverview(root) },
        { label: 'Файлы', icon: <Files />, onSelect: () => panel('files') },
        ...(git ? [{ label: 'Изменения Git', icon: <GitCompare />, onSelect: () => panel('changes') }] : []),
        { label: 'Открыть терминал', icon: <SquareTerminal />, tip: cwd, onSelect: () => void newTerminal({ cwd, workspaceId: workspace?.id }) },
        ...(folderOp ? [{ label: REVEAL, icon: <FolderOpen />, tip: cwd, onSelect: () => void openFolder(cwd) }] : []),
        ...(parent ? [{ label: session.plan ? 'К координатору' : 'Родительский чат', tip: parent.title, icon: <MessagesSquare />, onSelect: () => openSession(parent.id) }] : []),
        ...(taskId ? [{ label: 'Связанная задача', icon: <ListChecks />, onSelect: () => openTask(taskId) }] : []),
        { label: 'Копировать путь', divider: true, icon: <Copy />, tip: cwd, onSelect: () => void copy(cwd, 'путь') },
        { label: 'Копировать окружение', icon: <ClipboardCopy />, tip: details, onSelect: () => void copy(details, 'сведения об окружении') },
      ]} />
    {git && (branch || detached) && <BranchPicker cwd={root} branch={branch} label="Сменить текущую ветку"
      className="chat-branch-picker" origin={tree && !tree.main ? tree.meta?.createdFrom ?? null : undefined}>
      <GitBranch aria-hidden />{branch ?? ('HEAD ' + (tree?.head?.slice(0, 7) ?? '')).trim()}
    </BranchPicker>}
    {session.origin === 'cli' && <span title={session.ownership?.lastSyncAt ? 'Синхронизация: ' + new Date(session.ownership.lastSyncAt).toLocaleString('ru-RU') : undefined}>
      Внешний CLI · {session.ownership?.state === 'external_active' ? 'процесс активен' : session.ownership?.state === 'external_idle' ? 'простаивает' : 'активность неизвестна'}
    </span>}
    {session.ownership?.state === 'handoff' && <span>Передача в CLI</span>}
  </div>
}
