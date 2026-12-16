import { useSyncExternalStore } from 'react'
import { api, ApiError, errorText } from '../api'
import { getState, sessionContinuityId } from '../store'
import type { Message, MessageReply, Session } from '../types'

export type DeliveryMode = 'queue' | 'steer'

export type UserMessageIntent = 'info' | 'clarification'
type State = NonNullable<Message['deliveryState']>
interface Receipt { id: string; clientMessageId: string; state: State; via?: 'mcp' }
type RoutingStatus = 'pending' | 'interrupted' | 'selection_required' | 'routed' | 'unknown_delivery' | 'cancelled' | 'rejected'
interface DeliveryResponse {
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
  turn: 'Уйдёт после текущего хода',
}[wait ?? ''] ?? 'Сохранено в очереди')

function loadOutbox(): Outgoing[] {
  try {
    // Older windows retained an explicitly withdrawn message as a local card.
    // A real receipt always takes precedence, including an uncertain one.
    const saved: (Outgoing & { skipped?: boolean })[] = JSON.parse(localStorage.getItem(storageKey) || '[]')
    const kept = saved.filter(o => o?.skipped !== true || o.receipt || o.routingStatus || o.legacyAccepted)
    if (kept.length !== saved.length) {
      try { localStorage.setItem(storageKey, JSON.stringify(kept)) } catch { /* still clean up the current view */ }
    }
    return kept.filter((o) => o?.id && o.sessionId && typeof o.text === 'string').map(({ skipped: _old, ...o }) => ({
      ...o, restored: true, checking: false, cancelling: false, error: o.receipt || o.routingStatus || o.legacyAccepted || o.localOnly
        ? null : 'Приём сообщения не подтверждён',
    }))
  } catch { return [] }
}

let list: Outgoing[] = loadOutbox()
const subs = new Set<() => void>()
const active = new Set<string>()
// A reload restores text, never permission to start a new POST.
const waitingHere = new Set<string>()
const put = (next: Outgoing[]) => {
  list = next
  try { localStorage.setItem(storageKey, JSON.stringify(next)) } catch {}
  subs.forEach((f) => f())
}
const find = (id: string) => list.find((o) => o.id === id)
const patch = (id: string, fields: Partial<Outgoing>) => put(list.map((o) => o.id === id ? { ...o, ...fields } : o))
function removeFromOutbox(id: string) {
  waitingHere.delete(id)
  put(list.filter(item => item.id !== id))
}
export function dismissOutgoing(id: string) {
  const o = find(id)
  if (!o || active.has(id)) return
  removeFromOutbox(id)
  advance(outboxSessionId(o))
}

const empty: Outgoing[] = []
const subscribeOutbox = (f: () => void) => { subs.add(f); return () => { subs.delete(f) } }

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
  patch(o.id, ready)
  return reconcile(ready, false, true)
}

function advance(sessionId: string) {
  const head = firstPending(sessionId)
  if (!head?.localOnly || !waitingHere.has(head.id)) return
  const state = getState()
  if (state.conn !== 'open' || state.authExpired) return
  void sendLocal(head)
}
export const arrived = (o: Outgoing, messages: Message[], session: Session) =>
  (!o.targetId || sessionContinuityId(getState().sessions, o.targetId) === session.id) &&
  ((session.queue ?? []).some((q) => q.clientMessageId === o.id) || messages.some((m) => m.clientMessageId === o.id))

export function syncOutbox(messages: Message[], session: Session) {
  const next = list.filter((o) => outboxSessionId(o) !== session.id || o.cancelling || !arrived(o, messages, session))
  if (next.length !== list.length) {
    for (const o of list) if (!next.includes(o)) waitingHere.delete(o.id)
    put(next)
    advance(session.id)
  }
}

const route = (o: Pick<Outgoing, 'id' | 'sessionId'>) => `/sessions/${encodeURIComponent(o.sessionId)}/delivery/${encodeURIComponent(o.id)}`

