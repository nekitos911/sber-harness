import type { Worktree } from '../types'
import { wtKey } from './workContext.ts'

export const sameJson = (a: unknown, b: unknown) => a !== undefined && JSON.stringify(a) === JSON.stringify(b)

export function createWorktreeLoader(
  read: (id: string, enrich: boolean) => Promise<Worktree[]>,
  current: (id: string) => Worktree[] | undefined,
  publish: (changes: Record<string, Worktree[]>) => void,
) {
  const pending = new Map<string, { fast?: Promise<boolean>; enrich?: Promise<boolean> }>()
  const errors = new Set<string>()
  const listeners = new Set<() => void>()
  const ready = new Map<string, Worktree[]>()
  let flush: Promise<void> | undefined

  function error(id: string, failed: boolean) {
    if (failed === errors.has(id)) return
    if (failed) errors.add(id)
    else errors.delete(id)
    for (const listener of listeners) listener()
  }

  async function request(id: string, enrich: boolean) {
    error(id, false)
    try {
      const list = await read(id, enrich)
      if (!Array.isArray(list)) throw new Error('Invalid worktree list')
      const previous = current(id)
      const byPath = new Map((previous ?? []).map(w => [wtKey(w.path), w]))
      const next = enrich ? list : list.map(w => {
        const old = byPath.get(wtKey(w.path))
        return old && old.head === w.head && old.branch === w.branch && old.available !== false && w.available !== false && w.dirty == null
          ? { ...w, dirty: old.dirty, ahead: old.ahead } : w
      })
      if (!sameJson(previous, next)) {
        ready.set(id, next)
        // Publish nearby completions together without waiting for the slowest project.
        flush ??= new Promise<void>(resolve => setTimeout(() => {
          const changes = Object.fromEntries(ready)
          ready.clear()
          flush = undefined
          publish(changes)
          resolve()
        }, 16))
        await flush
      }
      return true
    } catch {
      error(id, current(id) === undefined)
      return false
    }
  }

  function load(id: string, mode: 'fast' | 'enrich' | 'sidebar') {
    const jobs = pending.get(id) ?? {}
    pending.set(id, jobs)
    const clean = () => {
      if (!jobs.fast && !jobs.enrich) pending.delete(id)
    }
    if (mode === 'fast' && jobs.fast) return jobs.fast
    if (jobs.enrich && mode !== 'fast') return jobs.enrich
    if (mode !== 'enrich' && !jobs.fast) {
      // An explicit refresh can follow a mutation during enrichment.
      const fast = jobs.enrich ? jobs.enrich.then(() => request(id, false)) : request(id, false)
      jobs.fast = fast.finally(() => { delete jobs.fast; clean() })
    }
    if (mode === 'fast') return jobs.fast!
    // The enriched response can only follow the fast response for this project.
    jobs.enrich = Promise.resolve(jobs.fast).then(ok => {
      if (mode === 'sidebar' && (!ok || !current(id)?.length)) return false
      return request(id, true)
    }).finally(() => { delete jobs.enrich; clean() })
    return jobs.enrich
  }

  return {
    load,
    failed: (id: string) => errors.has(id),
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
