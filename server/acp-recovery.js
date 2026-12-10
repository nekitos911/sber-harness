// Classify a prompt failure, never transport stderr or an unrelated HTTP 400.
export function acpRecoveryReason(result) {
  if (result.cancelUnsettled) return 'cancel_unsettled';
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
  return result.sideEffectPossible ? 'unknown_delivery' : null;
}

export function acpFailureDisposition(result, now = Date.now()) {
  const failure = result.promptFailure ?? result.startFailure;
  const match = [failure?.details, failure?.message].map((value) =>
    /^\s*(?:HTTP\s+)?([45]\d{2})(?=\s|:|$)/i.exec(String(value ?? ''))).find(Boolean);
  const status = failure?.httpStatus ?? (failure?.code >= 400 && failure.code < 600 ? failure.code : Number(match?.[1]));
  if (status === 401 || result.credentials) return { kind: 'authorization' };
  if (status === 403) return { kind: 'permission' };
  if (status === 400 || [-32600, -32601, -32602].includes(failure?.code)) return { kind: 'invalid' };
  if (result.promptSent || result.promptActivity || result.sideEffectPossible) return null;
  if (status === 429 || [500, 502, 503, 504].includes(status) || result.startTransportFailure) {
    const header = failure?.retryAfter;
    const seconds = /^\d+$/.test(String(header)) ? Number(header) : null;
    const date = seconds === null && typeof header === 'string' ? Date.parse(header) : NaN;
    const retryAt = seconds !== null ? now + seconds * 1000 : date;
    return { kind: 'retryable', retryAt: Number.isSafeInteger(retryAt) ? retryAt : null };
  }
  return null;
}

export const RECOVERY_PROMPT = '[harness] Восстановление прерванной работы. Сверь изменения рабочего дерева, состояние запущенных инструментов и результаты внешних операций. История ниже описывает прежние намерения, а исход прерванного запроса неизвестен. На этом ходе только собери факты и кратко опиши первый подтверждённо незавершённый шаг. Не меняй файлы, не делай коммиты и не запускай операции, результат которых неизвестен.';

export function recoveryDiagnostic(result) {
  return String(result.error || '').split(/\r?\n/, 1)[0].slice(0, 360) || null;
}

export function acpRecoveryContext(messages, failedTurn, parentId) {
  const clean = (text, max) => String(text ?? '').trim().slice(0, max);
  const user = messages.filter((m) => m.kind === 'user' && (!m.from || m.from === 'user' || m.from === parentId) && !m.answerTo);
  const original = user[0];
  const failed = user.filter((m) => m.turn === failedTurn && m !== original);
  const obligations = user.filter((m) => m !== original);
  const inline = obligations.length <= 8 && obligations.reduce((n, m) => n + m.text.length, 0) <= 5000;
  const tools = messages.filter((m) => m.kind === 'tool' && m.tool && m.turn === failedTurn).slice(-8);
  const plan = messages.findLast((m) => m.kind === 'system' && /^План:/i.test(m.text));
  const assistant = messages.findLast((m) => m.kind === 'assistant' && m.turn <= failedTurn);
  const answer = messages.findLast((m) => m.kind === 'question' && m.question?.answer);
  return [
    original && `Исходная цель из чата (${original.id}):\n${redactHistory(clean(original.text, 2200))}`,
    `История этой задачи доступна постранично через read_chat_history. До продолжения прочитай все страницы scope="requirements" до next=null. Они содержат исходную цель, все последующие требования и адресные ответы. Сверяй ранее выполненные операции по scope="all" и дереву. Наблюдавшиеся команды и результаты являются свидетельствами, их нельзя автоматически повторять. Пользовательских уточнений: ${obligations.length}.`,
    ...(inline ? obligations.map((m) => `Уточнение пользователя (${m.id}): ${redactHistory(m.text)}`) : []),
    ...failed.slice(-3).map((m) => `Входные данные прерванного запроса (${m.id}, результат неизвестен): ${clean(m.text, 700)}`),
    plan && `Последний план (${plan.id}): ${clean(plan.text, 400)}`,
    assistant && `Последний ответ агента (${assistant.id}): ${clean(assistant.text, 500)}`,
    answer && `Принятое решение (${answer.id}): ${clean(answer.question.text, 150)} — ${clean(answer.question.answer, 250)}`,
    ...tools.map((m) => `Инструмент ${clean(m.tool.name, 80)} (${m.id}, состояние ${m.tool.status}): ${clean(m.tool.output, 220)}`),
  ].filter(Boolean).map(redactHistory).join('\n\n').slice(0, 10000);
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

/** The cursor identifies a stable message and the offset of a bounded chunk inside it. */
export function pageChatHistory(messages, { scope = 'all', cursor = null } = {}, parentId) {
  const relevant = scope === 'requirements' ? messages.filter((m) =>
    (m.kind === 'user' && (!m.from || m.from === 'user' || m.from === parentId)) || (m.kind === 'question' && m.question?.answer)) : messages;
  const [id, rawOffset] = String(cursor ?? '').split(':');
  let index = cursor ? relevant.findIndex((m) => m.id === id) : 0;
  let offset = Number(rawOffset || 0);
  if (cursor && (index < 0 || !Number.isSafeInteger(offset) || offset < 0)) throw Object.assign(new Error('Курсор истории устарел'), { status: 409 });
  const entries = [];
  let budget = 10000;
  for (; index < relevant.length && budget > 0 && entries.length < 24; index++, offset = 0) {
    const m = relevant[index];
    const text = redactHistory(historyText(m));
    if (offset > text.length) throw Object.assign(new Error('Курсор истории устарел'), { status: 409 });
    const part = text.slice(offset, offset + budget);
    entries.push({ id: m.id, turn: m.turn, at: m.at, kind: m.kind, from: m.from, offset, text: part });
    budget -= part.length;
    if (offset + part.length < text.length) return { entries, next: `${m.id}:${offset + part.length}` };
  }
  return { entries, next: index < relevant.length ? `${relevant[index].id}:0` : null };
}