function observed(o: Outgoing, response: DeliveryResponse | null) {
  const current = find(o.id)
  if (!current || current.cancelling) return
  if (response?.receipt?.clientMessageId && response.receipt.clientMessageId !== o.id) {
    patch(o.id, { checking: false, error: 'Квитанция относится к другому сообщению' })
    return
  }
  const routingStatus = response?.routingStatus ?? (response?.routing?.state === 'selection_required' ? 'selection_required' : undefined)
  patch(o.id, { receipt: response?.receipt, wait: response?.wait, targetId: response?.sessionId,
    routingStatus, routingReason: response?.routing?.reason,
    legacyAccepted: !routingStatus && !response?.receipt, checking: false, error: null })
}

const receiptStates = new Set<State>(['queued', 'dispatching', 'cli_activity', 'completed', 'unknown_delivery', 'cancelled'])

// A 2xx with a missing or incomplete body does not establish admission. This
// is deliberately not a network error that would allow automatic resending.
function requireConfirmation(result: DeliveryResponse | null) {
  const confirmed = result?.receipt ? receiptStates.has(result.receipt.state)
    : result?.routingStatus || result?.routing?.state === 'selection_required'
  if (!confirmed) {
    throw new ApiError('Сервер не вернул квитанцию. Сообщение сохранено.', 502)
  }
}

async function lookup(o: Pick<Outgoing, 'id' | 'sessionId'>, requireAdmissionCheck = false,
  timeoutMs = requestOptions.timeoutMs): Promise<DeliveryResponse | null> {
  try {
    const result = await api<DeliveryResponse>('GET', route(o), undefined, { ...requestOptions, timeoutMs })
    if (requireAdmissionCheck) requireConfirmation(result)
    return result
  } catch (e) {
    // A missing session or a generic 404 cannot authorize submitting a message.
    if (e instanceof ApiError && e.status === 404 && (!requireAdmissionCheck || e.message === 'Сервер пока не принял сообщение')) return null
    throw e
  }
}

async function post(o: Outgoing) {
  const response = await api<DeliveryResponse>('POST', `/sessions/${encodeURIComponent(o.sessionId)}/messages`, {
    text: o.text, replyTo: o.replyTo, replyQuote: o.replyQuote, clientMessageId: o.id, deliveryMode: o.deliveryMode ?? 'queue', manualSend: true, ...(o.cut ? { cut: true } : {}),
    ...(o.force ? { force: true } : {}), ...(o.intent ? { intent: o.intent } : {}),
  }, requestOptions)
  const state = getState()
  // Release questions return an answer acknowledgement instead of a chat receipt.
  if (state.features.includes('routed-delivery') && state.sessions.find(s => s.id === o.sessionId)?.kind === 'chat' &&
      !(response?.answered === true && response.questionId)) requireConfirmation(response)
  observed(o, response)
}

// Only recover a fresh, ordinary follow-up in the same idle chat. Never replay a
// restored outbox entry, an interrupted turn, a plan, or an explicit command.
function idleTurn(o: Outgoing) {
  const state = getState()
  const chat = state.sessions.find(s => s.id === o.sessionId)
  if (state.conn !== 'open' || state.authExpired || !state.features.includes('routed-delivery') ||
      o.deliveryMode !== 'steer' || o.intent || o.cut || o.force || o.replyTo || o.text.trimStart().startsWith('/') ||
      !chat || chat.kind !== 'chat' || !chat.turnCount || (chat.status !== 'idle' && chat.status !== 'done') ||
      chat.archived || chat.stopping || chat.turnClosing || chat.waitingFor || chat.openQuestionCount || chat.acpRecovery ||
      chat.interrupted || chat.startBlocked || chat.executionQueued ||
      chat.continuedTo || chat.plan || chat.orchestrationPlan || chat.parentId || chat.queued || chat.queue?.length ||
      list.some(item => outboxSessionId(item) === o.sessionId && item.id !== o.id && !item.localOnly &&
        !deliveryCancelled(item) && item.receipt?.state !== 'completed')) return null
  return `${chat.turnCount}:${chat.lastActivityAt}`
}

