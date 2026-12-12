import { ApiError, errorText, isSystemFailure } from '../api'
import { getState, setState, toast, useStore } from '../store'

const newId = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `job-${Date.now()}-${Math.random().toString(36).slice(2)}`)

/** Register a job (its id goes to the server as x-job-id; WS `job` events fill in the step). */
export function startJob(label: string, inline = false, actionKey?: string): string {
  const id = newId()
  setState((s) => ({ jobs: [...s.jobs, { id, label, step: null, started: Date.now(), error: null, inline, actionKey }] }))
  return id
}

export function endJob(id: string) {
  earlyResults.delete(id)
  setState((s) => ({ jobs: s.jobs.filter((j) => j.id !== id) }))
}

/**
 * A long operation with visible progress: a toast «Создаю рабочее дерево… 3 с» with the server's steps, gone when done;
 * on failure it stays with the error. The initiating control can retry with its own inputs and success handling.
 */
export async function runJob<T>(label: string, fn: (jobId: string) => Promise<T>): Promise<T | undefined> {
  const id = startJob(label)
  try {
    const res = await fn(id)
    endJob(id)
    return res
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) { endJob(id); return undefined } // the auth card explains it
    setState((s) => ({ jobs: s.jobs.map((j) => (j.id === id ? { ...j, error: errorText(e) } : j)) }))
    return undefined
  }
}

const actionStorage = 'harness.pending-actions'
const unknownText = 'Результат не подтверждён. Проверьте текущее состояние перед повтором.'
let unconfirmed: Record<string, string> = {}
try { unconfirmed = Object.assign(Object.create(null), JSON.parse(sessionStorage.getItem(actionStorage) ?? '{}')) } catch { /* storage unavailable */ }

function saveUnconfirmed(key: string, label?: string) {
  if (label === undefined) delete unconfirmed[key]
  else unconfirmed[key] = label
  try { sessionStorage.setItem(actionStorage, JSON.stringify(unconfirmed)) } catch { /* guarded in this page */ }
}

function reportUnconfirmed(key: string, label: string, details?: string) {
  const id = startJob(label, false, key)
  setState((s) => ({ jobs: s.jobs.map((j) => j.id === id ? {
    ...j,
    error: details ? `${unknownText} ${details}` : unknownText,
    acknowledge: () => { saveUnconfirmed(key); endJob(id) },
  } : j) }))
}

export function restoreUnconfirmedActions() {
  for (const [key, label] of Object.entries(unconfirmed)) reportUnconfirmed(key, label)
}

export const useActionJob = (key: string) => useStore((s) => s.jobs.find((j) => j.actionKey === key))

/** Shared across entry points to the same operation. A lost response to an unsafe write requires reconciliation. */
export async function runAction<T>(key: string, label: string, fn: (jobId: string, deferConfirmation: () => () => void) => Promise<T>, options: {
  inline?: boolean; confirmOutcome?: boolean; onError?: (error: string) => void
} = {}): Promise<T | undefined> {
  const active = getState().jobs.find((j) => j.actionKey === key)
  if (active) {
    if (active.error) options.onError?.(active.error)
    return undefined
  }
  const id = startJob(label, options.inline, key)
  if (options.confirmOutcome) saveUnconfirmed(key, label)
  let unclear: string | null = null
  let deferred = false
  try {
    return await fn(id, () => {
      deferred = true
      return () => saveUnconfirmed(key)
    })
  } catch (e) {
    const reason = errorText(e)
    if (options.confirmOutcome && e instanceof ApiError && (e.responseLost || (e.status >= 500 && !isSystemFailure(e)))) unclear = reason
    const message = unclear === null ? reason : `${unknownText} ${reason}`
    if (options.onError) options.onError(message)
    else if (unclear === null && !(e instanceof ApiError && e.status === 401)) toast(message, 'error')
    return undefined
  } finally {
    endJob(id)
    if (unclear !== null) reportUnconfirmed(key, label, unclear)
    else if (options.confirmOutcome && !deferred) saveUnconfirmed(key)
  }
}

// Jobs that outlive their request (a commit through the agent ends when its turn ends): told when the job is done.
type JobResult = { error?: string } & Record<string, unknown>
const watchers = new Map<string, (ev: JobResult) => void>()
const earlyResults = new Map<string, JobResult>()
export function watchJob(id: string, cb: (ev: never) => void) {
  const receive = cb as (ev: JobResult) => void
  const finished = earlyResults.get(id)
  if (finished) { earlyResults.delete(id); receive(finished) }
  else watchers.set(id, receive)
}

/** WS `{ t: 'job', id, title, step, progress?: { done, total }, done?, error? }` (server/jobs.js). */
export function applyJobEvent(ev: { id: string; title?: string; step?: string | null; progress?: { done: number; total: number }; done?: boolean; error?: string } & Record<string, unknown>) {
  if (ev.done && watchers.has(ev.id)) { const w = watchers.get(ev.id)!; watchers.delete(ev.id); w(ev) }
  if (!getState().jobs.some((j) => j.id === ev.id)) return
  if (ev.done) {
    // A held job can finish over WS before its HTTP response reaches the caller.
    if (ev.result) earlyResults.set(ev.id, ev)
    return
  }
  const step = ev.step ? (ev.progress ? `${ev.step} ${ev.progress.done}/${ev.progress.total}` : ev.step) : null
  setState((s) => ({ jobs: s.jobs.map((j) => (j.id === ev.id ? { ...j, label: j.label || ev.title || '', step: step ?? j.step } : j)) }))
}

/** The server's current step of a job shown inline (a dialog's submit button). */
export const useJobStep = (id: string | null) => useStore((s) => (id ? s.jobs.find((j) => j.id === id)?.step ?? null : null))
