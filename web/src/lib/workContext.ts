import type { Session, Workspace, Worktree } from '../types'

/** Git can report either an empty or an all-zero object ID before the first commit. */
export function worktreeHead(tree: Worktree) {
  if (tree.orphan || tree.available === false) return 'Недоступно'
  const hash = tree.head && !/^0+$/.test(tree.head) ? tree.head.slice(0, 7) : ''
  if (tree.branch) return hash ? '' : '0 коммитов'
  return hash ? 'HEAD ' + hash : ''
}

/** A clean external checkout remains useful even without chats or recent activity. Explicit filters apply separately. */
export function externalWorktree(tree: Worktree) {
  return !tree.main && !tree.orphan && (tree.meta?.createdBy ?? tree.createdBy ?? 'external') === 'external'
}

/** A checked-out branch can change. Only recorded creation metadata proves
 * where a worktree started. A Git comparison target is a separate hint. */
export function worktreeBase(wt: Worktree) {
  if (wt.main || wt.orphan || wt.available === false) return null
  const ref = wt.meta?.createdFrom?.ref?.replace(/^refs\/(heads|remotes)\//, '')
  if (ref && ref !== wt.branch && ref !== 'HEAD' && !/^[0-9a-f]{40,64}$/i.test(ref)) {
    return { name: ref, created: true }
  }
  return wt.comparisonBase && wt.comparisonBase !== wt.branch ? { name: wt.comparisonBase, created: false } : null
}

export function worktreeGroups<T extends { wt: Worktree }>(rows: T[]) {
  const groups = new Map<string, { base: string; created: boolean; rows: T[] }>()
  for (const row of rows) {
    const source = worktreeBase(row.wt)
    const base = source?.name ?? ''
    const group = groups.get(base) ?? { base, created: true, rows: [] }
    group.created &&= !!source?.created
    group.rows.push(row)
    groups.set(base, group)
  }
  return Array.from(groups.values(), group => ({
    ...group,
    label: !group.base ? 'База неизвестна' : group.created ? 'Деревья от ' + group.base : 'База · ' + group.base,
  }))
}

export function worktreeCaption(wt: Worktree) {
  const label = wt.meta?.label
  if (label && label !== wt.generatedLabel) return label
  return wt.branch || (wt.generatedLabel ? 'Отдельная рабочая копия' : wt.path.split(/[\\/]/).filter(Boolean).at(-1)) || wt.path
}
export function wtKey(cwd: string): string {
  const windows = /^[a-z]:[/\\]|^\\\\|^\/\//i.test(cwd)
  const key = windows ? cwd.replaceAll('\\', '/').toLowerCase() : cwd
  return key.replace(/\/+$/, '') || '/'
}

export function containingWorktree(cwd: string, paths: string[]): string | null {
  const here = wtKey(cwd)
  let best: string | null = null
  for (const path of paths) {
    const key = wtKey(path)
    if ((here === key || here.startsWith(key === '/' ? key : key + '/')) && (!best || key.length > wtKey(best).length)) best = path
  }
  return best
}

/** Git placement and team membership have different lifetimes; this lookup only identifies the physical copy. */
export function chatLocation(session: Pick<Session, 'cwd' | 'worktreePath' | 'worktreeKind' | 'workspaceId'>,
  workspaces: Workspace[], trees: Record<string, Worktree[]>) {
  const recorded = session.worktreePath
  const rows = Object.entries(trees).flatMap(([workspaceId, list]) => list.map(tree => ({ workspaceId, tree })))
  const root = recorded || containingWorktree(session.cwd, rows.map(row => row.tree.path))
  const matched = root ? rows.find(row => wtKey(row.tree.path) === wtKey(root)) : undefined
  const workspace = workspaces.find(ws => ws.id === matched?.workspaceId)
    ?? workspaces.find(ws => ws.id === session.workspaceId)
    ?? workspaces.find(ws => wtKey(ws.path) === wtKey(root || session.cwd))
  const kind = matched ? matched.tree.main ? 'main' : 'linked'
    : recorded && session.worktreeKind ? session.worktreeKind
    : root ? 'tree'
    : workspace?.kind === 'root' && wtKey(session.cwd) === wtKey(workspace.path) ? 'root' : 'folder'
  return { workspace, tree: matched?.tree, root: root || session.cwd, kind } as const
}
