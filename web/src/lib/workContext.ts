import type { Session, Workspace, Worktree } from '../types'
import { isClipboardDirectory } from './attachments.ts'
import { basename } from './format.ts'

/** Qualify only colliding display names, using the shortest distinguishing path suffix. */
export function projectLabels(workspaces: Workspace[], aliases: Record<string, string>) {
  const labels = new Map<string, string>()
  const groups = new Map<string, Workspace[]>()
  for (const ws of workspaces) {
    const name = ws.kind === 'root' ? 'Общая папка' : aliases[ws.id] || ws.name
    labels.set(ws.id, name)
    const key = name.toLowerCase()
    const group = groups.get(key)
    if (group) group.push(ws)
    else groups.set(key, [ws])
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const paths = group.map(ws => {
      const parts = ws.path.split(/[\\/]+/).filter(Boolean)
      if (parts.at(-1) === labels.get(ws.id)) parts.pop()
      return parts
    })
    let depth = 1
    const suffix = (parts: string[]) => parts.slice(-depth).join('/')
    while (paths.some(p => p.length > depth) && new Set(paths.map(suffix)).size < group.length) depth++
    group.forEach((ws, i) => {
      if (ws.kind !== 'root') labels.set(ws.id, labels.get(ws.id) + ' · ' + (suffix(paths[i]) || ws.path))
    })
  }
  return labels
}

// The tab strip, sidebar and multiple mounted chats share one immutable store snapshot.
const labelsBySnapshot = new WeakMap<Session[], Map<string, string>>()

/** Disambiguate siblings in creation order, before search, sorting or pagination. */
export function duplicateChatLabels(sessions: Session[]) {
  const cached = labelsBySnapshot.get(sessions)
  if (cached) return cached
  const families = new Map<string, typeof sessions>()
  for (const s of sessions) {
    if (s.system || s.continuityRootId || s.kind !== 'chat') continue
    const key = JSON.stringify([!!s.archived, !!s.virtual, s.parentId, wtKey(s.worktreePath || s.cwd), s.title])
    const family = families.get(key)
    if (family) family.push(s)
    else families.set(key, [s])
  }
  const labels = new Map<string, string>()
  for (const family of families.values()) {
    if (family.length < 2) continue
    family.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    family.forEach((s, i) => labels.set(s.id, s.title + ' №' + (i + 1)))
  }
  labelsBySnapshot.set(sessions, labels)
  return labels
}

/** A pasted-text preview has a tab, but its storage directory isn't a workspace. */
export function newChatDirectory(active: string | null, root?: Workspace) {
  return active && !isClipboardDirectory(active) ? active : root?.path ?? null
}

export function newChatPlace(cwd: string, workspace?: Workspace, tree?: Worktree, branch?: string | null, alias?: string) {
  const main = workspace && wtKey(cwd) === wtKey(workspace.path)
  if (main && workspace.kind === 'root') return { name: 'Общая папка', branch: '', shared: true }
  const name = workspace && (main || tree) ? alias || workspace.name : basename(cwd)
  return { name, branch: branch === null && tree?.branch ? 'Detached HEAD' : branch || tree?.branch || (tree && worktreeHead(tree)) || '', shared: false }
}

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

/** The sidebar uses actual parent links, never matching HEADs or comparison bases.
 * A missing or ambiguous parent leaves a normal top-level checkout in this project. */
export function worktreeLayout<T extends { path: string; wt?: Worktree }>(rows: readonly T[]) {
  const paths = new Map<string, T>()
  const branches = new Map<string, T | null>()
  for (const row of rows) {
    const w = row.wt
    if (!w?.branch || w.orphan || w.detached || w.available === false) continue
    paths.set(wtKey(row.path), row)
    branches.set(w.branch, branches.has(w.branch) ? null : row)
  }
  const parents = new Map<T, T>()
  for (const row of rows) {
    const w = row.wt
    if (!w?.branch || w.main || !paths.has(wtKey(row.path))) continue
    const saved = w.meta?.parentWorktree
    const origin = w.meta?.createdFrom
    const ref = origin?.ref?.startsWith('refs/heads/') && objectId(origin.commit)
      ? origin.ref.slice('refs/heads/'.length) : null
    const parent = saved ? paths.get(wtKey(saved)) : ref && branches.get(ref)
    if (parent && parent !== row && (!ref || parent.wt?.branch === ref)) parents.set(row, parent)
  }
  // Old metadata may contain a cycle. Detach just its members, not their children.
  const visited = new Set<T>()
  for (const row of rows) {
    const chain = new Map<T, number>()
    for (let item: T | undefined = row; item && !visited.has(item); item = parents.get(item)) {
      const first = chain.get(item)
      if (first != null) {
        for (const [member, index] of chain) if (index >= first) parents.delete(member)
        break
      }
      chain.set(item, chain.size)
    }
    for (const item of chain.keys()) visited.add(item)
  }
  const roots: T[] = []
  const children = new Map<T, T[]>()
  for (const row of rows) {
    const parent = parents.get(row)
    if (!parent) roots.push(row)
    else if (children.has(parent)) children.get(parent)!.push(row)
    else children.set(parent, [row])
  }
  const ancestors = (row: T) => {
    const result: T[] = []
    for (let p = parents.get(row); p; p = parents.get(p)) result.push(p)
    return result
  }
  return { roots, children, ancestors }
}

