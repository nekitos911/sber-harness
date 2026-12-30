import { useSyncExternalStore } from 'react'
import { api, ApiError, errorText } from '../api'
import { getState, sessionContinuityId, subscribe } from '../store'
import type { Message, MessageReply, PlanDelivery, Session } from '../types'

export type DeliveryMode = 'queue' | 'steer'

export type UserMessageIntent = 'info' | 'clarification' | 'conversation'
type State = NonNullable<Message['deliveryState']>
interface Receipt extends PlanDelivery { id: string; clientMessageId: string; state: State; via?: 'mcp'; turnOutcome?: Message['turnOutcome'] }
type RoutingStatus = 'pending' | 'interrupted' | 'selection_required' | 'routed' | 'unknown_delivery' | 'cancelled' | 'rejected'
interface DeliveryResponse {
  queued?: boolean
  resolvedIntakeId?: string
  jumped?: boolean
  receipt?: Receipt
  answered?: boolean
  questionId?: string
  wait?: string | null
  sessionId?: string
  routingStatus?: RoutingStatus
  routing?: { state?: string; reason?: string } | null
}

export interface Outgoing {
  id: string
  createdAt?: number
  restored?: boolean
  sessionId: string
  text: string
  cut?: boolean
  deliveryMode?: DeliveryMode
  intent?: UserMessageIntent
  replyTo?: string
  replyQuote?: string
  force?: boolean
  error: string | null
  checking: boolean | 'receipt'
  cancelling?: boolean
  receipt?: Receipt
  wait?: string | null
  targetId?: string
  routingStatus?: RoutingStatus
  routingReason?: string
  legacyAccepted?: boolean
  localOnly?: boolean
}

const storageKey = 'harness.outbox'
const entryPrefix = storageKey + '.entry.'
const statusKey = (id: string) => storageKey + '.status.' + id
const withdrawnPrefix = storageKey + '.withdrawn.'
const legacyIds = new Set<string>()
let lastCreatedAt = 0
const requestOptions = { timeoutMs: 5000, allowDisconnected: true }
// A receipt is a local read. One slow check must not multiply the send
// timeout by every remaining probe.
const receiptBudgetMs = 4200
const receiptReadMs = 2000

export const deliveryWaitLabel = (wait?: string | null) => ({
  recovery: 'Ждёт сверки ACP',
  review: 'Ждёт сверки результата предыдущего хода',
  cli_ownership: 'В очереди до подтверждённой передачи управления',
  answer: 'Ждёт ответа на вопрос',
  permission: 'Ждёт решения по разрешению',
  auth: 'Ждёт входа в CLI',
  stop: 'Ждёт завершения остановки',
  retry: 'Ждёт повторного запуска',
  start: 'Ждёт запуска агента',
  slot: 'Ждёт свободного слота запуска',
  admission: 'В очереди на запуск',
  compression: 'Ждёт завершения сжатия контекста',
  sandbox: 'Приостановлена из-за ошибки песочницы',
  paused: 'Очередь приостановлена',
  tool_reply: 'Ждёт ответа инструмента Harness или следующего хода',
  turn: 'В очереди',
}[wait ?? ''] ?? 'Сохранено в очереди')

type Saved = Outgoing & { skipped?: boolean }

function readSaved(key: string) {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') }
  catch { return null }
}

function restore(o: Saved): Outgoing | null {
  if (!o?.id || !o.sessionId || typeof o.text !== 'string' ||
      (o.skipped === true && !o.receipt && !o.routingStatus && !o.legacyAccepted)) return null
  const status = readSaved(statusKey(o.id))
  const saved = status ? { ...o, ...status } as Outgoing : o
  return { ...saved, restored: true, checking: false, cancelling: false,
    error: saved.receipt || saved.routingStatus || saved.legacyAccepted || saved.localOnly
      ? null : 'Приём сообщения не подтверждён' }
}

