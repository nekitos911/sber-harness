import { getState, setState, toast } from './store'
import { gitSuggestion, settingsSections } from './lib/apiShapes'

const token = document.querySelector<HTMLMetaElement>('meta[name="harness-token"]')?.content ?? ''

export class ApiError extends Error {
  status: number
  data: unknown // the parsed error body (e.g. a 409 with { dirty, ahead, running })
  readonly responseLost: boolean
  constructor(message: string, status: number, data: unknown = null, responseLost = false) {
    super(message)
    this.status = status
    this.data = data
    this.responseLost = responseLost
  }
}

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

export interface ApiOpts { jobId?: string; timeoutMs?: number; allowDisconnected?: boolean; signal?: AbortSignal; visibleHistory?: () => boolean; steerAdmissionVersion?: string }

// The local HTTP/1.1 listener shares Chromium's per-origin connections.
// Keep capacity for messages and receipts even while several tabs load history.
// A request holds its place through the response body, not just its headers.
const waitingReads = new Map<() => void, ApiOpts['visibleHistory']>()
let activeReads = 0

// A tab that was loading in the background may now be visible. Admit at most
// one extra first page, leaving a connection for sending or checking a receipt.
export function resumeVisibleHistory() {
  if (activeReads !== 4) return
  for (const [start, visible] of waitingReads) {
    if (visible?.()) { start(); return }
  }
}

async function limitedRead<T>(request: () => Promise<T>, signal?: AbortSignal, visible?: ApiOpts['visibleHistory']): Promise<T> {
  signal?.throwIfAborted()
  if (activeReads < 4 || (activeReads === 4 && visible?.())) activeReads++
  else await new Promise<void>((resolve, reject) => {
    const resume = () => {
      waitingReads.delete(resume)
      activeReads++
      signal?.removeEventListener('abort', cancel)
      resolve()
    }
    const cancel = () => {
      if (waitingReads.delete(resume)) reject(signal?.reason)
    }
    waitingReads.set(resume, visible)
    signal?.addEventListener('abort', cancel, { once: true })
  })
  try {
    signal?.throwIfAborted()
    return await request()
  } finally {
    activeReads--
    if (activeReads < 4) waitingReads.keys().next().value?.()
    resumeVisibleHistory()
  }
}

export async function api<T>(method: Method, path: string, body?: unknown, opts?: ApiOpts): Promise<T> {
  // No socket = the server is down or unreachable: say so at once instead of a slow network failure.
  if (method !== 'GET' && !opts?.allowDisconnected && getState().conn === 'closed') throw new ApiError('Нет связи с сервером', 0)
  const headers: Record<string, string> = { 'x-harness-token': token }
  const raw = body instanceof Blob // a pasted image goes as bytes (with its own type), not JSON
  if (body !== undefined) headers['content-type'] = raw ? body.type : 'application/json'
  if (opts?.jobId) headers['x-job-id'] = opts.jobId
  if (opts?.steerAdmissionVersion) headers['x-steer-admission-version'] = opts.steerAdmissionVersion
  let res: Response
  let text: string
  try {
    const timeout = opts?.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined
    const signal = opts?.signal && timeout ? AbortSignal.any([opts.signal, timeout]) : opts?.signal ?? timeout
    const request = async () => {
      const response = await fetch(`/api${path}`, {
        method, headers, signal,
        body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
      })
      return { response, text: await response.text() }
    }
    const background = method === 'GET' && path !== '/state' && !/^\/sessions\/[^/]+\/delivery\//.test(path)
    const result = await (background ? limitedRead(request, signal, opts?.visibleHistory) : request())
    // A retired transcript response must not invalidate the current socket's credentials.
    if (opts?.visibleHistory) signal?.throwIfAborted()
    res = result.response
    text = result.text
  } catch {
    throw new ApiError('Связь с сервером прервалась или истёк срок ожидания', 0, null, true)
  }
  let data: unknown = null
  if (text) {
    try { data = JSON.parse(text) } catch { data = text }
  }
  if (res.status === 401) {
    // The page holds the token of a previous server run; only a reload picks up the new one.
    setState({ authExpired: true })
    throw new ApiError('Сервер перезапущен — обновите страницу', 401)
  }
  if (!res.ok) {
    const err = data && typeof data === 'object' && 'error' in data ? String(data.error) : `HTTP ${res.status}`
    throw new ApiError(err, res.status, data)
  }
  if (path === '/settings' && data !== null) return settingsSections(data) as T
  if (method === 'GET' && path.startsWith('/git/suggest?')) return gitSuggestion(data) as T
  return data as T
}

/** Like api(), but reports the error as a toast and resolves to undefined. */
export async function tryApi<T>(method: Method, path: string, body?: unknown, opts?: ApiOpts): Promise<T | undefined> {
  try {
    return await api<T>(method, path, body, opts)
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 401)) toast(errorText(e), 'error')
    return undefined
  }
}

/** A binary GET (images) as an object URL; the caller revokes it. */
export function apiBlobUrl(path: string): Promise<string> {
  return limitedRead(() => fetchBlobUrl(path))
}

async function fetchBlobUrl(path: string): Promise<string> {
  let res: Response
  try {
    res = await fetch(`/api${path}`, { headers: { 'x-harness-token': token } })
  } catch {
    throw new ApiError('Сервер недоступен', 0)
  }
  if (!res.ok) {
    const data = await res.json().catch(() => null)
    throw new ApiError(data?.error ?? `HTTP ${res.status}`, res.status, data)
  }
  return URL.createObjectURL(await res.blob())
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

export function isSystemFailure(e: unknown) {
  if (!(e instanceof ApiError) || !e.data || typeof e.data !== 'object' || !('code' in e.data)) return false
  return e.data.code === 'ELEVATION_REQUIRED' || e.data.code === 'ACCESS_DENIED' || e.data.code === 'RESOURCE_BUSY'
}

export function qs(params: Record<string, string | number | null | undefined>) {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) p.set(k, String(v))
  return `?${p}`
}

export const wsUrl = () =>
  `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?token=${encodeURIComponent(token)}`
