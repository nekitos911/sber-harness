import type { Session, Workspace, Worktree } from '../types.ts'
import { sidebarFamily } from './sidebarAgents.ts'
import { containingWorktree, wtKey } from './workContext.ts'

export function tokenTotals(sessions: Session[]) {
  let input = 0, output = 0, count = 0, knownIn = 0, knownOut = 0, complete = 0
  for (const s of sessions) {
    if (s.kind !== 'chat' || s.virtual) continue
    count++
    // The server also writes zero when the provider omits a counter.
    const hasIn = Number.isSafeInteger(s.tokensIn) && s.tokensIn > 0
    const hasOut = Number.isSafeInteger(s.tokensOut) && s.tokensOut > 0
    if (hasIn) { input += s.tokensIn; knownIn++ }
    if (hasOut) { output += s.tokensOut; knownOut++ }
    if (hasIn && hasOut) complete++
  }
  const amount = (value: number, known: number) => ({ value: value || null, partial: value > 0 && known < count })
  return { count, input: amount(input, knownIn), output: amount(output, knownOut), total: amount(input + output, complete) }
}

export type TokenTotals = ReturnType<typeof tokenTotals>

export function tokenBreakdown(sessions: Session[], activeId: string | null, cwd: string | null,
  workspaces: Workspace[], trees: Record<string, Worktree[]>) {
  const chats = sessions.filter(s => s.kind === 'chat')
  const active = chats.find(s => s.id === activeId)
  const { kids } = sidebarFamily(chats, [], true)
  const parents = new Map<string, string>()
  for (const [id, children] of kids) for (const child of children) parents.set(child.id, id)
  const members = new Set<string>()
  if (active) members.add(active.id)
  for (const id of members) {
    const parent = parents.get(id)
    if (parent) members.add(parent)
    for (const child of kids.get(id) ?? []) members.add(child.id)
  }

  const owners = new Map<string, string>()
  for (const [id, list] of Object.entries(trees)) for (const tree of list) owners.set(wtKey(tree.path), id)
  for (const ws of workspaces) owners.set(wtKey(ws.path), ws.id)
  const paths = [...owners.keys()]
  const projectOf = (path: string, session?: Session) => {
    const root = session?.worktreePath || containingWorktree(path, paths)
    return (root && owners.get(wtKey(root))) || session?.workspaceId || null
  }
  const current = active ? projectOf(active.cwd, active) : cwd ? projectOf(cwd) : null
  const byProject = new Map<string | null, Session[]>()
  if (current) byProject.set(current, [])
  const names = new Map(workspaces.map(ws => [ws.id, ws.name]))
  const team: Session[] = []
  for (const s of chats) {
    if (s.virtual) continue
    if (members.has(s.id)) team.push(s)
    const id = projectOf(s.cwd, s)
    const group = byProject.get(id)
    if (group) group.push(s)
    else byProject.set(id, [s])
  }
  const projects = Array.from(byProject, ([id, rows]) => ({
    id, name: id ? names.get(id) ?? id : 'Без проекта', usage: tokenTotals(rows),
  })).sort((a, b) => (b.usage.total.value ?? 0) - (a.usage.total.value ?? 0))
  return { active, team, projects, project: current ? projects.find(p => p.id === current) : undefined }
}

export function tokenThreshold(text: string) {
  const n = Number(text)
  return /^\d+$/.test(text) && Number.isSafeInteger(n) && n > 0 ? n : null
}