function loadOutbox(rememberLegacy = true): Outgoing[] {
  try {
    const entries = new Map<string, Outgoing>()
    const saved = readSaved(storageKey)
    if (Array.isArray(saved)) for (const o of saved) {
      if (!o?.id || localStorage.getItem(withdrawnPrefix + o.id) !== null) continue
      const item = restore(o)
      if (!item) continue
      if (rememberLegacy) legacyIds.add(item.id)
      entries.set(item.id, item)
    }
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key?.startsWith(entryPrefix)) continue
      const item = restore(readSaved(key))
      if (item) entries.set(item.id, item)
    }
    return [...entries.values()].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
  } catch { return [] }
}

let list: Outgoing[] = loadOutbox()
const subs = new Set<() => void>()
const active = new Set<string>()
const invalidated = new Set<string>()
type PendingReceipt = { signals: number; matchedSignal: boolean; scheduled: boolean; requested: boolean; watching: boolean }
const pendingReceipts = new Map<string, PendingReceipt>()
function trackReceipt(id: string) {
  const pending = pendingReceipts.get(id) ?? { signals: 0, matchedSignal: false, scheduled: false, requested: false, watching: false }
  pendingReceipts.set(id, pending)
  return pending
}
// A reload restores text, never permission to start a new POST.
const waitingHere = new Set<string>()
const put = (next: Outgoing[]) => {
  list = next
  subs.forEach((f) => f())
}
const find = (id: string) => list.find((o) => o.id === id)

export class OutboxStorageError extends Error {
  constructor() {
    super('Не удалось сохранить исходящее сообщение в браузере.')
    this.name = 'OutboxStorageError'
  }
}

// The entry key grants existence. A status write racing with a withdrawal
// cannot recreate the entry or introduce a second copy of its text.
function savedStatus(o: Outgoing) {
  return JSON.stringify({ localOnly: o.localOnly, receipt: o.receipt ?? null, wait: o.wait ?? null,
    targetId: o.targetId ?? null, routingStatus: o.routingStatus ?? null, routingReason: o.routingReason ?? null,
    legacyAccepted: o.legacyAccepted ?? false })
}

function isSaved(id: string) {
  return legacyIds.has(id) ? localStorage.getItem(withdrawnPrefix + id) === null : localStorage.getItem(entryPrefix + id) !== null
}

function patch(id: string, fields: Partial<Outgoing>, beforePost = false) {
  const current = find(id)
  if (!current) return false
  const next = { ...current, ...fields }
  const status = savedStatus(next)
  if (status !== savedStatus(current)) {
    try {
      if (!isSaved(id)) return false
      localStorage.setItem(statusKey(id), status)
      if (!isSaved(id)) { localStorage.removeItem(statusKey(id)); return false }
    } catch {
      if (beforePost) return false
    }
  }
  put(list.map(o => o.id === id ? next : o))
  return true
}

function forget(id: string) {
  pendingReceipts.delete(id)
  waitingHere.delete(id)
  put(list.filter(item => item.id !== id))
}

function removeFromOutbox(id: string) {
  if (deleteSaved(id)) forget(id)
}

function deleteSaved(id: string) {
  try {
    if (legacyIds.has(id)) localStorage.setItem(withdrawnPrefix + id, '1')
    else localStorage.removeItem(entryPrefix + id)
  } catch {
    const error = errorText(new OutboxStorageError())
    if (find(id)?.error !== error) patch(id, { error })
    return false
  }
  try { localStorage.removeItem(statusKey(id)) } catch {}
  return true
}

window.addEventListener('storage', (event) => {
  // Keep the current window's admission order independent of other open
  // windows. On reload all surviving entries are loaded from storage.
  const key = event.key
  const id = key?.startsWith(entryPrefix) && event.newValue === null ? key.slice(entryPrefix.length)
    : key?.startsWith(withdrawnPrefix) && event.newValue !== null ? key.slice(withdrawnPrefix.length) : null
  const o = id ? find(id) : undefined
  if (o) {
    forget(o.id)
    advance(outboxSessionId(o))
  }
})
export function dismissOutgoing(id: string) {
  const o = find(id)
  if (!o || active.has(id)) return
  removeFromOutbox(id)
  advance(outboxSessionId(o))
}

const empty: Outgoing[] = []
const subscribeOutbox = (f: () => void) => { subs.add(f); return () => { subs.delete(f) } }
export const getOutbox = (): readonly Outgoing[] => list