// A slow local server can accept the message after the interactive check ends.
// Background reads share one slot. They can accept a late receipt but cannot
// post this item. Any manual check, withdrawal or update replaces the object.
let lateReads: Promise<void> = Promise.resolve()

async function checkLateReceipt(item: Outgoing) {
  const state = getState()
  if (find(item.id) !== item || active.has(item.id) || state.authExpired || !state.features.includes('routed-delivery')) return false
  if (state.conn !== 'open') return true
  const result = await lookup(item, true, receiptReadMs)
  if (find(item.id) !== item || active.has(item.id) || getState().authExpired) return false
  if (!result) return true
  const receipt = result.receipt
  if (receipt?.clientMessageId === item.id && receiptStates.has(receipt.state)) {
    observed(item, result)
    advance(outboxSessionId(item))
  }
  return false
}

async function watchLateReceipt(item: Outgoing) {
  for (const delay of [2000, 5000, 12000]) {
    await new Promise(resolve => setTimeout(resolve, delay))
    if (find(item.id) !== item) return
    const attempt = lateReads.then(() => checkLateReceipt(item)).catch(e =>
      e instanceof ApiError && (e.responseLost || e.status >= 500))
    lateReads = attempt.then(() => {})
    if (!await attempt) return
  }
}

async function reconcile(o: Outgoing, retry: boolean, immediate: boolean) {
  if (active.has(o.id) || o.cancelling || o.localOnly) return
  active.add(o.id)
  patch(o.id, { checking: immediate ? true : 'receipt', error: null })
  try {
    let recover = immediate ? idleTurn(o) : null
    if (immediate) {
      try { await post(o); return }
      catch (e) {
        if (e instanceof ApiError && e.status > 0 && e.status < 500) throw e
        if (!(e instanceof ApiError && e.responseLost)) recover = null
        if (!find(o.id)) return
        patch(o.id, { checking: 'receipt' })
      }
    }
    // Three explicit misses after a lost response allow one same-ID resubmission.
    // The last, delayed lookup also covers a lost reply to that resubmission.
    let misses = 0
    let detail = ''
    let deadline = performance.now() + receiptBudgetMs
    for (const delay of immediate ? [0, 350, 1250, 800] : [0, 350, 1250]) {
      if (performance.now() + delay >= deadline) break
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
      const current = find(o.id)
      if (!current || current.cancelling) return
      const remaining = Math.ceil(deadline - performance.now())
      if (remaining <= 0) break
      const found = await lookup(o, true, Math.min(remaining, receiptReadMs)).catch((e) => {
        if (e instanceof ApiError && e.status > 0 && e.status < 500) throw e
        detail = e instanceof ApiError && e.responseLost ? 'Нет ответа на проверку.' : 'Не удалось проверить квитанцию.'
        return undefined
      })
      if (found === undefined) { recover = null; continue }
      if (found) {
        observed(o, found)
        if (found.routingStatus !== 'pending') return
        recover = null
        continue
      }
      const latest = find(o.id)
      if (!latest || latest.cancelling || latest.receipt || latest.routingStatus || latest.legacyAccepted) return
      detail = 'При проверке сервер не нашёл сообщение.'
      misses++
      const automatic = recover !== null && misses === 3 && Date.now() - (o.createdAt ?? 0) < 30000 && idleTurn(o) === recover
      if ((!automatic && !retry) || waitsForPrevious(latest) || !getState().features.includes('routed-delivery')) continue
      retry = false
      recover = null
      detail = ''
      try { await post(o); return }
      catch (e) {
        if (!(e instanceof ApiError && e.responseLost)) throw e
        deadline = performance.now() + receiptBudgetMs
      }
    }
    const current = find(o.id)
    if (current && !current.cancelling && !current.routingStatus && !current.receipt && !current.legacyAccepted) {
      patch(o.id, { checking: false, error: detail ? 'Приём сообщения не подтверждён. ' + detail : 'Приём сообщения не подтверждён' })
      const pending = find(o.id)
      if (pending && !pending.localOnly) void watchLateReceipt(pending)
    }
  } catch (e) {
    if (!find(o.id)?.cancelling) patch(o.id, { error: errorText(e) })
  } finally {
    active.delete(o.id)
    if (find(o.id)?.checking) patch(o.id, { checking: false })
    advance(outboxSessionId(o))
  }
}

