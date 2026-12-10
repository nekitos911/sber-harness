import { createHash } from 'node:crypto';

const MAX_BYTES = 256000;
const deniedTitles = new Set([
  'access denied', 'access forbidden', 'forbidden', 'unauthorized', 'authentication required', 'authorization required',
  'login', 'login required', 'sign in', 'sign in required', 'log in', 'please sign in', 'please log in',
  'доступ запрещён', 'доступ запрещен', 'нет доступа', 'доступ ограничен', 'требуется авторизация', 'необходима авторизация',
  'вход', 'войти', 'вход в систему', 'войдите в систему', 'документ не найден', 'страница не найдена',
  'not found', 'page not found', 'document not found', 'internal server error',
]);

function deniedTitle(value) {
  const line = String(value ?? '').split(/\r?\n/, 1)[0].trim().replace(/^#{1,6}\s+/, '').replace(/^\*\*|\*\*$/g, '');
  const title = line.split(/:\s|[.!?]$/u, 1)[0].trim().toLowerCase();
  return deniedTitles.has(title) || /^(?:HTTP\/\d(?:\.\d)?\s+|HTTP\s+)?(?:401|403|404|407|410|429|50[0234])(?:\s|$)/iu.test(title) ||
    /^(?:(?:please )?(?:sign|log) in to (?:access|continue|view|read)|(?:войдите|авторизуйтесь),? чтобы (?:получить доступ|просмотреть|продолжить)|у вас нет (?:доступа|прав))(?:\s|$)/iu.test(title);
}

const rejected = (reason) => ({ status: 'unavailable', reason });
const acceptedStatus = (value) => value === undefined || value === 'ok' || value === 'read' ||
  Number.isInteger(value) && value >= 200 && value < 300 && ![204, 205, 206].includes(value);

/** Evaluate a result already obtained from an installed reader. A tool call or a login body is not evidence. */
export function documentObservation(message, address, { floor = 0, context = {} } = {}) {
  if (!message || message.at < floor) return rejected('Нужен свежий успешный результат чтения удалённого источника');
  const tool = message.tool;
  const receipt = tool.sourceRead;
  if (receipt) {
    if (receipt.address !== address || !Number.isSafeInteger(receipt.readAt) || receipt.readAt < floor || receipt.readAt > Date.now() + 1000 ||
        Object.entries(context).some(([key, value]) => value != null && (key !== 'source' || receipt.status === 'read') && receipt.metadata?.[key] !== value)) {
      return rejected('Результат чтения относится к другому адресу, задаче или ревизии');
    }
    if (receipt.status !== 'read') return rejected(typeof tool.output === 'string' && tool.output ? tool.output.slice(0, 240) : 'Источник недоступен');
  }
  if (tool.status !== 'ok' || typeof tool.output !== 'string' || Buffer.byteLength(tool.output) > MAX_BYTES) {
    return rejected('Инструмент не вернул доступный компактный документ');
  }
  let body = tool.output;
  const serialized = body.replace(/^\uFEFF/, '').trim();
  let readAt = receipt?.readAt ?? message.at;
  if (!receipt && /^(?:\{\s*(?:"|\})|\[\s*\{)/u.test(serialized)) {
    let response;
    try { response = JSON.parse(serialized); } catch { return rejected('Ответ инструмента повреждён'); }
    const metadata = response?.metadata;
    if (!response || Array.isArray(response) || response.error || response.isError === true || response.ok === false || response.complete === false ||
        [response.status, response.statusCode, response.httpStatus, metadata?.statusCode, metadata?.httpStatus].some((value) => !acceptedStatus(value))) {
      return rejected('Инструмент сообщил об ошибке доступа или чтения');
    }
    if ([response.address, response.url, response.finalUrl, response.canonicalUrl, metadata?.finalUrl].some((url) => url !== undefined && url !== address) ||
        response.redirected === true || metadata?.redirected === true || response.redirects?.length) return rejected('Инструмент вернул другой адрес вместо запрошенного документа');
    if (metadata && Object.entries(context).some(([key, value]) => metadata[key] !== undefined && metadata[key] !== value)) {
      return rejected('Результат чтения относится к другой задаче, ревизии или сессии');
    }
    const format = (response.contentType ?? metadata?.contentType)?.split?.(';')[0].trim().toLowerCase();
    if (format && !['text/markdown', 'text/plain', 'text/x-markdown'].includes(format)) return rejected('Инструмент не вернул текст документа');
    if (deniedTitle(response.title)) return rejected('Инструмент вернул страницу входа или отказ вместо документа');
    if (response.readAt !== undefined) {
      const observedAt = typeof response.readAt === 'string' ? Date.parse(response.readAt) : response.readAt;
      if (!Number.isSafeInteger(observedAt) || observedAt < floor || observedAt > Date.now() + 1000) {
        return rejected('Инструмент вернул устаревшее или неподтверждённое чтение');
      }
      readAt = observedAt;
    }
    body = response.body ?? response.text ?? (typeof response.content === 'string' ? response.content : null);
  }
  if (typeof body !== 'string' || !body.trim() || Buffer.byteLength(body) > MAX_BYTES || /^\s*<(?=[\w!/])/iu.test(body) || deniedTitle(body)) {
    return rejected('Инструмент вернул пустой текст, HTML, страницу входа или ошибку вместо документа');
  }
  return { status: 'read', address, body, readAt, digest: createHash('sha256').update(body).digest('hex') };
}

/** Use the same acceptance rules before persisting a bounded reader's audit receipt. */
export function receivedDocument(address, payload, startedAt) {
  if (payload?.address !== address || payload.status !== 'read') return rejected('Инструмент не подтвердил точный адрес документа');
  const at = Date.now();
  return documentObservation({ at, tool: { status: 'ok', output: JSON.stringify(payload) } }, address, { floor: startedAt });
}