export function useOutbox(sessionId: string): Outgoing[] {
  // Keep the snapshot stable for tabs which have no pending deliveries.
  return useSyncExternalStore(subscribeOutbox, () => list.some(o => outboxSessionId(o) === sessionId) ? list : empty)
}

export const outboxSessionId = (o: Outgoing) => sessionContinuityId(getState().sessions, o.sessionId)

// Wait only for admission, not for the model to finish. Once accepted, the
// server owns the queue and steering policy for this message.
function awaitingAdmission(o: Outgoing) {
  if (o.legacyAccepted || deliveryCancelled(o)) return false
  // A route selection is itself a server-side acknowledgement. The user
  // must be able to answer it even though there is no target receipt yet.
  return !!o.localOnly || !!o.cancelling || o.routingStatus === 'pending' || o.routingStatus === 'unknown_delivery' ||
    o.receipt?.state === 'unknown_delivery' || (!o.receipt && !o.routingStatus)
}

// Other windows own their sends. Read their durable entries for destructive
// actions only, without admitting or retrying them in this window.
export function outboxForCleanup() {
  const entries = new Map(list.map(item => [item.id, item]))
  for (const item of loadOutbox(false)) if (!entries.has(item.id)) entries.set(item.id, item)
  return Array.from(entries.values(), item => ({ item, unconfirmed: awaitingAdmission(item) }))
}

function firstPending(sessionId: string) {
  return list.find(item => outboxSessionId(item) === sessionId && awaitingAdmission(item))
}

export function waitsForPrevious(o: Outgoing) {
  const head = firstPending(outboxSessionId(o))
  return !!head && head.id !== o.id && awaitingAdmission(o)
}

function sendLocal(o: Outgoing) {
  waitingHere.delete(o.id)
  const ready = { ...o, localOnly: false, checking: true }
  if (!patch(o.id, ready, true)) {
    patch(o.id, { error: errorText(new OutboxStorageError()) })
    return
  }
  return reconcile(ready, false, true)
}

function advance(sessionId: string) {
  const head = firstPending(sessionId)
  if (!head?.localOnly || !waitingHere.has(head.id)) return
  const state = getState()
  if (state.conn !== 'open' || state.authExpired) return
  void sendLocal(head)
}

let connected = getState().conn === 'open' && !getState().authExpired
let connectionRevision = 0
subscribe(() => {
  const state = getState()
  const open = state.conn === 'open' && !state.authExpired
  if (connected === open) return
  connected = open
  connectionRevision++
  if (!open) return
  wakeReceiptChecks()
  const sessions = new Set(list.filter(o => waitingHere.has(o.id)).map(outboxSessionId))
  for (const id of sessions) advance(id)
})
export const arrived = (o: Outgoing, messages: Message[], session: Session) =>
  (!o.targetId || sessionContinuityId(getState().sessions, o.targetId) === session.id) &&
  (o.receipt?.state === 'not_received'
    ? messages.some(m => m.clientMessageId === o.id && m.deliveryState === 'not_received')
    : (session.queue ?? []).some(q => q.clientMessageId === o.id) || messages.some(m => m.clientMessageId === o.id))

export function syncOutbox(messages: Message[], session: Session) {
  const received = list.filter(o => outboxSessionId(o) === session.id && !o.cancelling && arrived(o, messages, session))
  if (!received.length) return
  const removed = new Set<string>()
  for (const o of received) if (deleteSaved(o.id)) {
    pendingReceipts.delete(o.id)
    waitingHere.delete(o.id)
    removed.add(o.id)
  }
  if (removed.size) put(list.filter(o => !removed.has(o.id)))
  advance(session.id)
}

const route = (o: Pick<Outgoing, 'id' | 'sessionId'>) => `/sessions/${encodeURIComponent(o.sessionId)}/delivery/${encodeURIComponent(o.id)}`

