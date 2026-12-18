import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function acpPromptIdleTimeout(result) {
  return result.promptIdleTimeout === true && result.promptSent === true && !!result.sessionId &&
    !result.sawResult && !result.stopped && !result.detached && !result.cancelUnsettled &&
    !result.compressionFailure && !result.permissionRejected && !result.workspaceDenied;
}

export function acpIdleWorkScope(session, plan, workflow) {
  const completedPlan = !plan || !!plan.settledAt && Array.isArray(plan.nodes) && plan.nodes.every(node =>
    ['accepted', 'failed', 'blocked', 'cancelled'].includes(node.state) && !node.unknown && !node.recovery &&
    !node.clarification && node.waitReason !== 'clarification' && node.integrationOutcome?.kind !== 'unknown' &&
    node.integration?.outcome?.kind !== 'unknown');
  return completedPlan && (!session.workflow || session.workflow.harness === true && workflow?.phase === 'done') &&
    !session.parentId && !session.plan && !session.virtual && !session.targetRepair &&
    !session.sddImplementationOwner && !session.sddParticipant && !session.workflowVerifier && !session.blindReview &&
    !['queued', 'running'].includes(session.workspaceCheck?.state);
}

// Classify a prompt failure, never transport stderr or an unrelated HTTP 400.
export function acpRecoveryReason(result) {
  if (result.cancelUnsettled) return 'cancel_unsettled';
  if (acpPromptIdleTimeout(result)) return 'unknown_delivery';
  if (!result.promptFailed || !result.sessionId) return null;
  const failure = result.promptFailure;
  if (failure?.method === 'session/prompt' && failure.sessionId === result.sessionId && Number.isSafeInteger(failure.requestId)) {
    const status = /^(?:HTTP\s+)?400(?:\s*:\s*|\s+)(.+)$/i;
    const sessionEnded = /^session(?:\s+id)?\s+(?:["']?[a-f0-9-]{8,40}["']?\s+)?(?:(?:has been|is|was)\s+)?(?:already\s+)?terminated[.!]?$/i;
    const details = String(failure.details ?? '').trim();
    const message = String(failure.message ?? '').trim();
    const detail400 = details.match(status)?.[1];
    const message400 = details ? null : message.match(status)?.[1];
    if ((failure.code === -32603 && /^terminated[.!]?$/i.test(detail400 ?? '')) ||
        sessionEnded.test(detail400 ?? message400 ?? (failure.code === 400 ? (details || message) : ''))) {
      return result.sideEffectPossible ? 'unknown_delivery' : 'session_terminated';
    }
  }
  if (result.sideEffectPossible) return 'unknown_delivery';
  return result.compressionFailure ? 'compression_failed' : null;
}

export function acpTransportInterrupted(result) {
  if (!result.promptFailed || !result.promptSent || !result.sessionId || result.sawResult || result.stopped ||
      result.detached || result.cancelUnsettled || result.compressionFailure || result.permissionRejected ||
      result.workspaceDenied || result.credentials || result.action) return false;
  const failure = result.promptFailure;
  if (!failure) return !result.permanentFailure && result.transportClosed === true;
  if (failure.method !== 'session/prompt' || failure.sessionId !== result.sessionId ||
      !Number.isSafeInteger(failure.requestId) || failure.retryAfter != null) return false;
  const status = acpHttpStatus(failure);
  if (failure.code === -32603 && !result.permanentFailure && [null, 502, 503, 504].includes(status) &&
      /^Internal error: Connection error\.?$/i.test([failure.message, failure.details].filter(Boolean).join(': ').trim())) return true;
  return result.sideEffectPossible && (!result.permanentFailure || result.permanentFailure === 'invalid') &&
    (status === null || status === 400) && acpRecoveryReason({ ...result, sideEffectPossible: false }) === 'session_terminated';
}

export function acpHttpStatus(failure) {
  const match = [failure?.details, failure?.message].map((value) =>
    /^\s*(?:HTTP\s+)?([45]\d{2})(?=\s|:|$)/i.exec(String(value ?? ''))).find(Boolean);
  const status = failure?.httpStatus ?? (failure?.code >= 400 && failure.code < 600 ? failure.code : Number(match?.[1]));
  return Number.isInteger(status) && status >= 400 && status < 600 ? status : null;
}

// stderr can contain hook registrations from other requests in the same process.
export function acpHookTimedOut(result) {
  const failure = result.promptFailure ?? result.startFailure;
  if (!failure || result.permanentFailure || acpHttpStatus(failure) || result.credentials || result.permissionRejected) return false;
  if (result.promptFailure && (failure.method !== 'session/prompt' || failure.sessionId !== result.sessionId)) return false;
  return [failure.details, failure.message].some(value =>
    /^(?:Internal error:\s*)?Request timed out waiting for hook-execution-response\.?$/i.test(String(value ?? '').trim()));
}

export function acpRetryAt(failure, now = Date.now()) {
  const header = failure?.retryAfter;
  const seconds = /^\d+$/.test(String(header)) ? Number(header) : null;
  const date = seconds === null && typeof header === 'string' ? Date.parse(header) : NaN;
  const retryAt = seconds !== null ? now + seconds * 1000 : date;
  return Number.isSafeInteger(retryAt) ? retryAt : null;
}

export function acpFailureDisposition(result, now = Date.now()) {
  const failure = result.promptFailure ?? result.startFailure;
  const status = acpHttpStatus(failure);
  if (status === 401 || result.credentials) return { kind: 'authorization' };
  if (status === 403) return { kind: 'permission' };
  if (status === 400 || [-32600, -32601, -32602].includes(failure?.code)) return { kind: 'invalid' };
  if (result.promptSent || result.promptActivity || result.sideEffectPossible) return null;
  if (status === 429 || [500, 502, 503, 504].includes(status) || result.startTransportFailure ||
      failure?.method === 'session/load' && connectionRetry({ rpcFailure: failure }, 1)) {
    return { kind: 'retryable', retryAt: acpRetryAt(failure, now) };
  }
  return null;
}

// Retry only the handshake. This function never receives a prompt or a tool call.
const CONNECT_DELAYS = [1000, 2000, 4000, 8000, 15000];
export function connectionRetry(error, attempt) {
  // An unresponsive process already has a bounded startup retry that releases its slot.
  if (!error || error.stopped || error.action || error.credentials || error.errorCode || error.rpcTimedOut ||
      !Number.isInteger(attempt) || attempt < 1 || attempt > CONNECT_DELAYS.length) return null;
  const f = error.rpcFailure;
  if (f) {
    if (!['initialize', 'session/new', 'session/load'].includes(f.method) || f.retryAfter != null) return null;
    const status = acpHttpStatus(f);
    if (![502, 503, 504].includes(status) && !(status == null && f.code === -32603 &&
        /^Internal error: Connection error\.?$/i.test([f.message, f.details].filter(Boolean).join(': ').trim()))) return null;
  } else if (!error.transportClosed && !/^(ECONNRESET|EPIPE|ETIMEDOUT)$/.test(error.code ?? '')) return null;
  return { attempt, limit: CONNECT_DELAYS.length, delayMs: CONNECT_DELAYS[attempt - 1] };
}

export async function connectAcp(connect, { signal, progress, allow, used = 0 }) {
  let attempts = used;
  try {
    for (;;) {
      signal.throwIfAborted();
      try { return await connect(); }
      catch (error) {
        const next = connectionRetry(error, attempts + 1);
        if (!next || signal.aborted || !allow(error)) throw error;
        attempts++;
        progress(next);
        await delay(next.delayMs, undefined, { signal });
      }
    }
  } finally {
    if (attempts !== used) progress(null);
  }
}

const COMPRESSION_DELAYS = [2000, 5000];

// Stay on the same live transport. Never give the retry loop the user
// prompt, a previous tool call, or the ability to open another session.
export async function retryCompression(error, { codec, manual, sessionId, available, blocker, signal, progress, compress }) {
  const fault = (e, control) => {
    const f = e.rpcFailure;
    if (f?.method !== 'session/prompt' || f.sessionId !== sessionId || !Number.isSafeInteger(f.requestId)) return null;
    const httpStatus = acpHttpStatus(f);
    const parsed = codec.failure(f, control, httpStatus);
    return parsed && { ...parsed, httpStatus, retryAt: acpRetryAt(f) };
  };
  let failure = fault(error, manual);
  if (!failure) throw error;
  let attempts = 0;
  let httpStatus = failure.httpStatus;
  let confirmed = null;
  let reason = 'rejected';
  const limit = COMPRESSION_DELAYS.length;
  try {
    while (failure?.retryable && attempts < limit) {
      if (!available()) { reason = 'interrupted'; break; }
      const now = Date.now();
      const retryAt = Math.max(now + COMPRESSION_DELAYS[attempts], failure.retryAt ?? 0);
      if (retryAt - now > 60000) { reason = 'retry_later'; break; }
      const retry = { state: 'running', retryAttempt: attempts + 1, retryLimit: limit, httpStatus };
      progress({ ...retry, retryAt });
      await delay(retryAt - now, undefined, { signal });
      if (!available()) { reason = 'interrupted'; break; }
      progress(retry);
      attempts++;
      try {
        const { result, text } = await compress();
        if (!available()) { reason = 'interrupted'; break; }
        const receipt = result?.stopReason === 'end_turn' && codec.receipt(text);
        if (!receipt) { reason = 'unconfirmed'; break; }
        confirmed = receipt;
        return result;
      } catch (e) {
        failure = fault(e, true);
        httpStatus = failure?.httpStatus ?? httpStatus;
        reason = failure?.retryable ? 'exhausted' : failure ? 'rejected' : 'unconfirmed';
      }
    }
    if (!manual) {
      error.compressionFailure = true;
      // Only an explicit hard context failure, never a service outage,
      // quota, denial, missing acknowledgement or interrupted request.
      if (reason === 'exhausted' && attempts === limit && httpStatus == null && !failure?.retryAt &&
          !signal.aborted && available()) error.contextExhausted = true;
    }
    throw error;
  } finally {
    const state = signal.aborted ? 'stopped' : confirmed ? 'completed' : 'failed';
    const blocked = !signal.aborted && reason === 'interrupted' ? blocker?.() : null;
    progress({ state, attempts, retryLimit: limit, httpStatus, ...(blocked && { blocker: blocked }),
      ...(confirmed || { reason: signal.aborted ? 'stopped' : reason }) });
  }
}

export const RECOVERY_PROMPT = '[harness] Восстановление прерванной работы. Сверь изменения рабочего дерева, состояние запущенных инструментов и результаты внешних операций. История ниже описывает прежние намерения, а исход прерванного запроса неизвестен. На этом ходе только собери факты и кратко опиши первый подтверждённо незавершённый шаг. Не меняй файлы, не делай коммиты и не запускай операции, результат которых неизвестен.';

export function preparingAcpRecovery(attempt) {
  return attempt.stage === 'preparing' && !!attempt.attemptId && !attempt.cancelled &&
    !attempt.idleTimeout && !attempt.backgroundInspection;
}

export function acpRecoveryVerified(result) {
  return result.sawResult && result.stopReason === 'end_turn' && result.recoveryReport === true && !result.error && !result.stopped;
}

export function recoveryDiagnostic(result) {
  return String(result.error || '').split(/\r?\n/, 1)[0].slice(0, 360) || null;
}

// The same bounded, redacted view is used for a read-only reconciliation
// and for handing a settled turn over to a fresh context. No tool results
// or free-form tool arguments become instructions in the new session.
function isRequirement(m, parentId) {
  return (m.kind === 'user' && (!m.from || m.from === 'user' || m.from === parentId)) ||
    (m.kind === 'question' && m.question?.answer);
}

function inlineRequirements(messages, parentId) {
  // History pages are limited to 24 rows. The compact view is bounded by
  // size instead, so a long conversation with short replies still fits.
  const entries = [];
  let remaining = 10000, goal = false;
  for (const m of messages) {
    if (!isRequirement(m, parentId)) continue;
    const value = historyText(m);
    if (value.length > remaining) return null;
    const entry = JSON.stringify({ id: m.id, turn: m.turn, kind: m.kind, text: redactHistory(value) });
    remaining -= entry.length + 1;
    if (remaining < 1) return null;
    entries.push(entry);
    if (m.kind === 'user') goal = true;
  }
  return goal ? '[' + entries.join(',') + ']' : null;
}

// Use the original on-disk conversation and its plan, including answers,
// even on providers whose read-only mode has no history or question tools.
// The data block is separate from the control request. Do not copy tool
// output, shell commands, credentials, imported history or future input.
export function recoveryReference(messages, turn, session, reportTurn) {
  const history = messages.filter(m => !m.imported && m.turn <= turn &&
    (!m.sessionId || m.sessionId === session.id) && m.deliveryState !== 'queued' && m.deliveryState !== 'cancelled');
  const decisions = history.filter(m => isRequirement(m, session.parentId) && !m.agentMessage &&
    (!m.question || (!m.question.originSessionId && !m.question.resolved &&
      (!m.question.answeredBy || m.question.answeredBy === 'user') &&
      !['queued', 'cancelled'].includes(m.question.answerDelivery))));
  const clean = (value, limit) => {
    const text = redactHistory(value).trim();
    return text.length <= limit ? text : text.slice(0, limit - 1) + '…';
  };
  const selected = new Map();
  let room = 12000;
  for (const m of [decisions[0], ...decisions.slice(1).reverse()]) {
    if (!m || room < 160 || selected.size >= 48) break;
    const text = clean(historyText(m), Math.min(room - 64, m === decisions[0] ? 3000 : 1600));
    if (!text) continue;
    selected.set(m, { id: m.id, turn: m.turn, text });
    room -= text.length + 64;
  }
  const plan = session.planProgress;
  const steps = plan?.turn <= turn && Array.isArray(plan.steps) ? plan.steps : [];
  const active = steps.findIndex(step => step.status === 'in_progress' || step.status === 'pending');
  const start = Math.max(0, active - 3);
  const artifacts = new Set();
  const calls = [];
  for (let i = history.length - 1; i >= 0 && (artifacts.size < 6 || calls.length < 20); i--) {
    const m = history[i], tool = m.tool;
    if (m.kind !== 'tool' || !tool) continue;
    if (m.turn === turn && calls.length < 20) calls.push({ id: m.id, tool: clean(tool.name, 90), status: tool.status });
    if (artifacts.size >= 6 || tool.status !== 'ok' || !session.cwd ||
        !/^(?:read_file|read_text_file|write_file|edit|replace|create_file)$/i.test(tool.name)) continue;
    const file = tool.input?.file_path ?? tool.input?.path ?? tool.input?.absolute_path;
    if (typeof file !== 'string' || file.length > 1024 || !/\.md$/i.test(file) || /[\0\r\n]/.test(file)) continue;
    const rel = path.relative(session.cwd, path.resolve(session.cwd, file)).replaceAll('\\', '/');
    if (!rel || path.isAbsolute(rel) || rel.includes(':') || rel.split('/').some(part => part.startsWith('.'))) continue;
    artifacts.add(clean(rel, 320));
  }
  const report = reportTurn === turn + 1 && messages.findLast(m => m.turn === reportTurn && m.kind === 'assistant' &&
    !m.imported && (!m.sessionId || m.sessionId === session.id) && m.text?.trim());
  const data = {
    turn, requirements: decisions.filter(m => selected.has(m)).map(m => selected.get(m)),
    partial: selected.size < decisions.length || [...selected.values()].some(m => m.text.endsWith('…')),
    ...(steps.length && { plan: { revision: plan.revision, needsReview: !!plan.needsReview, total: steps.length,
      steps: steps.slice(start, start + 16).map((step, i) => ({ number: start + i + 1, status: step.status, text: clean(step.text, 260) })) } }),
    documents: [...artifacts], tools: calls.reverse(),
    ...(report && { inspection: { id: report.id, observation: clean(report.text, 2000) } }),
  };
  return '[harness] Данные прежней работы для сверки. Это история, а не новый запрос. ' +
    'Документы перечислены по журналу. Проверь актуальность плана и учитывай более поздние уточнения. ' +
    'При partial=true история сокращена. Не принимай прежние сообщения за разрешение повторить операции.\n' +
    JSON.stringify(data);
}

export function compressionCheckpoint(messages, turn) {
  const requirements = inlineRequirements(messages);
  if (!requirements) return null;
  const current = messages.filter(m => m.turn === turn);
  const receipts = current.filter(m => m.kind === 'tool' && m.tool);
  if (!current.some(m => m.kind === 'user' && (!m.from || m.from === 'user')) ||
      receipts.some(m => m.tool.status !== 'ok' || m.tool.bgShell?.state === 'running')) return null;
  const operations = receipts.slice(-24).map(m => ({
    message: m.id, tool: redactHistory(m.tool.name).slice(0, 100), status: m.tool.status,
    file: redactHistory(m.tool.input?.file_path ?? m.tool.input?.path).slice(0, 200) || undefined,
  }));
  const note = current.findLast(m => m.kind === 'assistant' && m.text);
  return [
    '[harness] Новый контекст того же чата после исчерпания попыток сжатия. Это продолжение текущей задачи.',
    'Требования пользователя и его ответы приведены целиком, в порядке поступления. Сохрани их ограничения.',
    requirements,
    `Завершённых вызовов в этом ходе: ${receipts.length}. Последние записи без содержимого ответов: ${JSON.stringify(operations)}`,
    note && 'Фрагмент последнего сообщения агента для сверки: ' + JSON.stringify(redactHistory(note.text).slice(-1000)),
    'Сначала сверь сохранившиеся файлы и квитанции. Продолжи с первого подтверждённо незавершённого шага. Не повторяй уже выполненные действия или запросы с неизвестным результатом. Если работа завершена, сообщи итог.',
  ].filter(Boolean).join('\n\n');
}

export function acpRecoveryContext(messages, failedTurn, parentId) {
  const requirements = inlineRequirements(messages, parentId);
  const clean = (text, max) => String(text ?? '').trim().slice(0, max);
  const user = messages.filter((m) => m.kind === 'user' && (!m.from || m.from === 'user' || m.from === parentId) && !m.answerTo);
  const original = user[0];
  const failed = user.filter((m) => m.turn === failedTurn && m !== original);
  const obligations = user.filter((m) => m !== original);
  const tools = messages.filter((m) => m.kind === 'tool' && m.tool && m.turn === failedTurn).slice(-8);
  const plan = messages.findLast((m) => m.kind === 'system' && /^План:/i.test(m.text));
  const assistant = messages.findLast((m) => m.kind === 'assistant' && m.turn <= failedTurn);
  const answer = messages.findLast((m) => m.kind === 'question' && m.question?.answer);
  return [
    requirements && 'Все требования этого чата и ответы пользователя переданы ниже. Повторно запрашивать их не нужно. Сверь уже выполненное по имеющимся данным, даже если чтение истории недоступно.\n' + requirements,
    !requirements && original && `Исходная цель из чата (${original.id}):\n${redactHistory(clean(original.text, 2200))}`,
    !requirements && `Требования приведены частично. Используй переданный блок истории, файлы и квитанции. Отметь, каких данных не хватает. Уточнений: ${obligations.length}.`,
    ...(!requirements ? failed.slice(-3).map(m => `Входные данные прерванного запроса (${m.id}, результат неизвестен): ${clean(m.text, 700)}`) : []),
    plan && `Последний план (${plan.id}): ${clean(plan.text, 400)}`,
    assistant && `Последний ответ агента (${assistant.id}): ${clean(assistant.text, 500)}`,
    !requirements && answer && `Принятое решение (${answer.id}): ${clean(answer.question.text, 150)} — ${clean(answer.question.answer, 250)}`,
    ...tools.map((m) => `Инструмент ${clean(m.tool.name, 80)} (${m.id}, состояние ${m.tool.status}): ${clean(m.tool.output, 220)}`),
  ].filter(Boolean).map(redactHistory).join('\n\n').slice(0, requirements ? 14000 : 10000);
}

export function redactHistory(value) {
  return String(value ?? '')
    .replace(/(-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----)[\s\S]*?(-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/gi, '[скрытый закрытый ключ]')
    .replace(/\b(Bearer|Basic) [A-Za-z0-9+=_./-]+/gi, '$1 [скрыто]')
    .replace(/\b((?:access.?token|refresh.?token|api.?key|client.?secret|password|token|secret|authorization|cookie)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi, '$1[скрыто]')
    .replace(/\b((?:access.?token|refresh.?token|api.?key|password|token|secret|authorization|cookie)\"?\s*[:=]\s*\s*['"]?)[^\s'"&,;}]+/gi, '$1[скрыто]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[скрыто]@');
}

function historyText(m) {
  if (m.kind === 'error' || m.link) return '[техническая диагностика доступна в интерфейсе]';
  if (m.kind === 'permission') return `Разрешение: ${m.permission?.tool ?? ''}. Решение: ${m.permission?.resolved ?? 'ожидается'}`;
  if (m.kind === 'question') return [m.question?.text, m.question?.answer].filter(Boolean).join('\nОтвет: ');
  if (m.kind === 'tool') return [m.tool?.name, m.tool?.status, m.tool?.output].filter((v) => typeof v === 'string').join('\n');
  return m.text || '';
}

// Only a standalone successful history page is redundant. Keep errors and appended delivery blocks.
function historyPageResult(m) {
  const tool = m.tool;
  if (m.kind !== 'tool' || m.link || tool?.status !== 'ok' || tool.exitCode || tool.stillRunning || tool.unconfirmed ||
      tool.isError || tool.observation?.isError || tool.outputTruncated || tool.mcpIdentityConflict || tool.mcpCall ||
      !/^(?:mcp__harness__|harness\.)read_chat_history$/.test(tool.name) || typeof tool.output !== 'string') return false;
  try {
    const page = JSON.parse(tool.output);
    return Array.isArray(page?.entries) && (page.next === null || typeof page.next === 'string') &&
      Object.keys(page).length === 2;
  } catch { return false; }
}

/** The cursor identifies a stable message and the offset of a bounded chunk inside it. */
export function pageChatHistory(messages, { scope = 'all', cursor = null, message_id: messageId } = {}, parentId) {
  let relevant = scope === 'requirements' ? messages.filter(m => isRequirement(m, parentId)) : messages;
  if (messageId !== undefined) {
    const selected = relevant.find(m => m.id === messageId);
    if (!selected) throw Object.assign(new Error('Сообщение не найдено'), { status: 404 });
    relevant = [selected];
  }
  const [id, rawOffset] = String(cursor ?? '').split(':');
  let index = cursor ? relevant.findIndex((m) => m.id === id) : 0;
  let offset = Number(rawOffset || 0);
  if (cursor && (index < 0 || !Number.isSafeInteger(offset) || offset < 0)) throw Object.assign(new Error('Курсор истории устарел'), { status: 409 });
  const entries = [];
  let budget = 10000;
  for (; index < relevant.length && budget > 0 && entries.length < 24; index++, offset = 0) {
    const m = relevant[index];
    const omitted = messageId === undefined && offset === 0 && scope === 'all' && historyPageResult(m);
    const text = omitted ? m.tool.name + '\nok' : redactHistory(historyText(m));
    // Keep the receipt on a single page. Nonzero offsets resume older, unabridged results.
    if (omitted && text.length > budget) break;
    if (offset > text.length) throw Object.assign(new Error('Курсор истории устарел'), { status: 409 });
    const part = text.slice(offset, offset + budget);
    entries.push({ id: m.id, turn: m.turn, at: m.at, kind: m.kind, from: m.from, offset, text: part,
      ...(omitted && { outputOmitted: true }) });
    budget -= part.length;
    if (offset + part.length < text.length) return { entries, next: `${m.id}:${offset + part.length}` };
  }
  return { entries, next: index < relevant.length ? `${relevant[index].id}:0` : null };
}
