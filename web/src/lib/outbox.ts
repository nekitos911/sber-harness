import { useSyncExternalStore } from 'react'
import { api, ApiError, errorText } from '../api'
import { getState, sessionContinuityId } from '../store'
import type { Message, MessageReply, Session } from '../types'

export type DeliveryMode = 'queue' | 'steer'

/** A live correction has a single place in the conversation while it awaits a matching tool response. */
export function pendingSteer(session: Session, item: NonNullable<Session['queue']>[number]) {
  return session.status === 'running' && !session.turnClosing && !session.stopping &&
    item.from === 'user' && !!item.clientMessageId && !item.recorded && !item.agentMessage &&
    item.inBandTurn != null && item.inBandTurn === session.turnCount
}
export type UserMessageIntent = 'info' | 'clarification'
type State = NonNullable<Message['deliveryState']>
interface Receipt { id: string; clientMessageId: string; state: State; via?: 'mcp' }
type RoutingStatus = 'pending' | 'interrupted' | 'selection_required' | 'routed' | 'unknown_delivery' | 'cancelled' | 'rejected'
interface DeliveryResponse {
  receipt?: Receipt
  wait?: string | null
  sessionId?: string
  routingStatus?: RoutingStatus
  routing?: { state?: string; reason?: string } | null
}

export interface Outgoing {
  id: string
  createdAt?: number
  sessionId: string
  text: string
  cut?: boolean
  deliveryMode?: DeliveryMode
  intent?: UserMessageIntent
  replyTo?: string
  replyQuote?: string
  force?: boolean
  error: string | null
  checking: boolean
  cancelling?: boolean
  receipt?: Receipt
  wait?: string | null
  targetId?: string
  routingStatus?: RoutingStatus
  routingReason?: string
  legacyAccepted?: boolean
}

const storageKey = 'harness.outbox'
const requestOptions = { timeoutMs: 5000, allowDisconnected: true }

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
    const saved: Outgoing[] = JSON.parse(localStorage.getItem(storageKey) || '[]')
    return saved.filter((o) => o?.id && o.sessionId && typeof o.text === 'string').map((o) => ({
      ...o, checking: false, cancelling: false, error: o.receipt || o.routingStatus || o.legacyAccepted ? null : 'Приём сообщения не подтверждён',
    }))
  } catch { return [] }
}

let list: Outgoing[] = loadOutbox()
const subs = new Set<() => void>()
const active = new Set<string>()
const put = (next: Outgoing[]) => {
  list = next
  try { localStorage.setItem(storageKey, JSON.stringify(next)) } catch {}
  subs.forEach((f) => f())
}
const find = (id: string) => list.find((o) => o.id === id)
const patch = (id: string, fields: Partial<Outgoing>) => put(list.map((o) => o.id === id ? { ...o, ...fields } : o))
const drop = (id: string) => put(list.filter((o) => o.id !== id))
export const dismissOutgoing = (id: string) => { if (!active.has(id)) drop(id) }

const empty: Outgoing[] = []
const subscribeOutbox = (f: () => void) => { subs.add(f); return () => { subs.delete(f) } }

export function useOutbox(sessionId: string): Outgoing[] {
  // Keep the snapshot stable for tabs which have no pending deliveries.
  return useSyncExternalStore(subscribeOutbox, () => list.some(o => outboxSessionId(o) === sessionId) ? list : empty)
}

export const outboxSessionId = (o: Outgoing) => sessionContinuityId(getState().sessions, o.sessionId)
export const arrived = (o: Outgoing, messages: Message[], session: Session) =>
  (!o.targetId || sessionContinuityId(getState().sessions, o.targetId) === session.id) &&
  ((session.queue ?? []).some((q) => q.clientMessageId === o.id) || messages.some((m) => m.clientMessageId === o.id))

export function syncOutbox(messages: Message[], session: Session) {
  const next = list.filter((o) => outboxSessionId(o) !== session.id || o.cancelling || !arrived(o, messages, session))
  if (next.length !== list.length) put(next)
}

const route = (o: Pick<Outgoing, 'id' | 'sessionId'>) => `/sessions/${encodeURIComponent(o.sessionId)}/delivery/${encodeURIComponent(o.id)}`

