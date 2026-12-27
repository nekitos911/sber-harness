import type { Message, Session, ToolCall } from '../../types'
import { plainInline } from '../../lib/overview.ts'
import { mailDestination } from '../../lib/toolcall.ts'
import { obj, safeToolInput, safeToolText } from '../../lib/toolRun.ts'

export type MailStatus = {
  label: string
  priority?: 'pending' | 'stale' | 'unknown' | 'error'
  detail?: string
  questionId?: string
}

const unknown: MailStatus = { label: 'Доставка не подтверждена', priority: 'unknown' }
const failed: MailStatus = { label: 'Не отправлено', priority: 'error' }

export function deliveryStatus(state: unknown): MailStatus {
  switch (state) {
    case 'queued': return { label: 'В очереди', priority: 'pending' }
    case 'dispatching': return { label: 'Ожидает доставки', priority: 'pending' }
    case 'published': return { label: 'Опубликовано' }
    case 'cli_activity':
    case 'delivered':
    case 'completed': return { label: 'Доставлено' }
    case 'cancelled': return { label: 'Отменено до передачи', priority: 'stale' }
    case 'not_received': return { label: 'Не доставлено', priority: 'error' }
    case 'failed':
    case 'rejected': return failed
    default: return unknown
  }
}

// Old GigaCode entries repeat the entire call before the response. Never infer a
// refusal from the quoted message body or include that echo in the diagnostics.
function responseOf(tool: ToolCall) {
  const output = tool.output ?? ''
  if (!output || output.length > 65536) return {}
  try {
    const prefix = "MCP tool 'send_message' reported tool error for function call: "
    if (!output.startsWith(prefix)) return obj(JSON.parse(output))
    const separator = ' with response: '
    const split = output.lastIndexOf(separator + '[')
    if (split < prefix.length) return {}
    const call = JSON.parse(output.slice(prefix.length, split))
    const input = obj(tool.input)
    if (call.name !== 'send_message' || call.args?.to !== input.to || call.args?.body !== input.body) return {}
    const replies = JSON.parse(output.slice(split + separator.length))
    const reply = Array.isArray(replies) && replies.length === 1 && replies[0]?.functionResponse
    const error = reply?.response?.error
    if (reply?.name === 'send_message' && error?.isError === true && error.content?.[0]?.type === 'text') {
      return obj(JSON.parse(error.content[0].text))
    }
  } catch { /* Plain text and partial receipts cannot confirm delivery. */ }
  return {}
}

export function sentMail(tool: ToolCall, to: string, missing: boolean, state?: Message['deliveryState']) {
  const { target, receiptId, problem } = mailDestination(to, tool.output)
  const data = responseOf(tool)
  const input = obj(tool.input)
  const receipt = obj(data.receipt)
  const outcome = (): MailStatus => {
    if (state === 'not_received' || state === 'cancelled') return deliveryStatus(state)
    if (missing || tool.unconfirmed || tool.outputTruncated || state === 'unknown_delivery' || problem === 'unknown' ||
        tool.output?.trim() === 'Request timed out' || data.code === 'DEADLINE_EXCEEDED' ||
        data.execution === 'unknown' || data.code === 'UNKNOWN_OUTCOME' ||
        data.target != null && data.target !== target || data.tool != null && data.tool !== 'send_message') return unknown
    if (tool.status === 'running') return { label: 'Отправка', priority: 'pending' }
    if (tool.status === 'skipped') return { label: 'Отправка пропущена', priority: 'stale' }
    if (receipt.planDelivery === 'not_received') return deliveryStatus('not_received')
    if (tool.status === 'error' || problem === 'rejected' || data.error) {
      if (data.code === 'STATE_CONFLICT') {
        if (data.reason === 'stale_turn' || data.reason == null && typeof input.expected_turn === 'number' &&
            typeof data.error === 'string' && /^Поручение изменилось\./.test(data.error)) {
          return { label: 'Уточнение устарело', priority: 'stale', detail: 'Поручение изменилось. Агент не получил это уточнение.' }
        }
        if (data.reason === 'peer_reply_pending' || data.reason == null && input.expect_reply === true &&
            data.error === 'Сначала дождитесь ответа на предыдущий вопрос') return { label: 'Ожидался ответ', priority: 'stale',
          detail: 'Предыдущий вопрос был открыт. Новый вопрос не отправлен.' }
      }
      if (data.code === 'INVALID_ARGUMENTS' || tool.output?.startsWith('В send_message нужны оба поля.')) {
        return { ...failed, detail: 'Для отправки нужны адресат и текст сообщения.' }
      }
      if (data.execution === 'unconfirmed') return unknown
      if (receipt.state === 'cancelled' || receipt.state === 'not_received') return deliveryStatus(receipt.state)
      const error = typeof data.error === 'string' && /^(?:Адресат |Очередь сообщений |Чат координатора |Обмен с |Попытка адресата )/i.test(data.error)
        ? mailPreview(data.error) : ''
      return { ...failed, detail: error || (data.code === 'ACCESS_DENIED' ? 'Нет доступа к чату получателя.' : undefined) }
    }
    if (data.accepted === true && data.target === target && (data.state === 'awaiting_reply' || input.expect_reply === true)) {
      if (data.requestId != null && receipt.clientMessageId != null && data.requestId !== receipt.clientMessageId) return unknown
      return { label: 'Вопрос отправлен', questionId: typeof data.requestId === 'string' ? data.requestId : receiptId,
        detail: data.duplicate === true ? 'Этот вопрос уже был отправлен. Повторно его не отправляли.' : undefined }
    }
    if (state) return deliveryStatus(state)
    if (data.accepted === true && data.target === target) {
      if (Array.isArray(data.targets) && data.targets.some(t => t?.accepted === false)) {
        return { label: 'Часть адресатов не приняла сообщение', priority: 'error' }
      }
      if (receipt.state || data.state) return deliveryStatus(receipt.state ?? data.state)
      if (data.queued === true) return deliveryStatus('queued')
      return { label: 'Принято сервером' }
    }
    return unknown
  }
  return { target, receiptId, status: outcome(), response: Object.keys(data).length ? data : tool.output }
}

