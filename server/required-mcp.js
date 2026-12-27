import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { redactHistory } from './acp-recovery.js';
import { portableKey } from './write-scope.js';

const invalidMcp = (field, hint) => { throw Object.assign(new Error(`Ошибка в ${field}. ${hint}`), { status: 400 }); };
const sensitive = /^(?:id_(?:rsa|ed25519)|private[-_]?key|secrets?|credentials?|passwords?|tokens?|kubeconfig)(?:[._-]|$)|\.(?:pem|pfx|p12|key|kdbx)~?$/i;
export function validArtifactPath(file) {
  if (typeof file !== 'string' || !file.length || file.length > 500 ||
      file.split('/').some((part) => part.startsWith('.') || sensitive.test(part))) return false;
  try { portableKey(file); return true; } catch { return false; }
}

export const evidenceDigest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Read from one descriptor, then confirm that the path still names that exact file.
export function validationArtifact(cwd, file) {
  if (!validArtifactPath(file) || !cwd || !path.isAbsolute(cwd)) return null;
  // Match the document limit in workspace_ops. Verification pins the whole
  // document in the assigned tree, including bytes after the first page.
  const maxBytes = 2 * 1024 * 1024;
  const identity = (stat) => [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs, stat.nlink].map(String);
  let fd;
  try {
    const root = fs.realpathSync(cwd);
    const abs = path.join(root, file);
    const inspect = () => {
      if (fs.realpathSync(cwd) !== root) return null;
      let entry = root;
      for (const part of file.split('/')) {
        entry = path.join(entry, part);
        if (fs.lstatSync(entry).isSymbolicLink()) return null;
      }
      if (fs.realpathSync(abs) !== abs) return null;
      const stat = fs.lstatSync(abs, { bigint: true });
      return stat.isFile() && stat.nlink === 1n && stat.size <= maxBytes ? identity(stat) : null;
    };
    const before = inspect();
    if (!before) return null;
    fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    if (!isDeepStrictEqual(before, identity(fs.fstatSync(fd, { bigint: true })))) return null;
    const bytes = Buffer.alloc(Number(before[2]));
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) return null;
      offset += count;
    }
    if (!isDeepStrictEqual(before, identity(fs.fstatSync(fd, { bigint: true }))) ||
        !isDeepStrictEqual(before, inspect())) return null;
    const content = bytes.toString('utf8');
    if (content.includes('\0') || !Buffer.from(content).equals(bytes) || redactHistory(content) !== content) return null;
    return { content, stamp: evidenceDigest([root, file, before, createHash('sha256').update(bytes).digest('hex')]) };
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

