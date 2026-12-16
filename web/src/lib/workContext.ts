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

function objectId(value?: string) {
  return value && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value) && !/^0+$/.test(value) ? value.toLowerCase() : ''
}

/** Extend the prefix when another object in the loaded Git list shares it. */
export function worktreeAbbreviations(trees: Worktree[]) {
  const ids = new Set(trees.flatMap(wt => [objectId(wt.head), objectId(wt.meta?.createdFrom?.commit)]).filter(Boolean))
  const ordered = [...ids].sort()
  return new Map(ordered.map((id, i) => {
    let length = 7
    while (length < id.length && [ordered[i - 1], ordered[i + 1]].some(other => other?.startsWith(id.slice(0, length)))) length++
    return [id, id.slice(0, length)]
  }))
}

export function worktreeDetails(wt: Worktree, abbreviations: ReadonlyMap<string, string> = worktreeAbbreviations([wt]), grouped = false) {
  if (wt.orphan || wt.available === false) {
    return { base: 'unavailable', label: 'Недоступные деревья', summary: '', details: ['Недоступно'], head: '' }
  }
  const short = (id: string) => abbreviations.get(id) ?? id.slice(0, 7)
  const origin = wt.main ? undefined : wt.meta?.createdFrom
  const ref = /^refs\/(?:heads|remotes)\/(.+)$/.exec(origin?.ref ?? '')?.[1]
  const branch = ref && ref !== wt.branch && ref !== 'HEAD' ? ref : ''
  const commit = objectId(origin?.commit)
  const head = objectId(wt.head)
  const comparison = wt.main ? '' : wt.comparisonBase
  const external = externalWorktree(wt)
  const { base, label } = branch ? { base: 'ref:' + origin?.ref, label: 'Деревья от ' + branch }
    : commit ? { base: 'commit:' + commit, label: 'От коммита ' + short(commit) }
    : head && !wt.main ? { base: 'head:' + head, label: 'Сейчас на ' + short(head) }
    : { base: '', label: 'Происхождение неизвестно' }
  const headInGroup = grouped && (base === 'head:' + head || base === 'commit:' + head)
  return {
    base, label,
    summary: grouped || wt.main ? '' : branch ? 'От ' + branch : commit ? 'От ' + short(commit) : head ? '' : label,
    head: head && !headInGroup && (!wt.branch || base.startsWith('head:'))
      && (branch || head !== commit) ? 'HEAD ' + short(head) : '',
    details: [
      wt.branch,
      (wt.detached ?? (!wt.branch && !!head)) && 'HEAD отсоединён',
      branch || commit ? 'Создано от ' + [branch, commit].filter(Boolean).join(' · ')
        : !wt.main && 'Происхождение неизвестно',
      head ? 'Текущий HEAD · ' + head : 'Нет коммитов',
      external && 'Внешнее дерево',
      comparison && 'База сравнения · ' + comparison,
    ].filter(Boolean),
  }
}

export function worktreeGroups<T extends { wt: Worktree }>(rows: T[], abbreviations = worktreeAbbreviations(rows.map(row => row.wt))) {
  const groups = new Map<string, { base: string; label: string; rows: T[] }>()
  for (const row of rows) {
    const { base, label } = worktreeDetails(row.wt, abbreviations)
    const group = groups.get(base) ?? { base, label, rows: [] }
    group.rows.push(row)
    groups.set(base, group)
  }
  return [...groups.values()]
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