// Count messages still in the recipient's queue, not those initially sent via the queue.
export function queuedMailCount(messages: Message[], target: string, queue: Session['queue']) {
  if (!queue?.length || !messages.length) return 0
  const pending = new Set(queue.filter(item => item.from === messages[0].sessionId).map(item => item.clientMessageId))
  const ids = new Set<string>()
  for (const m of messages) {
    if (!m.tool || m.sessionId !== messages[0].sessionId) continue
    const { receiptId } = mailDestination(target, m.tool.output)
    if (receiptId && pending.has(receiptId)) ids.add(receiptId)
  }
  return ids.size
}

// Only the matching receiver's event can supersede an outgoing queue snapshot.
export function receivedState(messages: Message[] | undefined, source: string, target: string, receiptId: string) {
  const row = messages?.findLast(m => m.sessionId === target && m.kind === 'user' && m.from === source &&
    m.agentMessage?.senderSessionId === source && m.clientMessageId === receiptId)
  return row?.planDelivery === 'not_received' ? 'not_received' : row?.deliveryState
}

export function resolvedDelivery(state: Message['deliveryState']) {
  return state === 'completed' || state === 'cancelled' || state === 'not_received'
}

// A receipt describes the moment of sending. Only a delivered reply in this
// transcript, or the live wait for this exact question, changes its summary.
const answers = new WeakMap<Message[], Set<string>>()
export function hasReply(messages: Message[] | undefined, source: string, peer: string, requestId: string) {
  if (!messages || !requestId) return false
  let index = answers.get(messages)
  if (!index) {
    index = new Set()
    for (const m of messages) {
      const mail = m.agentMessage
      if (m.kind !== 'user' || !mail?.replyTo || m.from !== mail.senderSessionId || m.planDelivery === 'not_received' ||
          m.deliveryState !== 'cli_activity' && m.deliveryState !== 'completed') continue
      index.add(JSON.stringify([m.sessionId, mail.senderSessionId, mail.replyTo]))
    }
    answers.set(messages, index)
  }
  return index.has(JSON.stringify([source, peer, requestId]))
}

export function waitDeadline(session: Session | undefined, peer: string, requestId: string) {
  const wait = session?.peerWait
  if (!wait?.required || wait.requestId !== requestId || wait.peerId !== peer || !session?.plan ||
      session.archived || session.report || session.interrupted || session.stopping ||
      wait.attemptId !== session.plan.attemptId || wait.planId !== session.plan.planId ||
      wait.revision !== session.plan.revision) return
  return wait.deadlineAt
}

// Some imported messages contain a diagnostic dump alongside the human text.
const technical = /^[ \t]*(?:\{[ \t]*(?:"|$)|\[[ \t]*(?:\{|"|$)|~~~json|```json|MCP tool '|Traceback \(most recent call last\)|at [\w.<>]+ \(|(?:\w+Error|Error|Exception): )/im

export function mailBody(text: string) {
  const start = text.search(technical)
  return start < 0 ? { body: safeToolText(text).trim() }
    : { body: safeToolText(text.slice(0, start)).trim(), details: text.slice(start) }
}

// Shorten the line only. The original, redacted message remains available in the card.
export function mailPreview(text: string) {
  const safe = mailBody(text).body
  const task = safe.match(/^## Задание\s*\n([^\n]+)/m)?.[1]
  const content = (task || safe).replace(/^\[harness\]\s*(?:Message from [^\n]*?:\s*)?/i, '')
  let fence = ''
  for (const raw of content.split('\n')) {
    const line = raw.trim()
    const marker = /^(```|~~~)/.exec(line)?.[1]
    if (marker) {
      fence = marker === fence ? '' : fence || marker
      continue
    }
    if (fence || !line) continue
    const preview = previewLine(line)
    if (/[\p{L}\p{N}]/u.test(preview)) return preview
  }
  return ''
}

function previewLine(line: string) {
  return plainInline(line.slice(0, 512))
    .replace(/\{\s*".*$/, '')
    .replace(/\s+(?:через|с помощью)\s+(?:mcp__harness__|harness\.)?send_message\b.*$/i, '')
    .replace(/без worker_done\b/gi, 'без отчёта')
    .replace(/\s+expect_reply(?= завершилось без ответа)/gi, '')
    .replace(/(?:\s+[си]\s+)?\b(?:(?:mcp__harness__|harness\.)?(?:send_message|worker_done|worker_list|worker_inspect|worker_wait|plan_status|answer_question|ask_wait)|expect_reply|reply_to|expected_turn|plan_revision|client_op_id|to(?=\s*[:=]))\b(?:\([^)]*\)|\s*[:=]\s*(?:"[^"]*"|'[^']*'|[\w-]+))?/gi, ' ')
    .replace(/(?:\s+как\s+|=\s*)?\b(?:(?:s|q|m|task|plan|ctx|attempt|run)_[\w-]+|agent-[a-f0-9]{40}|orca_session_id:[\w-]+)\b/gi, '')
    .replace(/\(\s*\)|,\s*,/g, ' ')
    .replace(/\s+([,.:;!?])/g, '$1').replace(/\s+/g, ' ').trim().slice(0, 200)
}

export function safeMailDetails(value: unknown) {
  if (typeof value !== 'string') return safeToolInput(value, true)
  return safeToolText(value.replace(/\\+"/g, '"'))
}