const expectSchema = { type: 'object', additionalProperties: false, required: ['path', 'op', 'value'], properties: {
  path: { type: 'array', minItems: 1, maxItems: 8, description: 'Public result fields only. Exclude credentials and prototype keys.',
    items: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' } },
  op: { type: 'string', enum: ['equals'] }, value: { type: ['boolean', 'string', 'number', 'null'], maxLength: 300 },
} };

function checkExpectation(test, field, reject) {
  if (!test || typeof test !== 'object' || Array.isArray(test) || Object.keys(test).some(key => !Object.hasOwn(expectSchema.properties, key))) {
    reject(field, 'Укажите объект с полями path, op и value.');
  }
  if (test.op !== 'equals') reject(field + '.op', 'Для сравнения укажите equals.');
  if (!Array.isArray(test.path) || !test.path.length || test.path.length > 8 ||
      !test.path.every(key => typeof key === 'string' && /^[\w-]{1,80}$/.test(key) &&
        !/^(?:constructor|prototype|__proto__)$|password|credential|secret|authorization|token|api[_-]?key|cookies?/i.test(key))) {
    reject(field + '.path', 'Укажите от 1 до 8 имён открытых полей результата без ключей прототипа и секретов.');
  }
  if (!(test.value === null || typeof test.value === 'boolean' || Number.isFinite(test.value) ||
      typeof test.value === 'string' && test.value.length <= 300)) {
    reject(field + '.value', 'Укажите число, логическое значение, null или строку до 300 символов.');
  }
}

export const requiredMcpSchema = { type: 'array', maxItems: 16, items: { type: 'object', additionalProperties: false,
  dependentRequired: { purpose: ['tool'], artifactPath: ['tool'], operation: ['artifactPath'] },
  not: { required: ['purpose'], anyOf: [{ required: ['expect'] }, { required: ['artifactPath'] }] },
  properties: { server: { type: 'string', pattern: '^(?!.*__)[a-zA-Z0-9_.-]{1,96}$', not: { const: 'harness' },
    description: 'External MCP server only. Excludes harness.' },
    tool: { type: 'string', pattern: '^(?:mcp__(?:(?!__)[a-zA-Z0-9_.-]){1,96}__)?(?!.*__)[a-zA-Z0-9_.-]{1,128}$',
      description: 'Tool on this server. A qualified mcp__server__tool must name the same server.' },
    purpose: { type: 'string', enum: ['report'],
      description: 'For audits of the current state only. Requires a complete result from the exact tool. Findings remain visible and do not establish a pass. Omit for a required positive verdict.' },
    expect: expectSchema, artifactPath: { type: 'string', minLength: 1, maxLength: 500, description: 'Non-sensitive relative file path. Requires tool.' },
    operation: { type: 'string', pattern: '^(?!.*__)[a-zA-Z0-9_.-]{1,64}$', description: 'Validation operation for artifactPath only.' } }, required: ['server'] } };

export function planMcp(value, field = 'requiredMcp', reject = invalidMcp) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > requiredMcpSchema.maxItems) reject(field, 'Укажите массив подключений, максимум 16 записей.');
  const valid = (name, max) => typeof name === 'string' && name.length <= max && /^[\w.-]+$/.test(name) && !name.includes('__');
  const requirements = value.map((row, i) => {
    const at = `${field}[${i}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).some(key => !Object.hasOwn(requiredMcpSchema.items.properties, key))) {
      reject(at, 'Укажите объект с server. Допустимы также tool, purpose, expect, artifactPath и operation.');
    }
    const { server, purpose, expect, artifactPath, operation } = row;
    if (server === 'harness') reject(at + '.server',
      'Уберите внутренний сервер harness из списка MCP. Переписку укажите в goal и acceptance. Сохраните все внешние проверки.');
    if (!valid(server, 96)) reject(at + '.server', 'Укажите точное имя внешнего сервера без двойного подчёркивания.');
    let { tool } = row;
    if (typeof tool === 'string' && tool.startsWith('mcp__')) {
      const parts = tool.split('__');
      if (parts.length !== 3 || parts[1] !== server) reject(at + '.tool', 'Укажите короткое имя инструмента с сервера из поля server.');
      tool = parts[2];
    }
    if ((Object.hasOwn(row, 'tool') || Object.hasOwn(row, 'purpose') || Object.hasOwn(row, 'artifactPath')) && !valid(tool, 128)) {
      reject(at + '.tool', 'Укажите точное имя инструмента на этом сервере до 128 символов.');
    }
    if (Object.hasOwn(row, 'purpose') && (purpose !== 'report' || Object.hasOwn(row, 'expect') || Object.hasOwn(row, 'artifactPath'))) {
      reject(at + '.purpose', 'Для проверки с expect или artifactPath уберите purpose. Режим report допускается только для аудита.');
    }
    if (Object.hasOwn(row, 'artifactPath') && !validArtifactPath(artifactPath)) {
      reject(at + '.artifactPath', 'Укажите относительный путь к проверяемому файлу без скрытых и секретных файлов.');
    }
    if (Object.hasOwn(row, 'operation') && (!artifactPath || !valid(operation, 64))) {
      reject(at + '.operation', 'Укажите имя операции проверки до 64 символов вместе с artifactPath и tool.');
    }
    if (Object.hasOwn(row, 'expect')) checkExpectation(expect, at + '.expect', reject);
    return { server, ...(tool && { tool }), ...(purpose && { purpose }), ...(artifactPath && { artifactPath }),
      ...(operation && { operation }), ...(expect && { expect: { path: expect.path, op: 'equals', value: expect.value } }) };
  });
  return [...new Map(requirements.map((r) => [JSON.stringify(r), r])).values()].sort((a, b) =>
    a.server.localeCompare(b.server) || (a.tool ?? '').localeCompare(b.tool ?? ''));
}

const rejected = /^(?:error|fail(?:ed|ure)?|invalid|reject(?:ed)?|denied|changes_requested|not_passed|negative|false|partial_failure)$/i;
const accepted = /^(?:pass(?:ed)?|valid|accepted|approved|success(?:ful)?|ok|true)$/i;
const hasErrors = (value) => Array.isArray(value) ? value.length > 0 :
  value && typeof value === 'object' ? Object.keys(value).length > 0 : !!value && value !== '0';
const badStatus = (body) => [body.statusCode, body.httpStatus, body.httpStatusCode, typeof body.status === 'number' ? body.status : undefined]
  .some((code) => code !== undefined && (!Number.isInteger(code) || code < 200 || code >= 300));
const textBlocks = (items) => Array.isArray(items) && items.some(item => item?.type === 'text' || item?.type === 'content');

function negative(body) {
  return body.isError === true || body.hasErrors === true || body.failed === true ||
    [body.errorCount, body.failedCount, body.failed].some(value => typeof value === 'number' && value > 0) ||
    [body.error, body.errors, body.failures].some(hasErrors) || badStatus(body) ||
    [body.ok, body.valid, body.isValid, body.passed, body.success, body.verdict, body.status]
      .some(value => value === false || typeof value === 'string' && rejected.test(value.trim())) ||
    typeof body.status === 'string' && /^[45]\d\d$/.test(body.status.trim()) ||
    [body.severity, body.level].some(v => typeof v === 'string' && /^(error|fatal)$/i.test(v.trim()));
}

function indeterminate(body) {
  return [body.ok, body.valid, body.isValid, body.passed, body.success, body.verdict].some(value =>
    value !== undefined && typeof value !== 'boolean' && !(typeof value === 'string' && (accepted.test(value.trim()) || rejected.test(value.trim())))) ||
    typeof body.status === 'string' && /^(unknown|pending|skipped|not_evaluated|partial)$/i.test(body.status.trim()) ||
    body.truncated === true;
}

// Only result roots supply selectors. Any nested error, including a sibling batch item, can veto them.
export function inspectToolResult({ observation, resultBlocks, output }) {
  const bodies = [];
  const maxItems = 65536;
  let failed = false, incomplete = false, warnings = false, count = 0;
  let finding = false, toolError = false, structured = false;
  function collect(raw, depth = 0, role = 'root') {
    if (depth > 24 || ++count > maxItems) { incomplete = true; return; }
    let body = raw;
    if (typeof raw === 'string') {
      if (Buffer.byteLength(raw) > 2 * 1024 * 1024) { incomplete = true; return; }
      // Prose, including a description of a failure, has no machine-readable verdict.
      if (!/^\s*[\[{]/.test(raw)) return;
      try { body = JSON.parse(raw); } catch { incomplete = true; return; }
    }
    if (!body || typeof body !== 'object') return;
    if (Array.isArray(body)) {
      if (role === 'root') bodies.push(body);
      for (const item of body) {
        if (count >= maxItems) { incomplete = true; break; }
        collect(item, depth + 1, role === 'nested' ? 'nested' : 'block');
      }
      return;
    }
    warnings ||= body.hasWarnings === true || [body.warning, body.warnings, body.warningCount].some(hasErrors) ||
      [body.level, body.severity, body.status, body.verdict].some(v => typeof v === 'string' && /^warn(?:ing|ings)?$/i.test(v.trim()));
    // A successful audit can discover violations. A tool/HTTP failure or
    // incomplete response never proves that the audit returned a result.
    structured ||= Object.keys(body).some(k => !['type', 'content', 'text', 'isError', 'status', 'statusCode', 'httpStatus', 'httpStatusCode', 'result', 'structuredContent'].includes(k));
    toolError ||= body.isError === true || hasErrors(body.error) || badStatus(body) ||
      typeof body.status === 'string' && /^(?:[45]\d\d|error|denied)$/i.test(body.status.trim());
    finding ||= body.valid === false || body.isValid === false || body.passed === false ||
      body.hasErrors === true || hasErrors(body.errors) || typeof body.errorCount === 'number' && body.errorCount > 0 ||
      typeof body.verdict === 'string' && rejected.test(body.verdict.trim()) ||
      [body.severity, body.level].some(v => typeof v === 'string' && /^(error|fatal)$/i.test(v.trim()));
    failed ||= negative(body);
    incomplete ||= indeterminate(body);
    const root = role === 'root';
    if (root) bodies.push(body);
    for (const [field, value] of Object.entries(body)) {
      if (count > maxItems) break;
      // Values inside inputs, example payloads or schemas describe the subject of the call.
      if (['input', 'request', 'example', 'examples', 'schema', 'description', 'warning', 'warnings'].includes(field)) continue;
      if (field === 'structuredContent') collect(value, depth + 1, role);
      else if (field === 'text' && body.type === 'text') collect(value, depth + 1, role === 'block' ? 'root' : 'nested');
      else if (root && body.structuredContent === undefined && ['content', 'result'].includes(field) && Array.isArray(value) ||
               role === 'block' && body.type === 'content' && field === 'content') {
        collect(value, depth + 1, 'block');
      } else if (value && typeof value === 'object' || typeof value === 'string' && ['body', 'result', 'data'].includes(field)) {
        collect(value, depth + 1, 'nested');
      }
    }
  }
  if (observation != null) collect(observation);
  if (resultBlocks != null || output != null) collect(resultBlocks ?? output, 0, observation?.structuredContent === undefined ? 'root' : 'nested');
  return { bodies, warnings, state: failed ? 'failed' : incomplete ? 'unknown' : 'passed',
    reportable: structured && !incomplete && !toolError && (!failed || finding) };
}

// Store only assertion outcomes, never the payload of an authenticated external tool.
export function mcpResultReceipt(requirements, call, event, transportState, bindings = []) {
  const relevant = requirements.filter((row) => row.tool ? call === 'mcp__' + row.server + '__' + row.tool : call.startsWith('mcp__' + row.server + '__'));
  if (!relevant.length) return null;
  const { bodies, warnings, state: domain, reportable } = inspectToolResult(event);
  const reported = transportState === 'passed' && reportable && relevant.some(req => req.purpose === 'report');
  const state = transportState === 'passed' ? domain : transportState;
  const select = (path) => bodies.map((body) => {
    // Transport flags on an MCP envelope cannot stand in for the payload's verdict.
    if (body.structuredContent !== undefined && path[0] !== 'structuredContent') return undefined;
    if ((textBlocks(body.content) || textBlocks(body.result)) && !['structuredContent', 'content', 'result'].includes(path[0])) return undefined;
    return path.reduce((obj, part) =>
      obj != null && typeof obj === 'object' && Object.hasOwn(obj, part) ? obj[part] : undefined, body);
  }).filter((value) => value !== undefined);
  const assertions = {};
  for (const { expect } of relevant) {
    if (!expect) continue;
    const values = select(expect.path);
    assertions[JSON.stringify(expect)] = !values.length ? 'unknown' : values.every((value) => value === expect.value) ? 'passed' : 'failed';
  }
  const bound = {};
  for (const { key, proof, resultPath } of bindings) {
    const req = relevant.find(row => row.artifactPath && evidenceDigest(row) === key);
    if (!req || req.expect && (req.expect.value !== true || !isDeepStrictEqual(req.expect.path, resultPath))) continue;
    const values = select(resultPath);
    const matches = bodies.every(body => !Object.hasOwn(body, 'artifactPath') || body.artifactPath === req.artifactPath);
    bound[key] = { proof, state: state === 'failed' || values.includes(false) ? 'failed' :
      state === 'passed' && matches && values.length && values.every(value => value === true) ? 'passed' : 'unknown' };
  }
  const states = Object.values(bound).map(row => row.state);
  const receiptState = relevant.some(req => !req.artifactPath) ? state :
    states.includes('failed') ? 'failed' : states.length && states.every(value => value === 'passed') ? 'passed' : 'unknown';
  return { call, state: receiptState, ...(reported && { reported: true }), ...(warnings && { warnings: true }), ...(Object.keys(assertions).length && { assertions }), ...(states.length && { bound }) };
}

export function satisfiesMcp(fact) {
  return fact.purpose === 'report'
    ? fact.state === 'reported' && ['passed', 'failed'].includes(fact.verdict)
    : fact.state === 'passed';
}

export function requiredMcpFacts(requirements, permission, worker, messages = [], currentProof = () => null, scopedAvailable = () => false) {
  const calls = new Map();
  for (const msg of messages) {
    const receipt = msg.tool?.mcpReceipt;
    if (!receipt || !worker || msg.kind !== 'tool' || !msg.id || !msg.turn || !msg.tool.evidenceLease ||
      msg.sessionId !== worker.id || receipt.attemptId !== (worker.plan?.attemptId ?? worker.mcpAttemptId) || receipt.revision !== (worker.plan?.revision ?? 1)) continue;
    const observation = { state: receipt.state, reported: receipt.reported, ...(receipt.warnings && { warnings: true }), assertions: receipt.assertions, observation: msg.id, turn: msg.turn, attemptId: receipt.attemptId };
    if (receipt.source !== 'mediated') calls.set(receipt.call, observation);
    for (const [key, bound] of Object.entries(receipt.bound ?? {})) {
      calls.set(key, { ...observation, call: receipt.call, source: receipt.source ?? 'native', ...bound });
    }
  }
  return requirements.map((req) => {
    const { available, permissionReason } = permission(req.server);
    const denied = !available && !['not_agent_connection', 'observed_only', 'overridden'].includes(permissionReason);
    const prefix = 'mcp__' + req.server + '__';
    if (req.artifactPath) {
      const observed = calls.get(evidenceDigest(req));
      if (observed && observed.call !== prefix + req.tool) return { ...req, state: 'unknown' };
      const proof = observed && currentProof(req, observed.source);
      if (proof && proof === observed.proof) {
        return { ...req, state: observed.state, ...(observed.warnings && { warnings: true }), observation: observed.observation, turn: observed.turn,
          attemptId: observed.attemptId, calledTool: req.tool, source: observed.source };
      }
      const blocked = !scopedAvailable(req);
      return { ...req, state: observed ? 'stale' : blocked ? 'denied' : 'unknown',
        ...(blocked && !observed && { permissionReason: denied ? permissionReason : 'no_validation_grant' }) };
    }
    const observations = [...calls].filter(([name]) => req.tool ? name === prefix + req.tool : name.startsWith(prefix))
      .map(([name, { assertions, reported, ...row }]) => {
        if (req.purpose === 'report') return [name, reported && ['passed', 'failed'].includes(row.state)
          ? { ...row, state: 'reported', verdict: row.state }
          : { ...row, state: row.state === 'passed' ? 'unknown' : row.state }];
        return [name, { ...row, state: row.state === 'passed' && req.expect
          ? assertions?.[JSON.stringify(req.expect)] ?? 'unknown' : row.state }];
      });
    const result = observations.findLast(([, row]) => row.state === 'passed') ?? observations.at(-1);
    if (denied) return { ...req, state: 'denied', permissionReason };
    return result ? { ...req, ...result[1], calledTool: result[0].slice(prefix.length) } : { ...req, state: 'unknown' };
  });
}
