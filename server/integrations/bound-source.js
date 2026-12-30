// Scoped MCP reads and verification. Callers never supply a server, tool or argument map.
import { redactHistory } from '../acp-recovery.js';
import { receivedDocument } from '../document-observation.js';
import { canReadThroughMcp, mcpSessionRole } from '../launchers.js';
import { credentialScope, mcpIntegrationRoles, serverDefs, toolResultValue } from '../mcp-client.js';
import { canCallTool } from '../orchestration-policy.js';
import { validArtifactPath } from '../required-mcp.js';
import { parseSpecPrUrl, readPullRequest } from './pr.js';
import { readBoundIssue } from './tasks.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const MAX_SOURCE_BYTES = 64000;

function safeUrl(address) {
  if (typeof address !== 'string' || address.length > 2000) return null;
  try {
    const url = new URL(address);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
        [...url.searchParams.keys()].some(key => /token|secret|password|credential|signature|^sig$|^api[_-]?key$/i.test(key))) return null;
    if (/%(?:2f|5c|25)/i.test(url.pathname)) return null;
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.split(/[\\/]/).some(part => /^(?:\.|secrets?(?:[._-]|$)|credentials?(?:[._-]|$)|private[-_]?key|id_rsa)/i.test(part))) return null;
    return url;
  } catch {
    return null;
  }
}

function documentReaders(config, url) {
  const readers = Array.isArray(config.integrations?.documentReaders) ? config.integrations.documentReaders : [];
  return readers.filter(reader => {
    if (reader?.enabled !== true || !/^(?:user:)?[\w.-]{1,96}$/.test(reader.server ?? '') ||
        !/^[\w.:-]{1,96}$/.test(reader.tool ?? 'read_document') || !/^[a-z][\w-]{0,47}$/i.test(reader.urlArg ?? 'url')) return false;
    return withinPrefix(url, safeUrl(reader.urlPrefix));
  });
}

const idPattern = /^[\w.-]{1,64}$/;
const atPath = (value, path) => path.split('.').reduce((entry, key) =>
  entry && typeof entry === 'object' && Object.hasOwn(entry, key) ? entry[key] : undefined, value);
const withinPrefix = (url, prefix) => prefix && !prefix.search && !prefix.hash && prefix.pathname !== '/' &&
  url.origin === prefix.origin && (url.pathname === prefix.pathname || url.pathname.startsWith(prefix.pathname.replace(/\/$/, '') + '/'));

function validArtifactGrant(op) {
  const { paths, pathArg, contentArg } = op.artifact ?? {};
  const validArg = (key) => typeof key === 'string' && /^[a-z][\w-]{0,47}$/i.test(key) &&
    !(key in Object.prototype) && !/password|credential|secret|authorization|token|key|cookie/i.test(key) && !Object.hasOwn(op.args ?? {}, key);
  return op.mode === 'verify' && op.artifact && Object.keys(op.artifact).every(key => ['paths', 'pathArg', 'contentArg'].includes(key)) &&
    Array.isArray(paths) && paths.length > 0 && paths.length <= 32 && paths.every(validArtifactPath) &&
    validArg(pathArg) && validArg(contentArg) && pathArg !== contentArg &&
    typeof op.resultPath === 'string' &&
    !op.resultPath.split('.').some(key => /^(?:constructor|prototype|__proto__)$|password|credential|secret|authorization|token|api[_-]?key|cookies?/i.test(key));
}

function scopedOperations(config) {
  const operations = config.integrations?.scopedOperations;
  if (!Array.isArray(operations)) return [];
  return operations.filter((op) => op?.enabled === true &&
    (op.effect === undefined || op.effect === (op.mode === 'verify' ? 'VALIDATE' : 'READ')) && typeof op.id === 'string' && idPattern.test(op.id) &&
    typeof op.server === 'string' && /^(?:user:)?[\w.-]{1,96}$/.test(op.server) &&
    (op.mode === 'resource' ? !('tool' in op) && !('args' in op) && !('urlArg' in op)
      : typeof op.tool === 'string' && /^[\w.:-]{1,96}$/.test(op.tool)) &&
    ['roles', 'profiles', 'workspaces'].every((key) => Array.isArray(op[key]) && op[key].length &&
      op[key].every((value) => typeof value === 'string' && idPattern.test(value))) &&
    op.connection && typeof op.connection === 'object' && typeof op.connection.credentialScope === 'string' &&
    (!('artifact' in op) || validArtifactGrant(op)) &&
    (!('args' in op) || op.args && typeof op.args === 'object' && !Array.isArray(op.args) &&
      Buffer.byteLength(JSON.stringify(op.args)) <= 8000) &&
    (op.mode === 'read' && typeof op.urlArg === 'string' && /^\w{1,48}$/.test(op.urlArg) && !(op.urlArg in Object.prototype) && safeUrl(op.urlPrefix) ||
      op.mode === 'resource' && resourceConnection(op.connection) && !!safeUrl(op.urlPrefix) ||
      op.mode === 'verify' && typeof op.resultPath === 'string' && /^[\w-]+(?:\.[\w-]+){0,7}$/.test(op.resultPath)));
}

