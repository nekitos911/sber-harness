import type { Settings, ShellProfile, Workspace } from '../../types'

type Terminal = NonNullable<Settings['terminal']>

export function toggleWorkArea(value: string, example: string) {
  const lines = value.split('\n')
  if (lines.includes(example)) return lines.filter(line => line !== example).join('\n')
  const next = value + (value && !value.endsWith('\n') ? '\n' : '') + example
  return next.length <= 1000 ? next : value
}

export function terminalOptions(terminal: Terminal, profiles: ShellProfile[], workspaceId?: string) {
  const value = (workspaceId ? terminal.byWorkspace[workspaceId] : terminal.defaultProfile) ?? ''
  const inherited = profiles.find(p => p.id === terminal.defaultProfile)?.label
  const label = workspaceId ? (inherited ? 'Как в общих настройках · ' + inherited : 'Как в общих настройках') : 'Автоматически'
  const options = [{ value: '', label }, ...profiles.map(p => ({ value: p.id, label: p.label }))]
  return { value, options: value && !profiles.some(p => p.id === value)
    ? [...options, { value, label: value + ' · недоступна', disabled: true }] : options }
}

export function withTerminalProfile(terminal: Terminal, value: string, workspaceId?: string): Terminal {
  return workspaceId
    ? { ...terminal, byWorkspace: { ...terminal.byWorkspace, [workspaceId]: value || null } }
    : { ...terminal, defaultProfile: value || null }
}

export function settingsProjects(workspaces: Workspace[]) {
  return workspaces.filter(w => !w.kind || w.kind === 'repo')
}