export function deliver(sessionId: string, text: string, deliveryMode: DeliveryMode, force = false, cut = false, intent?: UserMessageIntent, reply?: MessageReply | null) {
  const o: Outgoing = { id: crypto.randomUUID(), createdAt: Date.now(), sessionId, text, deliveryMode, force, cut, intent,
    replyTo: reply?.id, replyQuote: reply?.excerpt ? reply.text : undefined, checking: true, error: null }
  const chat = outboxSessionId(o)
  const earlier = firstPending(chat)
  if (earlier) {
    // A steer overtakes an ordinary server queue item. Preserve ordering
    // when an earlier submission explicitly chose the queue.
    if (!o.cut && !o.intent && list.some(item =>
      item.deliveryMode === 'queue' && outboxSessionId(item) === chat && awaitingAdmission(item))) o.deliveryMode = 'queue'
    o.localOnly = true
    o.checking = false
    waitingHere.add(o.id)
  }
  put([...list, o])
  window.dispatchEvent(new CustomEvent('harness:sent', { detail: sessionId }))
  if (earlier) {
    // A late receipt can release the line. Never resubmit the first message
    // merely because the user typed a second one.
    if (earlier.error && !earlier.receipt) void reconcile(earlier, false, false)
    return Promise.resolve()
  }
  return reconcile(o, false, true)
}

export const watchesRouting = (o: Outgoing) => o.routingStatus === 'pending' || (
  o.routingStatus === 'routed' && !!o.receipt && ['queued', 'dispatching', 'cli_activity'].includes(o.receipt.state))

export function reconcileOutbox(sessionId: string, routingOnly = false) {
  for (const o of list) {
    if (outboxSessionId(o) !== sessionId || o.legacyAccepted) continue
    if ((routingOnly || o.routingStatus) && !watchesRouting(o)) continue
    if (!['completed', 'unknown_delivery'].includes(o.receipt?.state ?? '')) void reconcile(o, false, false)
  }
  advance(sessionId)
}

export async function retryOutgoing(id: string) {
  const o = find(id)
  if (!o || o.legacyAccepted || waitsForPrevious(o)) return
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

export const deliveryCancelled = (r?: DeliveryResponse | null) => r?.routingStatus === 'cancelled' || r?.receipt?.state === 'cancelled'

export async function requestCancelDelivery(sessionId: string, id: string) {
  let failure: unknown
  try {
    const response = await api<DeliveryResponse>('DELETE', route({ sessionId, id }), undefined, requestOptions)
    if (deliveryCancelled(response)) return { response, error: null }
  } catch (e) { failure = e }
  const response = await readDelivery(sessionId, id).catch(() => null)
  if (deliveryCancelled(response)) return { response, error: null }
  if (response?.receipt?.state === 'cli_activity' || response?.receipt?.state === 'completed') {
    return { response, error: 'Агент уже получил сообщение.' }
  }
  return { response, error: failure instanceof ApiError && failure.status === 409
    ? errorText(failure) : 'Отмена не подтверждена. Проверьте квитанцию перед повтором.' }
}

export async function cancelOutgoing(id: string) {
  const o = find(id)
  if (!o || o.cancelling || deliveryCancelled(o)) return
  patch(id, { cancelling: true, error: null })
  try {
    const { response, error } = await requestCancelDelivery(o.sessionId, id)
    patch(id, { receipt: response?.receipt ?? o.receipt, wait: response?.wait, routingStatus: response?.routingStatus ?? o.routingStatus,
      targetId: response?.sessionId ?? o.targetId, error })
  } finally {
    if (find(id)) patch(id, { cancelling: false })
    advance(outboxSessionId(o))
  }
}