function observed(o: Outgoing, response: DeliveryResponse | null) {
  const current = find(o.id)
  if (!current || current.cancelling || deliveryCancelled(current) || invalidated.has(o.id) || getState().authExpired) return
  pendingReceipts.delete(o.id)
  const routingStatus = response?.routingStatus ?? (response?.routing?.state === 'selection_required' ? 'selection_required' : undefined)
  if (routingStatus === 'routed' && response?.resolvedIntakeId === o.id && !response.receipt &&
      response.sessionId === o.sessionId && !current.receipt && !current.localOnly) {
    removeFromOutbox(o.id)
    return
  }
  patch(o.id, { receipt: response?.receipt, wait: response?.wait, targetId: response?.sessionId,
    routingStatus, routingReason: response?.routing?.reason,
    legacyAccepted: (response?.jumped === true || !routingStatus) && !response?.receipt, checking: false, error: null })
}

const receiptStates = new Set<State>(['queued', 'dispatching', 'cli_activity', 'completed', 'unknown_delivery', 'not_received', 'cancelled'])

// A 2xx with a missing or incomplete body does not establish admission. This
// is deliberately not a network error that would allow automatic resending.
class ReceiptMismatchError extends ApiError {
  constructor() { super('Подтверждение относится к другому сообщению', 502) }
}

function requireReceiptId(id: string, result: DeliveryResponse | null) {
  if (result?.receipt && result.receipt.clientMessageId !== id) {
    throw new ReceiptMismatchError()
  }
}

function requireConfirmation(result: DeliveryResponse | null) {
  const confirmed = result?.receipt ? receiptStates.has(result.receipt.state)
    : result?.routingStatus || result?.routing?.state === 'selection_required'
  if (!confirmed) {
    throw new ApiError('Сервер не подтвердил доставку. Сообщение сохранено.', 502)
  }
}

async function lookup(o: Pick<Outgoing, 'id' | 'sessionId'>, requireAdmissionCheck = false,
  timeoutMs = requestOptions.timeoutMs, strictMiss = false): Promise<DeliveryResponse | null> {
  try {
    const result = await api<DeliveryResponse>('GET', route(o), undefined, { ...requestOptions, timeoutMs })
    requireReceiptId(o.id, result)
    if (requireAdmissionCheck) requireConfirmation(result)
    return result
  } catch (e) {
    // A missing session or a generic 404 cannot authorize submitting a message.
    if (e instanceof ApiError && e.status === 404) {
      const missing = 'Сервер пока не принял сообщение'
      const exact = e.message === missing && (!strictMiss || (
        e.data !== null && typeof e.data === 'object' && 'error' in e.data && e.data.error === missing
      ))
      if (!requireAdmissionCheck || exact) return null
    }
    throw e
  }
}

async function post(o: Outgoing, steerAdmissionVersion?: string) {
  const path = `/sessions/${encodeURIComponent(o.sessionId)}/messages`
  const response = await api<DeliveryResponse>('POST', steerAdmissionVersion ? path + '/recover' : path, {
    text: o.text, replyTo: o.replyTo, replyQuote: o.replyQuote, clientMessageId: o.id, deliveryMode: o.deliveryMode ?? 'queue', manualSend: true, ...(o.cut ? { cut: true } : {}),
    ...(o.force ? { force: true } : {}), ...(o.intent ? { intent: o.intent } : {}),
  }, { ...requestOptions, steerAdmissionVersion })
  requireReceiptId(o.id, response)
  const state = getState()
  // Release questions return an answer acknowledgement instead of a chat receipt.
  if (state.features.includes('routed-delivery') && state.sessions.find(s => s.id === o.sessionId)?.kind === 'chat' &&
      !(response?.answered === true && response.questionId)) requireConfirmation(response)
  observed(o, response)
}

function idleSteerVersion(o: Outgoing) {
  const state = getState()
  const chat = state.sessions.find(s => s.id === o.sessionId)
  if (state.conn !== 'open' || state.authExpired || !state.features.includes('routed-delivery') ||
      o.deliveryMode !== 'steer' || o.intent || o.cut || o.force || o.replyTo || o.text.trimStart().startsWith('/') ||
      !chat || chat.kind !== 'chat' || !chat.turnCount || (chat.status !== 'idle' && chat.status !== 'done') ||
      chat.archived || chat.stopping || chat.turnClosing || chat.waitingFor || chat.openQuestionCount || chat.acpRecovery ||
      chat.interrupted || chat.startBlocked || chat.executionQueued || chat.continuedTo || chat.plan ||
      chat.orchestrationPlan || chat.parentId || chat.queued || chat.queue?.length ||
      list.some(item => outboxSessionId(item) === o.sessionId && item.id !== o.id && !item.localOnly &&
        !deliveryCancelled(item) && item.receipt?.state !== 'completed')) return undefined
  return chat.steerAdmissionVersion
}

