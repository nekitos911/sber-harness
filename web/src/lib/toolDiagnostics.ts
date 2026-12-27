import type { Message, ToolCall } from '../types'
import { harnessMethod, mcpFailure, obj, toolResolution, type ToolStepMessage } from './toolRun.ts'

const deferred = /^\[tool_call bridge refused\] Deferred tool "([\w.-]+)" is not registered in this session\. Run tool_search again to inspect the available tools\.$/

function deferredTool(t: ToolCall) {
  if (t.status !== 'error' || !t.output || t.mcpIdentityConflict || t.execution || t.mcpCall ||
      !['tool', 'tool_call', 'ToolCall', 'mcp__harness__plan_status'].includes(t.name)) return
  const name = deferred.exec(t.output.trim())?.[1]
  if (name && (!t.name.startsWith('mcp__') || t.name === name)) return name
}

function receipt(t: ToolCall): Record<string, unknown> {
  if (!t.output || t.outputTruncated || !t.output.trimStart().startsWith('{')) return {}
  try { return obj(JSON.parse(t.output)) } catch { return {} }
}

function planError(t: ToolCall): { code: string; reason?: string; hint?: string } {
  const wrapped = mcpFailure(t.name === 'tool' && t.mcpCall ? { ...t, name: t.mcpCall } : t)
  const body = wrapped ? null : receipt(t)
  if (body?.tool && body.tool !== 'submit_plan') return { code: '' }
  const reason = wrapped?.reason ?? body?.error ?? t.output?.trim()
  const code = wrapped?.code ?? body?.code
  const hint = wrapped?.hint ?? body?.hint
  if (reason === 'Неверный requiredMcp' && (code == null || code === 'TOOL_ERROR')) return { code: 'requirements' }
  if (code === 'ADMISSION_REJECTED' && typeof reason === 'string') {
    const field = /^Ошибка в nodes\[(\d{1,3})\]\.((?:required|optional)Mcp(?:\[\d{1,2}\])?(?:\.(?:server|tool|purpose|artifactPath|operation|expect(?:\.(?:path|op|value))?))?)\.$/.exec(reason)
    if (field) return { code: 'requirements', reason: 'Шаг ' + (Number(field[1]) + 1) + ', поле ' + field[2] + '.',
      hint: typeof hint === 'string' ? hint : undefined }
  }
  return { code: typeof code === 'string' && /^[A-Z_]+$/.test(code) ? code : '',
    reason: wrapped?.reason ?? (typeof body?.error === 'string' ? body.error : undefined),
    hint: typeof hint === 'string' ? hint : undefined }
}

// Older calls have input=null. Only use the request in an envelope already validated by mcpFailure.
function rejectedNodes(t: ToolCall) {
  if (t.input != null) return obj(t.input).nodes
  const prefix = "MCP tool 'submit_plan' reported tool error for function call: "
  const split = t.output?.lastIndexOf(' with response: [') ?? -1
  if (!t.output?.startsWith(prefix) || split < prefix.length) return
  try { return JSON.parse(t.output.slice(prefix.length, split)).args?.nodes } catch { return }
}

function requiresInternalMail(t: ToolCall) {
  const nodes = rejectedNodes(t)
  return Array.isArray(nodes) && nodes.some(n => Array.isArray(n?.requiredMcp) &&
    n.requiredMcp.some((r: unknown) => obj(r).server === 'harness' && obj(r).tool === 'send_message'))
}

// Match goalPreview / truncateBytes on the server, including the three UTF-8 bytes of the ellipsis.
function goalPreview(goal: string) {
  if (goal.length <= 160) return goal
  const encoder = new TextEncoder()
  if (encoder.encode(goal).length <= 480) return goal
  const { read } = encoder.encodeInto(goal, new Uint8Array(477))
  return goal.slice(0, read) + '…'
}

