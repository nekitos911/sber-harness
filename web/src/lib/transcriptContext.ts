import { useEffect, useMemo, useState } from 'react'
import { useStore } from '../store'
import { ensureMessages, loadTranscriptContext } from '../ws'
import type { Message, Session } from '../types'

/** Only views that use evidence from before the live tail request this projection. */
export function useTranscriptContext(sessions: Session[], load: boolean) {
  const ids = load ? JSON.stringify(sessions.map((s) => s.id)) : '[]'
  const revision = load ? sessions.map((s) => `${s.status}:${s.waitingFor ?? ''}:${s.finishedAt ?? ''}`).join(',') : ''
  const liveIds = load ? JSON.stringify(sessions.filter((s) => s.status === 'running' || s.waitingFor || s.bgShells?.length).map((s) => s.id)) : '[]'
  const conn = useStore((s) => s.conn)
  const tails = useStore((s) => s.messages)
  const refs = useStore((s) => s.transcripts)
  const [context, setContext] = useState<{ ids: string; lists: Record<string, Message[]> }>()
  useEffect(() => {
    let active = true
    if (ids === '[]' || conn !== 'open') return
    const list = JSON.parse(ids) as string[]
    void Promise.all(list.map(async (id) => {
      try { return [id, await loadTranscriptContext(id)] as const } catch { return [id, [] as Message[]] as const }
    })).then((rows) => { if (active) setContext({ ids, lists: Object.fromEntries(rows) }) })
    return () => { active = false }
  }, [ids, revision, conn])

  useEffect(() => {
    if (conn === 'open') for (const id of JSON.parse(liveIds) as string[]) ensureMessages(id)
  }, [liveIds, conn])

  return useMemo(() => Object.fromEntries(sessions.map((s) => {
    const full = context?.ids === ids ? context.lists[s.id] ?? [] : []
    const ordered = [...full, ...(refs[s.id]?.refs ?? []), ...(tails[s.id] ?? [])]
    const first = refs[s.id]?.first
    if (first) ordered.unshift(first)
    return [s.id, [...new Map(ordered.map((m) => [m.id, m])).values()]]
  })), [sessions, ids, context, tails, refs])
}
