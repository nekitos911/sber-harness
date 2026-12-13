import type { Workspace } from '../types'

export function taskProject(ws?: Workspace): ws is Workspace {
  return !!ws && (!ws.kind || ws.kind === 'repo')
}

export function taskLocation(workspaces: Workspace[], workspaceId?: string | null) {
  if (!workspaceId) return workspaces.some(w => w.kind === 'root') ? { location: 'root' as const } : {}
  if (!taskProject(workspaces.find(w => w.id === workspaceId))) throw new Error('Выберите доступный проект в карточке задачи.')
  return { workspaceId }
}