function planKey(m: Message, nodes: unknown, preview = false) {
  if (!Array.isArray(nodes) || !nodes.length || nodes.some(n => typeof n?.id !== 'string' || !n.id ||
      typeof n.workspaceId !== 'string' || !n.workspaceId || typeof n.goal !== 'string' || !n.goal.trim()) ||
      new Set(nodes.map(n => n.id)).size !== nodes.length) return
  return JSON.stringify([m.sessionId, m.turn, nodes.map(n => [n.id, n.workspaceId, preview ? goalPreview(n.goal.trim()) : n.goal.trim()])])
}

function readPlan(t: ToolCall) {
  const body = receipt(t)
  if (body.error || body.isError || body.ok === false || body.accepted === false) return
  if (body.hasPlan === false) return body
  if (body.hasPlan === true && typeof body.id === 'string' && body.id && Number.isInteger(body.revision) &&
      (Array.isArray(body.nodes) || typeof obj(body.assignment).nodeId === 'string')) return body
}

/** Match before routine polls are filtered. A successful lookup alone never proves a retry ran. */
export function projectToolDiagnostics(messages: Message[], foldQuestion: boolean): ToolStepMessage[] {
  // Avoid parsing routine plan_status receipts on every chunk in an ordinary turn.
  const hasBridgeFailure = messages.some(m => m.tool && deferredTool(m.tool) === 'mcp__harness__plan_status')
  const hasPlanFailure = messages.some(m => m.tool?.status === 'error' && harnessMethod(m.tool) === 'submit_plan')
  if (!hasBridgeFailure && !hasPlanFailure && !messages.some(m => m.tool && harnessMethod(m.tool) === 'ask')) return messages
  const resolutions = new Map<Message, NonNullable<ToolStepMessage[typeof toolResolution]>>()
  const plans = new Set<string>()
  const checks = new Set<string>()
  const questions = new Map<string, Message | null>()
  const byId = new Map<string, Message>()
  const asks = new Map<string, Message | null>()
  const pending: Message[] = []
  const folded = new Set<Message>()
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i], t = m.tool, q = m.question
    if (m.kind === 'question' && q?.source === 'harness' && !q.originSessionId && q.text) {
      const key = JSON.stringify([m.sessionId, m.turn, q.text.trim()])
      questions.set(key, questions.has(key) ? null : m)
      byId.set(JSON.stringify([m.sessionId, m.turn, m.id]), m)
    }
    if (m.kind !== 'tool' || !t || t.execution || t.mcpIdentityConflict || t.bgShell || t.subSessionId) continue
    const method = harnessMethod(t)
    if (method === 'ask') {
      if (t.status === 'ok') pending.push(m)
      const text = obj(t.input).question
      if (typeof text === 'string' && text.trim()) {
        const key = JSON.stringify([m.sessionId, m.turn, text.trim()])
        asks.set(key, asks.has(key) ? null : m)
      }
      continue
    }
    if (t.unconfirmed || t.outputTruncated || t.inputDeferred || t.exitCode || !t.output) continue
    if (hasPlanFailure && method === 'submit_plan') {
      if (t.status === 'ok') {
        const body = readPlan(t)
        if (body?.hasPlan !== true || body.owner !== m.sessionId) continue
        const key = planKey(m, body.nodes)
        if (!key) continue
        if (t.input == null) plans.add(key)
        else {
          // Prefer the full goals when available, even if two different goals share a preview.
          const nodes = obj(t.input).nodes
          if (planKey(m, nodes, true) === key) plans.add(planKey(m, nodes)!)
        }
      } else if (t.status === 'error' && plans.size && planError(t).code === 'requirements') {
        const nodes = rejectedNodes(t)
        const key = planKey(m, nodes)
        if (key && plans.has(key)) resolutions.set(m, 'planAccepted')
        else if (key && plans.has(planKey(m, nodes, true)!)) resolutions.set(m, 'planLater')
      }
    } else if (hasBridgeFailure && method === 'plan_status' && t.status === 'ok' && readPlan(t)) {
      // The one automatic correction runs in a new turn and names the refused message, not the CLI call id.
      if (t.planLookupFor == null) checks.add(JSON.stringify([m.sessionId, m.turn]))
      else if (typeof t.planLookupFor === 'string' && t.planLookupFor) checks.add(JSON.stringify([m.sessionId, m.turn - 1, t.planLookupFor]))
    } else if (checks.size && deferredTool(t) === 'mcp__harness__plan_status' &&
        (checks.has(JSON.stringify([m.sessionId, m.turn])) || checks.has(JSON.stringify([m.sessionId, m.turn, m.id])))) {
      resolutions.set(m, 'planChecked')
    }
  }
  for (const m of pending) {
    const t = m.tool!
    const body = receipt(t)
    if (t.unconfirmed || t.exitCode || body.state !== 'pending' || body.error || body.isError || body.ok === false ||
        body.accepted === false || body.expectedTurn !== m.turn || typeof body.questionId !== 'string' ||
        body.originSessionId && body.originSessionId !== m.sessionId) continue
    const q = byId.get(JSON.stringify([m.sessionId, m.turn, body.questionId]))?.question
    if (!q || failedDelivery(q)) continue
    if (foldQuestion && !m.question && !m.permission && !m.action && !m.link && !m.deliveryState && !m.options?.length &&
        !m.outgoingMessage) folded.add(m)
    else resolveQuestion(m, q)
  }
  // Older blocking ask receipts lack the question id. Require exactly one call and one original card.
  for (const [key, m] of asks) {
    const t = m?.tool, q = questions.get(key)?.question
    if (!m || !q || !t || t.status !== 'error' || t.output?.trim() !== 'Request timed out' ||
        t.unconfirmed || t.outputTruncated || t.inputDeferred || t.exitCode) continue
    resolveQuestion(m, q)
  }
  function failedDelivery(q: NonNullable<Message['question']>) {
    return q.answerDelivery && ['unknown_delivery', 'cancelled', 'not_received'].includes(q.answerDelivery)
  }
  function resolveQuestion(m: Message, q: NonNullable<Message['question']>) {
    if (q.resolved || failedDelivery(q)) return
    if (q.answer?.trim()) resolutions.set(m, 'answered')
    else if (!q.answered && !q.answeredAt) resolutions.set(m, 'open')
  }
  const visible = folded.size ? messages.filter(m => !folded.has(m)) : messages
  if (!resolutions.size) return visible
  return visible.map(m => resolutions.has(m) ? { ...m, [toolResolution]: resolutions.get(m) } : m)
}