export function worktreeCaption(wt: Worktree) {
  const label = wt.meta?.label
  if (label && label !== wt.generatedLabel) return label
  return wt.branch || wt.path.split(/[\\/]/).filter(Boolean).at(-1) || wt.path
}
export function wtKey(cwd: string): string {
  const windows = /^[a-z]:[/\\]|^\\\\|^\/\//i.test(cwd)
  const key = windows ? cwd.replaceAll('\\', '/').toLowerCase() : cwd
  return key.replace(/\/+$/, '') || '/'
}

const rootsByList = new WeakMap<string[], { paths: string[]; roots: Map<string, string> }>()

export function containingWorktree(cwd: string, paths: string[]): string | null {
  if (!paths.length) return null
  let index = rootsByList.get(paths)
  // Callers can append or replace roots in place before the next lookup.
  const previous = index?.paths
  if (!index || !previous || previous.length !== paths.length || !paths.every((p, i) => previous[i] === p)) {
    const roots = new Map<string, string>()
    for (const path of paths) {
      const key = wtKey(path)
      if (!roots.has(key)) roots.set(key, path)
    }
    index = { paths: paths.slice(), roots }
    rootsByList.set(paths, index)
  }
  return lookupRoot(cwd, index.roots)
}

function lookupRoot(cwd: string, roots: Map<string, string>) {
  let key = wtKey(cwd)
  for (;;) {
    const match = roots.get(key)
    if (match !== undefined) return match
    const slash = key.lastIndexOf('/')
    if (slash < 0) return null
    if (slash === 0) return roots.get('/') ?? null
    key = key.slice(0, slash)
  }
}

type ChatPath = Pick<Session, 'cwd' | 'worktreePath' | 'worktreeKind' | 'workspaceId'>

/** Use the physical copy even if the session still points to an earlier project or branch. */
export function chatPlaces(workspaces: Workspace[], trees: Record<string, Worktree[]>, labels: Map<string, string>) {
  const projects = new Map(workspaces.map(ws => [ws.id, ws]))
  const direct = new Map(workspaces.map(ws => [wtKey(ws.path), ws]))
  const copies = new Map(Object.entries(trees).flatMap(([id, list]) => list.map(tree => [wtKey(tree.path), { id, tree }] as const)))
  const paths = new Map([...copies].map(([key, { tree }]) => [key, tree.path]))
  return (session: ChatPath & { branch?: string | null }) => {
    const recorded = session.worktreePath
    const root = recorded || lookupRoot(session.cwd, paths)
    const key = wtKey(root || session.cwd)
    const match = copies.get(key)
    const tree = match?.tree
    const workspace = projects.get(match?.id ?? '') ?? direct.get(key) ?? projects.get(session.workspaceId ?? '')
    const kind = tree ? tree.main ? 'main' : 'linked'
      : recorded && session.worktreeKind ? session.worktreeKind
      : root ? 'tree'
      : workspace?.kind === 'root' && wtKey(session.cwd) === wtKey(workspace.path) ? 'root' : 'folder'
    const name = workspace ? labels.get(workspace.id) || workspace.name : basename(root || session.cwd) || 'Вне проектов'
    const branch = tree ? tree.branch || worktreeHead(tree) : session.branch
    return { workspace, tree, root: root || session.cwd, kind, name, branch } as const
  }
}

export function chatLocation(session: ChatPath, workspaces: Workspace[], trees: Record<string, Worktree[]>) {
  const { workspace, tree, root, kind } = chatPlaces(workspaces, trees, new Map())(session)
  return { workspace, tree, root, kind }
}