// Background recovery shares one slot for read-only checks.
let lateReads: Promise<void> = Promise.resolve()

function scheduleReceiptCheck(id: string, pending: PendingReceipt) {
  if (pending.scheduled || active.has(id) || !pending.requested) return lateReads
  pending.scheduled = true
  const attempt = lateReads.then(async () => {
    pending.scheduled = false
    const item = find(id)
    if (pendingReceipts.get(id) !== pending || !item || item.cancelling || active.has(id)) return
    pending.requested = false
    const state = getState()
    if (state.conn !== 'open' || state.authExpired || !state.features.includes('routed-delivery')) return
    pending.scheduled = true
    try {
      const result = await lookup(item, true, receiptReadMs)
      if (result && find(id) === item && !active.has(id)) {
        observed(item, result)
        advance(outboxSessionId(item))
      }
    } catch {
      // Connectivity and inconclusive reads leave the original ID pending.
    } finally {
      pending.scheduled = false
      if (pendingReceipts.get(id) === pending) void scheduleReceiptCheck(id, pending)
    }
  })
  lateReads = attempt
  return attempt
}

export function wakeReceiptChecks(sessionId?: string, clientMessageId?: string) {
  for (const id of clientMessageId ? [clientMessageId] : pendingReceipts.keys()) {
    const pending = pendingReceipts.get(id)
    if (!pending) continue
    const item = find(id)
    if (!item) continue
    if (clientMessageId) {
      if (id !== clientMessageId || pending.matchedSignal) continue
      pending.matchedSignal = true
    } else if (sessionId) {
      if (outboxSessionId(item) !== sessionId && item.sessionId !== sessionId && item.targetId !== sessionId) continue
      // Chat traffic can be continuous. It gets a finite allowance per entry.
      if (pending.requested || pending.signals >= 3) continue
      pending.signals++
    }
    pending.requested = true
    void scheduleReceiptCheck(id, pending)
  }
}

window.addEventListener('online', () => wakeReceiptChecks())

async function watchLateReceipt(id: string, pending: PendingReceipt) {
  for (const delay of [2000, 5000, 12000]) {
    await new Promise(resolve => setTimeout(resolve, delay))
    if (pendingReceipts.get(id) !== pending) return
    pending.requested = true
    await scheduleReceiptCheck(id, pending)
  }
  // A missed probe is still pending while the remaining receipt checks can resolve it.
  if (pendingReceipts.get(id) === pending && !active.has(id) && find(id)?.checking === 'receipt') {
    patch(id, { checking: false, error: 'Приём сообщения не подтверждён' })
  }
}