export interface StepDiagnostic {
  title: string
  label: string
  description: string
  question?: boolean
  details?: string
  receipt?: boolean
  waiting?: boolean
}

/** Only curated strings belong in the first disclosure. The provider can echo the entire invocation. */
export function stepDiagnostic(m: ToolStepMessage): StepDiagnostic | undefined {
  const t = m.tool!
  if (t.execution || t.mcpIdentityConflict || t.bgShell || t.subSessionId) return
  const method = harnessMethod(t)
  const resolution = m[toolResolution]
  if (method === 'worker_done' && t.status === 'ok' && !t.unconfirmed) {
    const body = receipt(t)
    if (body.ok !== false) return
    const reason = body.state === 'reply_required' ? 'Сначала нужно ответить коллеге.'
      : body.state === 'input_pending' ? 'В очереди оставалось непрочитанное сообщение.'
      : body.state === 'waiting_reply' ? 'Исполнитель ещё ждал ответ коллеги.'
      : body.state === 'reply_unavailable' ? 'Срок ожидания истёк или коллега завершил работу без ответа.'
      : body.state === 'waiting_command' ? 'Фоновая команда ещё не завершилась.' : null
    if (reason) return { title: 'Отчёт исполнителя', label: 'Сдача отложена', description: reason, waiting: true }
  }
  if (method === 'ask' && t.status === 'ok') {
    const body = receipt(t)
    if (body.state === 'waiting_workers') return { title: 'Ожидание исполнителей', label: 'Без вопроса',
      description: 'Исполнители ещё работают. Их результаты придут в чат автоматически.' }
    if (body.state === 'pending') {
      const title = 'Вопрос пользователю'
      if (resolution === 'answered') return { title, question: true, label: 'Ответ сохранён', description: 'Ответ доступен в карточке вопроса.' }
      if (resolution === 'open') return { title, question: true, label: 'Ждёт ответа', description: 'На вопрос можно ответить в его карточке.' }
      return { title, question: true, label: 'Вопрос отправлен', description: 'Проверьте текущий статус в карточке вопроса.', waiting: true }
    }
  }
  if (t.status === 'error' && method === 'ask' && t.output?.trim() === 'Request timed out') {
    const title = 'Вопрос пользователю'
    if (resolution === 'answered') return { title, question: true, label: 'Ответ сохранён',
      description: 'Время ожидания истекло, но ответ сохранён в карточке вопроса.' }
    if (resolution === 'open') return { title, question: true, label: 'Ждёт ответа',
      description: 'Время ожидания истекло. На вопрос всё ещё можно ответить в его карточке.' }
    return { title, question: true, label: 'Тайм-аут',
      description: 'Время ожидания истекло. Ответ не подтверждён. Проверьте карточку вопроса в чате.' }
  }
  const name = deferredTool(t)
  if (name) {
    const title = name === 'mcp__harness__plan_status' ? 'Проверка плана' : 'Вызов инструмента'
    return resolution === 'planChecked'
      ? { title, label: 'Проверено повторно', description: 'При первой попытке инструмент был недоступен. Повторная проверка вернула состояние плана.' }
      : { title, label: 'Недоступно', description: 'При этой попытке инструмент был недоступен. Для повтора агенту нужно обновить список инструментов.' }
  }
  if (method === 'plan_status' && t.status === 'error') return { title: 'Проверка плана', label: 'Ошибка',
    description: 'Не удалось получить состояние плана. Проверьте доступ к плану в этом чате.' }
  if (method !== 'submit_plan' && method !== 'plan_status') return
  if (t.status === 'ok') {
    const body = !t.unconfirmed && !t.exitCode && readPlan(t)
    if (method === 'plan_status') return { title: 'Проверка плана', label: 'Готово', receipt: true,
      description: body ? body.hasPlan ? 'План найден.' : 'План ещё не создан.' : 'Получен ответ на запрос состояния плана.' }
    return { title: 'Передача плана', label: 'Готово', receipt: true,
      description: body && body.hasPlan ? 'План принят.' : 'Получен ответ на передачу плана.' }
  }
  if (t.status !== 'error') return
  const title = 'Передача плана'
  const { code, reason, hint } = planError(t)
  switch (code) {
    case 'requirements': {
      const mail = requiresInternalMail(t)
        ? 'Внутреннюю переписку между исполнителями указали как обязательную внешнюю интеграцию.' : undefined
      const details = mail ?? reason ?? 'План отклонили из-за ошибки в списке обязательных интеграций (requiredMcp).'
      if (resolution === 'planLater') return { title, label: 'Позже план принят',
        description: 'В принятом плане совпадают шаги и проекты. Длинные цели в ответе сокращены.',
        details }
      return resolution === 'planAccepted'
        ? { title, label: 'Исправлено', description: 'План принят после исправления списка интеграций.', details }
        : { title, label: 'План отклонён', description: reason
          ? reason + ' Проверьте настройки интеграции для этого шага.'
          : 'Неверно указаны обязательные интеграции. Оставьте в списке только нужные внешние серверы и инструменты.',
          details: mail ?? hint }
    }
    case 'ACCESS_DENIED':
      return { title, label: 'Нет доступа', description: 'У этого чата нет прав на передачу плана.' }
    case 'ADMISSION_REJECTED':
    case 'INVALID_ARGUMENTS':
      return { title, label: 'План отклонён', description: 'План не прошёл проверку. Перед повторной передачей проверьте параметры шагов.',
        details: [reason, hint].filter(Boolean).join(' ') }
    default:
      return { title, label: 'Ошибка', description: 'Передачу плана не удалось подтвердить. Перед повтором проверьте состояние плана.',
        details: [reason, hint].filter(Boolean).join(' ') }
  }
}
