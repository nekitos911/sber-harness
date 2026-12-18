import { memo, useSyncExternalStore, useEffect } from 'react'
import { Bot, SquareTerminal } from 'lucide-react'
import { useStore } from '../store'
import type { Session } from '../types'
import { StatusIcon } from './bits'
import gigacode from '../icons/giga-desktop.svg'
import { api } from '../api'
import bash from '../icons/bash.svg'
import zsh from '../icons/zsh.svg'
import pwsh from '../icons/powershell.svg'
import powershell from '../icons/windows-powershell.svg'
import cmd from '../icons/cmd.svg'
import gitBash from '../icons/git-bash.svg'
import { loadDraft, saveDraft } from '../lib/draft'

const windows = {
  powershell,
  pwsh,
  cmd,
  'git-bash': gitBash,
}
const key = 'terminal-icons'
function nativeIcons(data: Record<string, string> | null) {
  const icons: Record<string, string> = {}
  for (const id of Object.keys(windows)) {
    const png = data?.[id]
    if (typeof png === 'string' && png.length < 256 * 1024 && png.startsWith('data:image/png;base64,iVBORw0KGgo')) icons[id] = png
  }
  return icons
}
const native = nativeIcons(loadDraft(key))
let cache: Record<string, string> = { bash, zsh, sh: cmd, ...windows, ...native }
const listeners = new Set<() => void>()
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
let pending = false, nextCheck = 0

async function loadIcons(ids: string[], retry = true) {
  if (pending || Date.now() < nextCheck || !listeners.size) return
  pending = true
  const found = await api<Record<string, string>>('GET', '/terminal-icons').then(nativeIcons).catch(() => ({}))
  pending = false
  if (Object.keys(found).length) {
    Object.assign(native, found)
    cache = { ...cache, ...found }
    saveDraft(key, native)
    listeners.forEach(fn => fn())
  }
  const partial = ids.some(id => !Object.hasOwn(found, id))
  nextCheck = Date.now() + (partial ? 15000 : 300000)
  if (partial && retry) window.setTimeout(() => void loadIcons(ids, false), 15100)
}

export function useTerminalIcons() {
  const profiles = useStore(st => st.conn === 'open' ? st.shellProfiles.filter(p => Object.hasOwn(windows, p.id)).map(p => p.id).join(',') : '')
  const icons = useSyncExternalStore(subscribe, () => cache)
  useEffect(() => {
    if (profiles) void loadIcons(profiles.split(','))
  }, [profiles])
  return icons
}

export function TerminalIcon({ session }: { session: Session }) {
  const icons = useTerminalIcons()
  const shell = useStore(st => st.shell)
  const name = shell.split(/[\\/]/).pop()?.toLowerCase().replace(/\.exe$/, '') ?? ''
  const src = icons[session.shellProfile ?? name]
  return src ? <img src={src} width={14} height={14} alt="" /> : <SquareTerminal />
}

export const SessionTabIcon = memo(function SessionTabIcon({ session }: { session: Session }) {
  if (session.kind === 'terminal') return <TerminalIcon session={session} />
  return <span className="session-tab-icon">
    {(session.status !== 'idle' || session.executionQueued || session.waitingFor || !!session.bgShells?.length) && <StatusIcon session={session} />}
    {session.launcherId === 'gigacode' || session.agent === 'gigacode'
      ? <img src={gigacode} width={14} height={14} alt="" /> : <Bot size={14} aria-hidden />}
  </span>
})