function observed(o: Outgoing, response: DeliveryResponse | null) {
  const current = find(o.id)
  if (!current || current.cancelling) return
  const routingStatus = response?.routingStatus ?? (response?.routing?.state === 'selection_required' ? 'selection_required' : undefined)
  patch(o.id, { receipt: response?.receipt, wait: response?.wait, targetId: response?.sessionId,
    routingStatus, routingReason: response?.routing?.reason,
    legacyAccepted: !routingStatus && !response?.receipt, checking: false, error: null })
}

async function lookup(o: Pick<Outgoing, 'id' | 'sessionId'>): Promise<DeliveryResponse | null> {
  try {
    return await api<DeliveryResponse>('GET', route(o), undefined, requestOptions)
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null
    throw e
  }
}

async function post(o: Outgoing) {
  const response = await api<DeliveryResponse>('POST', `/sessions/${encodeURIComponent(o.sessionId)}/messages`, {
    text: o.text, replyTo: o.replyTo, replyQuote: o.replyQuote, clientMessageId: o.id, deliveryMode: o.deliveryMode ?? 'queue', manualSend: true, ...(o.cut ? { cut: true } : {}),
    ...(o.force ? { force: true } : {}), ...(o.intent ? { intent: o.intent } : {}),
  }, requestOptions)
  observed(o, response)
}

async function reconcile(o: Outgoing, retry: boolean, immediate: boolean) {
  if (active.has(o.id) || o.cancelling) return
  active.add(o.id)
  patch(o.id, { checking: true, error: null })
  try {
    if (immediate) {
      try { await post(o); return }
      catch (e) {
        if (e instanceof ApiError && e.status > 0 && e.status < 500) throw e
      }
    }
    // A repeat uses the same ID and checks for prior admission before POST.
    for (const delay of [0, 350, 1250]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
      const current = find(o.id)
      if (!current || current.cancelling) return
      const found = await lookup(o).catch(() => undefined)
      if (found) {
        observed(o, found)
        if (found.routingStatus !== 'pending') return
        continue
      }
      if (!find(o.id) || find(o.id)?.cancelling) return
      if (found === null && retry && !o.receipt && !o.routingStatus && getState().features.includes('routed-delivery')) { await post(o); return }
    }
    const current = find(o.id)
    if (current && !current.cancelling && !current.routingStatus && !current.receipt) patch(o.id, { error: 'Приём сообщения не подтверждён' })
  } catch (e) {
    if (!find(o.id)?.cancelling) patch(o.id, { error: errorText(e) })
  } finally {
    active.delete(o.id)
    if (find(o.id)?.checking) patch(o.id, { checking: false })
  }
}

export function deliver(sessionId: string, text: string, deliveryMode: DeliveryMode, force = false, cut = false, intent?: UserMessageIntent, reply?: MessageReply | null) {
  const o: Outgoing = { id: crypto.randomUUID(), createdAt: Date.now(), sessionId, text, deliveryMode, force, cut, intent,
    replyTo: reply?.id, replyQuote: reply?.excerpt ? reply.text : undefined, checking: true, error: null }
  put([...list, o])
  window.dispatchEvent(new CustomEvent('harness:sent', { detail: sessionId }))
  return reconcile(o, false, true)
}

export const watchesRouting = (o: Outgoing) => o.routingStatus === 'pending' || (
  o.routingStatus === 'routed' && !!o.receipt && ['queued', 'dispatching', 'cli_activity'].includes(o.receipt.state))

export function reconcileOutbox(sessionId: string) {
  for (const o of list) {
    if (outboxSessionId(o) !== sessionId || o.legacyAccepted) continue
    if (o.routingStatus && !watchesRouting(o)) continue
    if (!['completed', 'unknown_delivery'].includes(o.receipt?.state ?? '')) void reconcile(o, false, false)
  }
}

export async function retryOutgoing(id: string) {
  const o = find(id)
  if (o && !o.legacyAccepted) await reconcile(o, !o.routingStatus && !o.receipt, false)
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
  } finally { if (find(id)) patch(id, { cancelling: false }) }
}
