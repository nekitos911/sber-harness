import type { Session, Worktree } from '../types'
import { containingWorktree, wtKey } from './workContext.ts'

export function teamTreeLinks(team: Session[], inventories: Record<string, Worktree[]>) {
  const byTree = new Map<Worktree, Session[]>()
  const unlisted: Session[] = []
  if (!team.length) return { byTree, unlisted }
  const trees = Object.values(inventories).flat()
  const paths = trees.map(tree => tree.path)
  const byPath = new Map(trees.map(tree => [wtKey(tree.path), tree]))
  for (const chat of team) {
    // A recorded root wins even while Git is refreshing the list of trees.
    const root = chat.worktreePath || containingWorktree(chat.cwd, paths)
    if (!root) continue
    const tree = byPath.get(wtKey(root))
    if (!tree) unlisted.push(chat)
    else if (byTree.has(tree)) byTree.get(tree)!.push(chat)
    else byTree.set(tree, [chat])
  }
  return { byTree, unlisted }
}
