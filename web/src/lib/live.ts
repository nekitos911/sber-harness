import { createContext, useContext, useEffect, useState } from 'react'
import { useStore } from '../store'
import { ensureMessages } from '../ws'
import type { Session } from '../types'
import { cliLive, dur, sessionVisualState, STATE_LABEL } from './sessionState'
import { turnStartLabel } from './turnStart'
import { compressionActivity, isContextCompacting } from '../components/chat/contextCompaction'

/** Name of the tool the session is running right now (from its transcript, when loaded). */
export function useCurrentTool(s: Session) {
  const running = s.kind === 'chat' && s.status === 'running'
  useEffect(() => { if (running) ensureMessages(s.id) }, [running, s.id])
  return useStore((st) => {
    if (!running) return ''
    const list = st.messages[s.id]
    if (!list) return ''
    for (let i = list.length - 1; i >= 0 && i >= list.length - 40; i--) {
      const m = list[i]
      if (m.kind === 'tool' && m.tool) return m.tool.status === 'running' ? m.tool.name : ''
    }
    return ''
  })
}

export const TabVisible = createContext(true)
const ticks = new Set<() => void>()
let timer: number | undefined

/** One browser timer for visible clocks. Reading Date.now() when a tab returns catches it up immediately. */
function useSecondTick(on: boolean) {
  const visible = useContext(TabVisible)
  const [, tick] = useState(0)
  useEffect(() => {
    if (!on || !visible) return
    const update = () => tick(n => n + 1)
    ticks.add(update)
    timer ??= window.setInterval(() => ticks.forEach(fn => fn()), 1000)
    return () => {
      ticks.delete(update)
      if (!ticks.size) {
        window.clearInterval(timer)
        timer = undefined
      }
    }
  }, [on, visible])
}

/** Whole seconds left until `at` (a start the harness will retry by itself), ticking; 0 once due or unset. */
export function useCountdown(at: number | null | undefined) {
  const left = at ? Math.ceil((at - Date.now()) / 1000) : 0
  useSecondTick(left > 0)
  return Math.max(0, left)
}

export function useCliLive(s: Session) {
  return cliLive(s)
}

/** Seconds since `since`, ticking every second while `on` (cold starts take 30-60 s, a 30 s clock is too coarse). */
export function useElapsed(since: number, on: boolean) {
  useSecondTick(on)
  return on ? Math.max(0, Math.round((Date.now() - since) / 1000)) : 0
}

/** When the current turn started: its user message (transcript loaded for running sessions), else 0. */
export function useTurnStart(s: Session) {
  return useStore((st) => {
    if (s.status !== 'running') return 0
    const list = st.messages[s.id]
    for (let i = (list?.length ?? 0) - 1; i >= 0; i--) if (list![i].kind === 'user') return list![i].at
    return 0
  })
}

/** Words for a session's state with a ticking clock where time matters; '' for idle (rows show model and age). */
export function useStateLine(s: Session) {
  const v = sessionVisualState(s)
  const start = useTurnStart(s)
  useSecondTick(v === 'running' || v === 'starting' || v === 'stalled')
  const now = Date.now()
  if (isContextCompacting(s) && !s.stopping) return compressionActivity(s.compression, now)
  if (v === 'running') return start ? `работает · ${dur(now - start)}` : 'работает'
  if (v === 'starting') return `${turnStartLabel(s).toLowerCase()} · ${dur(now - (s.turnStartedAt ?? s.lastActivityAt))}`
  if (v === 'stalled') return `нет вывода ${dur(now - (s.lastEventAt ?? s.lastActivityAt))}`
  return v === 'idle' || v === 'terminal' ? '' : STATE_LABEL[v]
}

/** The current turn can be waiting on an existing ACP connection. */
export function useStartingLabel(s: Session) {
  const starting = s.status === 'running' && s.phase === 'starting'
  const sec = useElapsed(s.turnStartedAt ?? s.lastActivityAt, starting)
  if (starting && isContextCompacting(s) && !s.stopping) return compressionActivity(s.compression)
  if (starting && s.startWait) return `Ждёт своей очереди на запуск (${s.startWait}-й): агенты стартуют по очереди, чтобы не перегружать машину`
  return starting ? `${turnStartLabel(s)} · ${sec} с${s.startNote ? ' — ' + s.startNote : ''}` : ''
}