async function reconcile(o: Outgoing, retry: boolean, immediate: boolean, fresh = false) {
  if (active.has(o.id) || o.cancelling || o.localOnly || deliveryCancelled(o)) return
  active.add(o.id)
  patch(o.id, { checking: immediate ? true : 'receipt', error: null })
  let neutral = false
  let recover = fresh ? idleSteerVersion(o) : undefined
  const initialConnection = connectionRevision
  let misses = 0
  try {
    if (immediate) {
      try { await post(o); return }
      catch (e) {
        if (e instanceof ApiError && e.status > 0 && e.status < 500) throw e
        if (!(e instanceof ApiError && e.responseLost)) recover = undefined
        if (!find(o.id) || invalidated.has(o.id)) return
        patch(o.id, { checking: 'receipt' })
      }
    }
    if (!o.receipt && !o.routingStatus) trackReceipt(o.id)
    let detail = ''
    let responseLost = false
    let deadline = performance.now() + receiptBudgetMs
    for (const delay of immediate ? [0, 350, 1250, 800] : [0, 350, 1250]) {
      if (performance.now() + delay >= deadline) break
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
      const current = find(o.id)
      if (!current || current.cancelling || invalidated.has(o.id)) return
      const remaining = Math.ceil(deadline - performance.now())
      if (remaining <= 0) break
      responseLost = false
      const found = await lookup(o, true, Math.min(remaining, receiptReadMs), !!recover).catch((e) => {
        if (e instanceof ApiError && e.status > 0 && e.status < 500 && e.status !== 404) throw e
        responseLost = e instanceof ApiError && e.responseLost
        detail = responseLost ? 'Нет ответа на проверку.' : 'Не удалось проверить доставку.'
        return undefined
      })
      if (invalidated.has(o.id) || getState().authExpired) return
      if (found === undefined) { recover = undefined; continue }
      if (found) {
        observed(o, found)
        if (found.routingStatus !== 'pending') return
        recover = undefined
        continue
      }
      const latest = find(o.id)
      if (!latest || latest.cancelling || latest.receipt || latest.routingStatus || latest.legacyAccepted) return
      detail = 'При проверке сервер не нашёл сообщение.'
      const state = getState()
      const target = state.sessions.find(s => s.id === o.sessionId)
      const automatic = ++misses === 3 && recover && initialConnection === connectionRevision &&
        Date.now() - (o.createdAt ?? 0) < 30000 && idleSteerVersion(latest) === recover ? recover : undefined
      if ((!retry && !automatic) || waitsForPrevious(latest) || state.conn !== 'open' || !state.features.includes('routed-delivery') ||
          !target || target.stopping || target.archived || target.continuedTo || !isSaved(o.id)) continue
      retry = false
      recover = undefined
      detail = ''
      try { await post(o, automatic); return }
      catch (e) {
        if ((!automatic || !(e instanceof ApiError) || ![404, 409].includes(e.status)) &&
            !(e instanceof ApiError && e.responseLost) && !(e instanceof ReceiptMismatchError)) throw e
        deadline = performance.now() + receiptBudgetMs
      }
    }
    const current = find(o.id)
    if (current && !current.cancelling && !current.routingStatus && !current.receipt && !current.legacyAccepted) {
      const error = detail ? 'Приём сообщения не подтверждён. ' + detail : 'Приём сообщения не подтверждён'
      neutral = responseLost || getState().conn !== 'open'
      const pending = trackReceipt(o.id)
      if (!pending.watching) {
        pending.watching = true
        void watchLateReceipt(o.id, pending)
      } else {
        neutral = false
      }
      patch(o.id, { checking: neutral ? 'receipt' : false, error: neutral ? null : error })
    }
  } catch (e) {
    if (e instanceof ApiError && e.status > 0 && e.status < 500) pendingReceipts.delete(o.id)
    if (!find(o.id)?.cancelling && !invalidated.has(o.id)) patch(o.id, { error: errorText(e) })
  } finally {
    active.delete(o.id)
    invalidated.delete(o.id)
    if (!neutral && find(o.id)?.checking) patch(o.id, { checking: false })
    const pending = pendingReceipts.get(o.id)
    if (pending) void scheduleReceiptCheck(o.id, pending)
    advance(outboxSessionId(o))
  }
}

export function deliver(sessionId: string, text: string, deliveryMode: DeliveryMode, force = false, cut = false, intent?: UserMessageIntent, reply?: MessageReply | null) {
  const createdAt = Math.max(Date.now(), lastCreatedAt + 1)
  const o: Outgoing = { id: crypto.randomUUID(), createdAt, sessionId, text, deliveryMode, force, cut, intent,
    replyTo: reply?.id, replyQuote: reply?.excerpt ? reply.text : undefined, checking: true, error: null }
  const chat = outboxSessionId(o)
  const earlier = firstPending(chat)
  if (earlier) {
    o.localOnly = true
    o.checking = false
  }
  try { localStorage.setItem(entryPrefix + o.id, JSON.stringify(o)) }
  catch { throw new OutboxStorageError() }
  lastCreatedAt = createdAt
  if (earlier) waitingHere.add(o.id)
  put([...list, o])
  window.dispatchEvent(new CustomEvent('harness:sent', { detail: sessionId }))
  if (earlier) {
    // A late receipt can release the line. Never resubmit the first message
    // merely because the user typed a second one.
    if (earlier.error && !earlier.receipt) void reconcile(earlier, false, false)
    return Promise.resolve()
  }
  return reconcile(o, false, true, true)
}