function resourceConnection(pin) {
  const endpoint = safeUrl(pin.url);
  return pin.readOnlyPrincipal === true && pin.transport === 'http' && endpoint && !endpoint.search && !endpoint.hash &&
    (endpoint.protocol === 'https:' || ['127.0.0.1', '[::1]'].includes(endpoint.hostname)) &&
    (pin.authorizationSha256 === undefined ||
      (typeof pin.authorizationSha256 === 'string' && /^[a-f0-9]{64}$/.test(pin.authorizationSha256)));
}

function scopeReason(config, actor, op, defs) {
  const def = defs[op.server];
  const pin = op.connection;
  if (!canCallTool('workflow_read_source', actor)) return 'session';
  if (!actor.workspaceId || !op.workspaces.includes(actor.workspaceId)) return 'workspace';
  if (!op.profiles.includes(actor.agent)) return 'profile';
  if (!op.roles.includes(mcpSessionRole(actor))) return 'role';
  if (!def || pin.transport !== def.transport || pin.credentialScope !== credentialScope(def) ||
      (def.transport === 'http' ? typeof pin.url !== 'string' || pin.url !== def.url
        : typeof pin.command !== 'string' || pin.command !== def.command || !Array.isArray(pin.args) ||
            JSON.stringify(pin.args) !== JSON.stringify(def.args ?? []))) return 'connection';
  if (op.mode === 'resource' && (def.rejectUnauthorized === false || Object.values(defs).some((entry) =>
    credentialScope(entry) === pin.credentialScope && mcpIntegrationRoles(config, entry.name).length))) return 'connection';
  if (!def.enabled) return 'disabled';
  return canReadThroughMcp(config, actor, op.server, { definitions: defs }) ? null : 'excluded';
}

