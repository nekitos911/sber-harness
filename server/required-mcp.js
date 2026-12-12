import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { redactHistory } from './acp-recovery.js';
import { portableKey } from './write-scope.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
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
  const maxBytes = 64000;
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
  path: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,80}$' } },
  op: { type: 'string', enum: ['equals'] }, value: { type: ['boolean', 'string', 'number', 'null'] },
} };

function validExpectation(test) {
  return test && test.op === 'equals' && Object.keys(test).every((key) => ['path', 'op', 'value'].includes(key)) &&
    Array.isArray(test.path) && test.path.length >= 1 && test.path.length <= 8 &&
    test.path.every((key) => typeof key === 'string' && /^[\w-]{1,80}$/.test(key) &&
      !/^(?:constructor|prototype|__proto__)$|password|credential|secret|authorization|token|api[_-]?key|cookies?/i.test(key)) &&
    (test.value === null || typeof test.value === 'boolean' || Number.isFinite(test.value) || typeof test.value === 'string' && test.value.length <= 300);
}

export const requiredMcpSchema = { type: 'array', maxItems: 16, items: { type: 'object', additionalProperties: false,
  properties: { server: { type: 'string', pattern: '^[a-zA-Z0-9_.-]{1,96}$' }, tool: { type: 'string', pattern: '^[a-zA-Z0-9_.-]{1,128}$' },
    expect: expectSchema, artifactPath: { type: 'string', maxLength: 500 }, operation: { type: 'string', pattern: '^[a-zA-Z0-9_.-]{1,64}$' } }, required: ['server'] } };

export function planMcp(value, field = 'requiredMcp') {
  if (value === undefined) return [];
  const valid = (name, max) => typeof name === 'string' && name.length <= max && /^[\w.-]+$/.test(name) && !name.includes('__');
  if (!Array.isArray(value) || value.length > 16 || value.some((row) => !row || !valid(row.server, 96) ||
    row.server === 'harness' || Object.keys(row).some((key) => !['server', 'tool', 'expect', 'artifactPath', 'operation'].includes(key)) ||
    Object.hasOwn(row, 'artifactPath') && (!validArtifactPath(row.artifactPath) || !valid(row.tool, 128)) ||
    Object.hasOwn(row, 'operation') && (!row.artifactPath || !valid(row.operation, 64)) ||
    Object.hasOwn(row, 'expect') && !validExpectation(row.expect) ||
    Object.hasOwn(row, 'tool') && !valid(row.tool, 128))) fail(400, 'Неверный ' + field);
  const requirements = value.map(({ server, tool, expect, artifactPath, operation }) => ({ server, ...(tool && { tool }),
    ...(artifactPath && { artifactPath }), ...(operation && { operation }),
    ...(expect && { expect: { path: expect.path, op: 'equals', value: expect.value } }) }));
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
    value !== undefined && value !== true && !(typeof value === 'string' && accepted.test(value.trim()))) ||
    typeof body.status === 'string' && /^(unknown|pending|skipped|not_evaluated|partial)$/i.test(body.status.trim()) ||
    body.truncated === true;
}

// Only result roots supply selectors. Any nested error, including a sibling batch item, can veto them.
export function inspectToolResult({ observation, resultBlocks, output }) {
  const bodies = [];
  let failed = false, incomplete = false, warnings = false, count = 0;
  function collect(raw, depth = 0, role = 'root') {
    if (depth > 12 || ++count > 128) { incomplete = true; return; }
    let body = raw;
    if (typeof raw === 'string') {
      if (raw.length > 32768) { incomplete = true; return; }
      // Prose, including a description of a failure, has no machine-readable verdict.
      if (!/^\s*[\[{]/.test(raw)) return;
      try { body = JSON.parse(raw); } catch { incomplete = true; return; }
    }
    if (!body || typeof body !== 'object') return;
    if (Array.isArray(body)) {
      if (role === 'root') bodies.push(body);
      for (const item of body) {
        if (count >= 128) { incomplete = true; break; }
        collect(item, depth + 1, role === 'nested' ? 'nested' : 'block');
      }
      return;
    }
    warnings ||= body.hasWarnings === true || [body.warning, body.warnings, body.warningCount].some(hasErrors) ||
      [body.level, body.severity, body.status, body.verdict].some(v => typeof v === 'string' && /^warn(?:ing|ings)?$/i.test(v.trim()));
    failed ||= negative(body);
    incomplete ||= indeterminate(body);
    const root = role === 'root';
    if (root) bodies.push(body);
    for (const [field, value] of Object.entries(body)) {
      if (count > 128) break;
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
  return { bodies, warnings, state: failed ? 'failed' : incomplete ? 'unknown' : 'passed' };
}

// Store only assertion outcomes, never the payload of an authenticated external tool.
export function mcpResultReceipt(requirements, call, event, transportState, bindings = []) {
  const relevant = requirements.filter((row) => row.tool ? call === 'mcp__' + row.server + '__' + row.tool : call.startsWith('mcp__' + row.server + '__'));
  if (!relevant.length) return null;
  const { bodies, warnings, state: domain } = inspectToolResult(event);
  const state = domain === 'failed' || transportState === 'passed' ? domain : transportState;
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
  return { call, state: receiptState, ...(warnings && { warnings: true }), ...(Object.keys(assertions).length && { assertions }), ...(states.length && { bound }) };
}

export function requiredMcpFacts(requirements, permission, worker, messages = [], currentProof = () => null, scopedAvailable = () => false) {
  const calls = new Map();
  for (const msg of messages) {
    const receipt = msg.tool?.mcpReceipt;
    if (!receipt || !worker || msg.kind !== 'tool' || !msg.id || !msg.turn || !msg.tool.evidenceLease ||
      msg.sessionId !== worker.id || receipt.attemptId !== (worker.plan?.attemptId ?? worker.mcpAttemptId) || receipt.revision !== (worker.plan?.revision ?? 1)) continue;
    const observation = { state: receipt.state, ...(receipt.warnings && { warnings: true }), assertions: receipt.assertions, observation: msg.id, turn: msg.turn, attemptId: receipt.attemptId };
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
      .map(([name, { assertions, ...row }]) => [name, { ...row, state: row.state === 'passed' && req.expect
        ? assertions?.[JSON.stringify(req.expect)] ?? 'unknown' : row.state }]);
    const result = observations.findLast(([, row]) => row.state === 'passed') ?? observations.at(-1);
    if (denied) return { ...req, state: 'denied', permissionReason };
    return result ? { ...req, ...result[1], calledTool: result[0].slice(prefix.length) } : { ...req, state: 'unknown' };
  });
}