export const watchesRouting = (o: Outgoing) => o.routingStatus === 'pending' || (
  o.routingStatus === 'routed' && !!o.receipt && ['queued', 'dispatching', 'cli_activity'].includes(o.receipt.state))

export function reconcileOutbox(sessionId: string, routingOnly = false) {
  for (const o of list) {
    if (outboxSessionId(o) !== sessionId || o.legacyAccepted) continue
    const oldPicker = !routingOnly && o.routingStatus === 'routed' && !o.receipt && o.targetId === sessionId
    if (!oldPicker && (routingOnly || o.routingStatus) && !watchesRouting(o)) continue
    const pending = pendingReceipts.get(o.id)
    if (pending && active.has(o.id)) pending.requested = true
    if (!['completed', 'unknown_delivery', 'not_received'].includes(o.receipt?.state ?? '')) void reconcile(o, false, false)
  }
  advance(sessionId)
}

export async function retryOutgoing(id: string) {
  const o = find(id)
  if (!o || o.legacyAccepted || o.receipt?.state === 'not_received' || waitsForPrevious(o)) return
  if (o.localOnly) return sendLocal(o)
  await reconcile(o, !o.routingStatus && !o.receipt, false)
}

// Withdrawing a browser-only entry does not cancel anything on the server.
// For an attempted delivery first require an explicit miss for this ID.
export async function skipUnsent(id: string) {
  const o = find(id)
  if (!o || o.cancelling || o.receipt || o.routingStatus || o.legacyAccepted || active.has(id)) return
  active.add(id)
  try {
    if (!o.localOnly) {
      patch(id, { checking: 'receipt' })
      let result: DeliveryResponse | null
      try { result = await lookup(o, true, receiptReadMs) }
      catch (e) {
        if (!(e instanceof ApiError && e.responseLost)) throw e
        await new Promise(resolve => setTimeout(resolve, 600))
        const current = find(id)
        if (!current || current.cancelling || current.receipt || current.routingStatus || current.legacyAccepted) return
        if (getState().conn !== 'open' || getState().authExpired) throw e
        // A deliberate withdrawal gets a final read with the regular request
        // timeout. This cannot resubmit a message or override a late receipt.
        result = await lookup(current, true)
      }
      if (result) { observed(o, result); return }
    }
    const current = find(id)
    if (current && !current.cancelling && !current.receipt && !current.routingStatus && !current.legacyAccepted) {
      removeFromOutbox(id)
    }
  } catch (e) { patch(id, { error: errorText(e) }) }
  finally {
    active.delete(id)
    if (find(id)?.checking) patch(id, { checking: false })
    advance(outboxSessionId(o))
  }
}

export async function readDelivery(sessionId: string, id: string) {
  return lookup({ sessionId, id })
}

export interface ReloadReceipts {
  count: number
  current: () => boolean
  reason?: string
  sessionId?: string
}

function unfinishedReceipt(state?: State) {
  switch (state) {
    case 'queued': return 'Сообщение ещё в очереди сервера.'
    case 'dispatching': case 'cli_activity': return 'Обработка сообщения ещё не завершена.'
    case 'unknown_delivery': return 'Исход передачи сообщения неизвестен.'
    case 'not_received': return 'Получатель не принял сообщение.'
    case 'cancelled': return 'Отправка отменена. Проверьте сообщение в чате.'
    default: return 'Нет подтверждения завершения отправки.'
  }
}