const uniqueOperations = (config) => {
  const operations = scopedOperations(config);
  const seen = new Set();
  const duplicates = new Set();
  for (const { id } of operations) {
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return operations.filter(({ id }) => !duplicates.has(id));
};

const standaloneOperation = (op) => op.mode === 'verify' || op.mode === 'resource' && op.allowUnbound === true;

export function validationOperation(config, mcp, actor, req, definitions = serverDefs(config)) {
  const matches = uniqueOperations(config).filter(op => (!req.operation || op.id === req.operation) &&
    op.artifact?.paths.includes(req.artifactPath) && op.server === req.server && op.tool === req.tool &&
    (!req.expect || req.expect.op === 'equals' && req.expect.value === true && req.expect.path.join('.') === op.resultPath) &&
    !scopeReason(config, actor, op, definitions) && validationConnection(mcp, op));
  return matches.length === 1 ? matches[0] : null;
}

export function artifactValidationOperation(config, mcp, actor, id, file, definitions = serverDefs(config)) {
  const op = uniqueOperations(config).find(row => row.id === id);
  return op?.artifact?.paths.includes(file) && !scopeReason(config, actor, op, definitions) && validationConnection(mcp, op) ? op : null;
}

function validationConnection(mcp, op) {
  const pin = op.connection;
  // For a validation grant, an omitted HTTP authorization pin means an unauthenticated connection.
  return pin.transport === 'http'
    ? mcp.scopedConnectionAvailable(op.server, { ...pin, readOnlyPrincipal: true }, true)
    : mcp.scopedConnectionAvailable(op.server, pin);
}

export function validationArguments(op, req, artifact) {
  return { ...op.args, [op.artifact.pathArg]: req.artifactPath, [op.artifact.contentArg]: artifact.content };
}

export function scopedOperationCatalog(config, actor, definitions, { unbound = false } = {}) {
  const operations = uniqueOperations(config);
  if (!operations.length) return [];
  definitions ??= serverDefs(config);
  return operations.filter(op => !unbound || standaloneOperation(op)).map((op) => ({
    id: op.id, mode: op.mode, connectionRef: op.server, roles: op.roles, reason: scopeReason(config, actor, op, definitions),
  })).map((op) => ({ ...op, available: op.reason === null }));
}

const gatewayEvidence = Object.freeze({ source: 'scoped_operation', satisfiesNativeRequiredMcp: false, reason: 'native_call_required' });

// Gateway metadata describes the public operation, never its credentials, server argv or fixed backend arguments.
export function scopedGateway(config, mcp, actor, task, action, args) {
  const operation = args.operation;
  if (action !== 'search' && (typeof operation !== 'string' || !idPattern.test(operation))) fail(400, 'Укажите ID операции');
  const grants = uniqueOperations(config);
  const defs = serverDefs(config);
  const allowed = scopedOperationCatalog(config, actor, defs, { unbound: !task }).filter(op => op.available);
  const visible = new Set(allowed.map(op => op.id));
  const usable = op => visible.has(op.id) && (op.artifact ? validationConnection(mcp, op) :
    mcp.scopedConnectionAvailable(op.server, op.connection, op.mode === 'resource'));
  const brief = op => ({ id: op.id, effect: op.mode === 'verify' ? 'VALIDATE' : 'READ' });
  if (action === 'search') {
    const { query = '', offset = 0, limit = 20 } = args;
    if (typeof query !== 'string' || query.length > 96 || !Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 40) fail(400, 'Неверные параметры поиска операций');
    const q = query.trim().toLowerCase();
    const rows = grants.filter(op => (!q || op.id.toLowerCase().includes(q) || op.server.toLowerCase().includes(q) ||
      brief(op).effect.toLowerCase() === q) && usable(op));
    const page = rows.slice(offset, offset + limit).map(brief);
    return { operations: page, nextOffset: offset + page.length < rows.length ? offset + page.length : null };
  }
  const op = grants.find(op => op.id === operation);
  if (!op || !usable(op)) fail(403, 'Операция недоступна для этой сессии');
  const properties = { operation: { type: 'string', const: op.id } };
  const required = ['operation'];
  const artifactPaths = op.artifact && [...new Set(op.artifact.paths)];
  if (artifactPaths) {
    properties.artifactPath = { type: 'string', enum: artifactPaths };
    if (artifactPaths.length > 1) required.push('artifactPath');
  }
  if (op.mode !== 'verify') {
    properties.address = { type: 'string', format: 'uri', maxLength: 2000, description: 'Exact task-bound URL or explicitly granted resource URI.' };
    required.push('address');
  }
  return { ...brief(op), ...(artifactPaths && { artifactPaths }), inputSchema: { type: 'object', additionalProperties: false, properties, required },
    evidence: artifactPaths ? { source: 'mediated_validation', canSatisfyArtifactRequirement: true } : gatewayEvidence };
}

async function scopedOperation({ config, mcp, actor, task, operation, address, authorize, sourceKind = 'document', routeUnavailable, validation }) {
  const result = (reason) => ({ address: null, operation, status: 'unavailable', reason, readAt: Date.now() });
  const locate = () => uniqueOperations(config).find((op) => op.id === operation);
  const op = locate();
  if (!op) return result('Операция не разрешена оператором');
  const before = JSON.stringify(op);
  const reason = scopeReason(config, actor, op, serverDefs(config));
  if (reason) return result('Операция недоступна в этой области: ' + reason);
  let args = op.args ?? {};
  if (op.artifact) {
    if (!validation || validation.operation !== before) return result('Нет допустимого артефакта текущей попытки');
    args = validation.args;
  }
  if (op.mode !== 'verify') {
    const url = safeUrl(address);
    if (!url || !withinPrefix(url, safeUrl(op.urlPrefix))) fail(403, 'Ссылка вне области разрешённой операции');
    const bound = sourceKind === 'task' ? boundTaskAddress(task) === address :
      sourceKind === 'pr' ? task?.pr?.url === address : boundDocument(task, address);
    if ((task || !standaloneOperation(op)) && !bound) {
      fail(403, 'Нужна точная ссылка из актуальной привязанной задачи');
    }
    if (op.mode === 'read') args = { ...args, [op.urlArg]: address };
  } else if (address != null) fail(400, 'Аргументы проверки задаёт оператор');

  try {
    const started = Date.now();
    const checkScope = () => {
      authorize?.();
      if (JSON.stringify(locate()) !== before || scopeReason(config, actor, op, serverDefs(config))) {
        fail(409, 'Политика изменилась во время выполнения');
      }
      if (op.artifact) validation.authorize();
    };
    let cleanText = redactHistory;
    let value;
    if (op.mode === 'resource') {
      const content = await mcp.readDeclaredResource(op.server, address, { connection: op.connection, authorize: checkScope });
      if (Buffer.byteLength(content.text) > MAX_SOURCE_BYTES) return result('Текст ресурса превышает допустимый размер');
      value = { address: content.uri, status: 'read', body: content.text, contentType: content.mimeType };
    } else {
      const exactHttpPrincipal = !!op.artifact && op.connection.transport === 'http';
      const connection = exactHttpPrincipal ? { ...op.connection, readOnlyPrincipal: true } : op.connection;
      const raw = await mcp.callReadTool(op.server, op.tool, args, { authorize: checkScope, connection, exactHttpPrincipal,
        redact: fn => { cleanText = text => redactHistory(fn(text)); } });
      if (op.artifact) {
        checkScope();
        const state = validation.observe(raw);
        if (state === 'unknown') return result('Инструмент не вернул определённый результат проверки');
        return { address: null, operation, status: 'verified', passed: state === 'passed', readAt: Date.now(), metadata: { source: 'operation' } };
      }
      value = toolResultValue(raw);
    }
    checkScope();
    if (op.mode === 'verify') {
      const passed = atPath(value, op.resultPath);
      const failedStatus = [value?.statusCode, value?.httpStatus].some((code) =>
        code !== undefined && (!Number.isInteger(code) || code < 200 || code >= 300));
      if (typeof passed !== 'boolean' || value?.error || value?.isError === true || failedStatus) {
        return result('Инструмент не вернул предметный результат проверки');
      }
      return { address: null, operation, status: 'verified', passed, readAt: Date.now(), metadata: { source: 'operation' } };
    }
    const observed = receivedDocument(address, value, started);
    if (observed.status !== 'read' || Buffer.byteLength(observed.body) > MAX_SOURCE_BYTES) {
      return result('Инструмент не подтвердил чтение точного адреса');
    }
    return { address, operation, status: 'read', body: cleanText(observed.body), readAt: observed.readAt, metadata: { source: sourceKind } };
  } catch (error) {
    if (error.status === 409) return result('Политика изменилась во время выполнения');
    if (error.kind === 'timeout' && !routeUnavailable) return { ...result('Операция не ответила за установленное время'), reasonCode: 'timeout' };
    if (op.mode === 'resource' && (error.status === 424 || ['transport', 'timeout', 'unsupported'].includes(error.kind)) &&
        error.status !== 401 && error.status !== 403) routeUnavailable?.();
    if (op.mode === 'resource') {
      const reasons = { 403: 'Не подтверждена идентичность подключения ресурса', 404: 'Сервер не объявил точный ресурс',
        424: 'Поддержка ресурса не подтверждена сервером' };
      return result(reasons[error.status] ?? 'Сервер не вернул подтверждённый текст ресурса');
    }
    return result('Инструмент не подтвердил выполнение операции');
  }
}

function boundDocument(task, address) {
  if (task?.sourceSnapshot?.status !== 'read' || !task.sourceSnapshot.digest) return null;
  const ref = [...(task.documentSources ?? []), ...(task.sourceSnapshot.referenceLinks ?? [])]
    .find((entry) => (entry.url ?? entry.path) === address);
  const legacy = !ref?.classification && ref?.status === 'not-applicable' && ref.reason === 'Ссылка не обозначена как обязательная СА или SDD';
  return ref && (legacy || (ref.classification ?? ref.status) !== 'not-applicable') ? { ref, legacy } : null;
}

function boundTaskAddress(task) {
  const snapshot = task?.sourceSnapshot;
  return snapshot?.status === 'read' && snapshot.digest && (!snapshot.ref || snapshot.ref === task.externalUrl) &&
    safeUrl(task.externalUrl) ? task.externalUrl : null;
}

const reasons = {
  connection: 'Не подтверждена идентичность подключения',
  disabled: 'Подключение источника отключено',
  excluded: 'Источник исключён политикой роли, профиля, пользователя, проекта или команды',
  role: 'Разрешение источника не выдано этой роли',
  profile: 'Разрешение источника не выдано этому профилю',
  workspace: 'Разрешение источника не выдано этому проекту',
  session: 'Чтение источника недоступно для этой сессии',
};

function chooseScopedRead(config, actor, url, { bound }) {
  const operations = uniqueOperations(config).filter(op => (bound || op.allowUnbound === true) &&
    (op.mode === 'resource' || (bound && op.mode === 'read')) && withinPrefix(url, safeUrl(op.urlPrefix)));
  if (!operations.length) return {};
  const definitions = serverDefs(config);
  const candidatesFor = (mode) => operations.filter((op) => op.mode === mode)
    .map((op) => ({ op, reason: scopeReason(config, actor, op, definitions) }));
  let reason;
  for (const mode of ['resource', 'read']) {
    const candidates = candidatesFor(mode);
    const valid = candidates.filter(entry => !entry.reason);
    if (valid.length > 1) return { blocked: true, reason: 'Несколько разрешённых подключений подходят к точному адресу' };
    if (valid.length === 1) {
      const readCandidates = mode === 'resource' ? candidatesFor('read').filter((entry) => !entry.reason) : [];
      const alternative = readCandidates.length === 1 ? readCandidates[0].op : null;
      return { operation: valid[0].op.id, alternative: alternative?.id, binding: JSON.stringify([valid[0].op, alternative]) };
    }
    if (candidates.some(entry => entry.reason === 'connection')) return { blocked: true, reason: reasons.connection };
    reason ??= candidates[0]?.reason;
  }
  return { reason: reasons[reason] };
}

export async function readBoundSource({ config, mcp, actor, task, kind, address, operation, authorize, validation }) {
  if (kind === 'operation') return scopedOperation({ config, mcp, actor, task, operation, address, authorize, validation });
  if (operation !== undefined) fail(400, 'operation используется только для kind=operation');
  if (kind === undefined) {
    if (address != null && !safeUrl(address)) fail(400, 'Нужен точный HTTP(S)-адрес источника');
    if (address == null && !task) fail(400, 'Укажите адрес источника');
    kind = address == null || address === task?.externalUrl ? 'task' : address === task?.pr?.url ? 'pr' : 'document';
    if (kind !== 'document') address = undefined;
  }
  let server;
  let read;
  let policy;
  let unavailableReason;
  const unavailable = reason => ({ address, status: 'unavailable', reason, readAt: Date.now() });
  const automatic = async (choice, resolve) => {
    if (choice.blocked) return unavailable(choice.reason);
    if (!choice.operation) return null;
    const check = () => {
      authorize?.();
      if (resolve().binding !== choice.binding) fail(409, 'Политика изменилась во время выполнения');
    };
    const read = (operation, routeUnavailable) =>
      scopedOperation({ config, mcp, actor, task, operation, address, sourceKind: kind, authorize: check, routeUnavailable });
    let degraded = false;
    const result = await read(choice.operation, () => { degraded = true; });
    if (!degraded || !choice.alternative) return { ...result, address };
    check();
    return { ...await read(choice.alternative), address };
  };
  if (kind === 'task') {
    if (address != null) fail(400, 'Для задачи адрес берётся из привязанной карточки');
    const cfg = config.integrations?.tasks;
    policy = () => {
      const current = config.integrations?.tasks;
      return [current?.scopedRead, current?.server, current?.source, current?.format, current?.tools?.get];
    };
    server = cfg?.scopedRead === true && cfg.server;
    address = safeUrl(task.externalUrl) ? task.externalUrl : `OneWork:${task.externalId || task.id}`;
    if (boundTaskAddress(task) === address) {
      const resolve = () => chooseScopedRead(config, actor, safeUrl(address), { bound: true });
      const choice = resolve();
      const result = await automatic(choice, resolve);
      if (result) return result;
      unavailableReason = choice.reason;
    }
    read = async () => {
      const { key, title, description } = await readBoundIssue({ config, mcp, task });
      return { body: `# ${key}: ${title}\n\n${description}`, source: 'task' };
    };
  } else if (kind === 'pr') {
    if (address != null) fail(400, 'Для PR адрес берётся из привязанной карточки');
    address = task.pr?.url;
    const url = safeUrl(address);
    const legacy = url?.pathname.match(/\/([\w.-]+)\/([\w.-]+)\/(?:pulls|pull-requests)\/(\d+)\/?$/i);
    const target = url && (parseSpecPrUrl(address) ?? (legacy && { project: legacy[1], repository: legacy[2], index: Number(legacy[3]) }));
    if (!target || target.index !== Number(task.pr?.index)) fail(409, 'У карточки нет точной привязки PR');
    const resolve = () => chooseScopedRead(config, actor, url, { bound: true });
    const choice = resolve();
    const mediated = await automatic(choice, resolve);
    if (mediated) return mediated;
    unavailableReason = choice.reason;
    const cfg = config.integrations?.pr;
    policy = () => {
      const current = config.integrations?.pr;
      return [current?.scopedRead, current?.server, current?.getTool, current?.tool, current?.webUrlTemplate];
    };
    if (!legacy && !parseSpecPrUrl(address, cfg ?? {})) return unavailable('Ссылка PR не соответствует настройкам проекта');
    server = cfg?.scopedRead === true && cfg.server;
    read = async (authorize) => {
      const { title, description, state } = await readPullRequest({ config, mcp, exactOnly: true, address, ...target, authorize });
      if (typeof title !== 'string' || !title.trim()) throw new Error('Empty PR title');
      return { body: `# PR #${target.index}: ${title}\n\n${typeof description === 'string' ? description : ''}`, source: 'pr', state };
    };
  } else if (kind === 'document') {
    const url = safeUrl(address);
    const document = url && boundDocument(task, address);
    if (!url || task && !document) fail(403, 'Нужна точная допустимая ссылка из актуальной привязанной задачи');
    const classification = document?.legacy ? 'unknown' : document?.ref.classification ?? document?.ref.status;
    const classify = ['unknown', 'potential', 'reference', 'required'].includes(classification) ? { classification } : {};
    const resolve = () => chooseScopedRead(config, actor, url, { bound: !!document });
    const choice = resolve();
    const result = await automatic(choice, resolve);
    if (result) return result.status === 'read' ? { ...result, metadata: { ...result.metadata, ...classify } } : result;
    if (!task) fail(403, choice.reason || 'Для этого адреса нет разрешения на чтение без привязанной задачи');
    unavailableReason = choice.reason;
    const readers = documentReaders(config, url).filter(reader => canReadThroughMcp(config, actor, reader.server));
    const [reader] = readers;
    if (readers.length > 1) return unavailable('Несколько настроенных читателей подходят к точному адресу');
    policy = () => {
      return documentReaders(config, url).filter(current => canReadThroughMcp(config, actor, current.server));
    };
    server = reader?.server;
    if (!server && documentReaders(config, url).length) unavailableReason ??= 'Настроенный читатель отключён или исключён действующей политикой';
    read = async (checkPolicy) => {
      const startedAt = Date.now();
      const value = toolResultValue(await mcp.callReadTool(server, reader.tool ?? 'read_document', { [reader.urlArg ?? 'url']: address }, { authorize: checkPolicy }));
      const observed = receivedDocument(address, value, startedAt);
      if (observed.status !== 'read') return { reason: observed.reason };
      return { body: observed.body, readAt: observed.readAt, source: 'document', ...classify };
    };
  } else fail(400, 'Неизвестный вид источника');

  if (!server) return unavailable(unavailableReason ?? 'Для этого источника нет одобренной операции чтения');
  if (!canReadThroughMcp(config, actor, server)) return unavailable('Интеграция чтения отключена для этой сессии');
  const approval = JSON.stringify(policy());
  const checkPolicy = () => {
    authorize?.();
    if (JSON.stringify(policy()) !== approval || !canReadThroughMcp(config, actor, server)) {
      fail(409, 'Доступ к интеграции изменился во время чтения');
    }
  };
  try {
    checkPolicy();
    const { body, readAt = Date.now(), reason, ...metadata } = await read(checkPolicy);
    checkPolicy();
    if (reason) return unavailable(reason);
    if (typeof body !== 'string' || !body.trim() || Buffer.byteLength(body) > MAX_SOURCE_BYTES ||
        /^\s*(?:<!doctype\b|<html\b|<form\b|access denied\b|unauthori[sz]ed\b|forbidden\b|login required\b|sign in\b)/i.test(body)) {
      return unavailable('Интеграция не вернула подтверждённый текст допустимого размера');
    }
    return { address, body: redactHistory(body), readAt, status: 'read', metadata };
  } catch (error) {
    return unavailable(error.status === 409 ? 'Доступ к интеграции изменился во время чтения' : 'Интеграция не подтвердила чтение привязанного источника');
  }
}
