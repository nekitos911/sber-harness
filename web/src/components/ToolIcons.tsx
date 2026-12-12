import { memo, useState, useEffect } from 'react'
import { Bot, SquareTerminal } from 'lucide-react'
import { useStore } from '../store'
import type { Session } from '../types'
import { StatusIcon } from './bits'
import gigacode from '../icons/giga-desktop.svg'
import { api } from '../api'
import bash from '../icons/bash.svg'
import zsh from '../icons/zsh.svg'
import powershell from '../icons/powershell.svg'

const fallback: Record<string, string> = { bash, zsh, pwsh: powershell, powershell }
let cache: Record<string, string> | undefined

let pending: Promise<Record<string, string>> | undefined
export function useTerminalIcons() {
  const shells = useStore(st => st.shellProfiles)
  const [icons, setIcons] = useState(cache ?? fallback)
  useEffect(() => {
    if (cache || !shells.length) return
    let mounted = true
    pending ??= api<Record<string, string>>('GET', '/terminal-icons').finally(() => { pending = undefined })
    pending.then(found => {
      cache = { ...fallback, ...found }
      if (mounted) setIcons(cache)
    }).catch(() => {})
    return () => { mounted = false }
  }, [shells])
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