// A routed message or a message outside the loaded history can retain its receipt.
// Check it without touching the send queue, even when the response arrives late.
export async function verifyReloadReceipts(): Promise<ReloadReceipts> {
  const snapshot = list
  const revision = connectionRevision
  const version = getState().version
  const current = () => connected && revision === connectionRevision && list === snapshot && getState().version === version
  const proof = { count: snapshot.length, current }
  for (const o of snapshot) {
    if (!current()) break
    const block = (reason: string) => ({ ...proof, reason, sessionId: outboxSessionId(o) })
    if (o.localOnly) return block('Сообщение сохранено только в этом окне.')
    if (o.cancelling || o.checking || active.has(o.id)) return block('Ещё идёт проверка отправки или отмены.')
    if (o.routingStatus === 'unknown_delivery') return block(unfinishedReceipt('unknown_delivery'))
    if (o.routingStatus != null && o.routingStatus !== 'routed') return block('Передача сообщения в чат назначения не завершена.')
    if (o.receipt?.state !== 'completed') return block(unfinishedReceipt(o.receipt?.state))
    if (o.error || o.legacyAccepted || typeof o.id !== 'string' || typeof o.sessionId !== 'string' ||
        typeof o.receipt.id !== 'string' || !o.receipt.id || o.receipt.clientMessageId !== o.id ||
        o.receipt.planDelivery === 'not_received' || o.routingStatus === 'routed' && !o.targetId) {
      return block('Не удалось подтвердить доставку сообщения.')
    }
    let result: DeliveryResponse | null
    try { result = await readDelivery(o.sessionId, o.id) }
    catch (e) {
      return block(e instanceof ReceiptMismatchError ? 'Подтверждение относится к другому сообщению.' : 'Не удалось проверить доставку на сервере.')
    }
    if (!result?.receipt) return block('Сервер не подтвердил доставку сообщения.')
    if (result.receipt.state !== 'completed') return block(unfinishedReceipt(result.receipt.state))
    const sameTarget = o.targetId ? result.sessionId === o.targetId : result.sessionId == null || result.sessionId === o.sessionId
    if (result.receipt.id !== o.receipt.id || result.queued || result.receipt.planDelivery === 'not_received' ||
        (result.routingStatus ?? null) !== (o.routingStatus ?? null) || result.routing?.state === 'selection_required' || !sameTarget) {
      return block('Данные доставки или чат назначения изменились.')
    }
  }
  return proof
}

// Opening the transcript may unblock a local follow-up. Do not offer that navigation in the update dialog.
export function reloadReceiptChat(sessionId: string) {
  if (list.some(o => waitingHere.has(o.id) && outboxSessionId(o) === sessionId)) return
  return getState().sessions.find(s => s.id === sessionId && s.kind === 'chat')
}

export const deliveryCancelled = (r?: DeliveryResponse | null) => r?.routingStatus === 'cancelled' || r?.receipt?.state === 'cancelled'

export const clarificationCancellation = 'Уточнение принято для координатора. Чтобы изменить требование, отправьте отдельную поправку в его чат.'

export async function requestCancelDelivery(sessionId: string, id: string) {
  let failure: unknown
  try {
    const response = await api<DeliveryResponse>('DELETE', route({ sessionId, id }), undefined, requestOptions)
    requireReceiptId(id, response)
    if (deliveryCancelled(response)) return { response, error: null }
  } catch (e) { failure = e }
  const response = await readDelivery(sessionId, id).catch(() => null)
  if (deliveryCancelled(response)) return { response, error: null }
  if (response?.receipt?.coordinatorAccepted) return { response, error: clarificationCancellation }
  if (response?.receipt?.state === 'cli_activity' || response?.receipt?.state === 'completed') {
    return { response, error: 'Агент уже получил сообщение.' }
  }
  return { response, error: failure instanceof ApiError && failure.status === 409
    ? errorText(failure) : 'Отмена не подтверждена. Проверьте доставку перед повтором.' }
}

export async function cancelOutgoing(id: string, removeConfirmed = false) {
  const o = find(id)
  if (!o || o.cancelling || deliveryCancelled(o) || o.receipt?.state === 'not_received' || o.receipt?.coordinatorAccepted) return
  if (active.has(id)) invalidated.add(id)
  pendingReceipts.delete(id)
  patch(id, { cancelling: true, checking: false, error: null })
  try {
    const { response, error } = await requestCancelDelivery(o.sessionId, id)
    if (removeConfirmed && !error && deliveryCancelled(response)) {
      removeFromOutbox(id)
      return
    }
    patch(id, { receipt: response?.receipt ?? o.receipt, wait: response?.wait, routingStatus: response?.routingStatus ?? o.routingStatus,
      targetId: response?.sessionId ?? o.targetId, error })
  } finally {
    if (find(id)) patch(id, { cancelling: false })
    advance(outboxSessionId(o))
  }
}
