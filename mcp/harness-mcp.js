#!/usr/bin/env node
// Harness orchestration tools for agents.
//   stdio MCP server (default):  node mcp/harness-mcp.js
//   CLI:                          node mcp/harness-mcp.js call <tool> [<json-args> | - | --stdin]
// Connection: HARNESS_URL, HARNESS_TOKEN, HARNESS_SESSION_ID from env; falls back to <repo>/data/server.json + data/token.
// HARNESS_SERVER_JSON (set by the harness): the current URL is read from there on every call, so calls survive a harness
// restart - while it is down (no file, connection refused) calls are retried with backoff (HARNESS_RETRY_MS, default 2 min;
// worker_wait until the run's own timeout).
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readRpcFrames, rpcWrite, validRpcMessage } from '../server/rpc-frames.js';
import { checkArgs } from '../server/tool-arguments.js';
import { fileURLToPath } from 'node:url';

const PROTOCOL = '2025-06-18';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readFile(p) {
  try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; }
}

const DOWN = 'harness is not running (restarting?)';

function connection() {
  const dataDir = path.join(repo, 'data');
  let url = process.env.HARNESS_URL;
  if (process.env.HARNESS_SERVER_JSON) {
    // no file = the harness is down: never guess an old port (another process may own it by now)
    try { url = JSON.parse(readFile(process.env.HARNESS_SERVER_JSON)).url; } catch { throw Object.assign(new Error(DOWN), { down: true }); }
  } else if (!url) {
    try { url = JSON.parse(readFile(path.join(dataDir, 'server.json'))).url; } catch {}
  }
  // a server given by its URL and token directly (a test harness, a second instance) keeps its token: the data folder's
  // one belongs to whatever harness runs there, not to this one
  const token = process.env.HARNESS_TOKEN || (!process.env.HARNESS_SESSION_ID && readFile(path.join(dataDir, 'token')));
  if (!url || !token) throw new Error('Harness is not reachable: set HARNESS_URL and HARNESS_TOKEN or start the harness (data/server.json)');
  return { url: url.replace(/\/$/, ''), token, session: process.env.HARNESS_SESSION_ID || '' };
}

const sleep = (ms, signal) => new Promise(resolve => {
  const timer = setTimeout(finish, ms);
  function finish() {
    clearTimeout(timer);
    signal?.removeEventListener('abort', finish);
    resolve();
  }
  if (signal?.aborted) finish();
  else signal?.addEventListener('abort', finish, { once: true });
});
const failure = (message, code, execution, retry, hint) => Object.assign(new Error(message), { details: { code, execution, retry, hint } });
const unknownResult = () => failure('Не удалось подтвердить результат операции.', 'UNKNOWN_OUTCOME', 'unknown',
  'after_reconciliation', 'Проверьте состояние и квитанцию операции перед повтором.');

/**
 * One harness API call. Retried while the harness is down: always when the request never reached it (no server.json,
 * connection refused); with `idempotent`, also when the connection broke mid-request.
 * An explicit `until` also bounds credential exchange and response reads.
 */
export async function api(method, route, body, { idempotent = false, until, scope = {}, signal = scope.signal, retry = true } = {}) {
  const options = { idempotent, until: until ?? Date.now() + (Number(process.env.HARNESS_RETRY_MS) || 120000), scope, signal, retry };
  if (until == null) return request(method, route, body, options);

  const deadline = new AbortController();
  const expired = failure('Время ожидания ответа Harness вышло.', 'DEADLINE_EXCEEDED', 'unknown',
    'after_reconciliation', 'Проверьте состояние операции в локальном Runtime.');
  const remaining = until - Date.now();
  if (remaining <= 0) throw expired;
  const timer = setTimeout(() => deadline.abort(expired), remaining);
  options.signal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  try {
    return await request(method, route, body, options);
  } finally {
    clearTimeout(timer);
  }
}

async function request(method, route, body, { idempotent, until, scope, signal, retry }) {
  const replayable = idempotent && (method === 'GET' || method === 'POST' && route === '/api/agent/send_message' &&
    typeof body?.client_op_id === 'string' && /^[\w.:-]{1,100}$/.test(body.client_op_id) &&
    !['contract_proposal', 'contract_confirmation'].includes(body.subtype));
  const payload = body === undefined ? undefined : JSON.stringify(body);
  let uncertain = false;
  const canRetry = delay => retry && !signal?.aborted && Date.now() + delay < until;
  for (let delay = 250; ; delay = Math.min(delay * 2, 4000)) {
    if (signal?.aborted && uncertain) throw unknownResult();
    signal?.throwIfAborted();
    let res;
    let sent = false;
    try {
      const c = connection();
      const headers = { 'x-harness-token': c.token, 'content-type': 'application/json' };
      if (c.session) headers['x-harness-session'] = c.session;
      if (!scope.token && process.env.HARNESS_CREDENTIAL_EXCHANGE === '1') {
        const issued = await fetch(c.url + '/api/agent/credential', { method: 'POST', headers, redirect: 'error', signal });
        if (!issued.ok) {
          await issued.body?.cancel().catch(() => {});
          throw Object.assign(new Error('Harness MCP attempt is inactive'), { rejected: true });
        }
        const lease = await issued.json().catch(() => {
          signal?.throwIfAborted();
          return null;
        });
        if (typeof lease?.token !== 'string') throw Object.assign(new Error('Invalid harness MCP credential response'), { rejected: true });
        scope.token = lease.token;
      }
      scope.token ||= c.token;
      headers['x-harness-token'] = scope.token;
      signal?.throwIfAborted();
      sent = true;
      res = await fetch(`${c.url}${route}`, { method, headers, signal, redirect: 'error', body: payload });
    } catch (e) {
      if (e.rejected) {
        if (uncertain) throw unknownResult();
        throw failure('Учётные данные попытки не подтверждены.', 'ACCESS_DENIED', 'not_executed', 'no', 'Проверьте действующую попытку MCP.');
      }
      const unsent = !sent || e.cause?.code === 'ECONNREFUSED';
      uncertain ||= !unsent && method !== 'GET';
      if ((unsent || replayable) && canRetry(delay)) {
        await sleep(delay, signal);
        continue;
      }
      if (uncertain) throw unknownResult();
      signal?.throwIfAborted();
      throw failure('Нет соединения с Harness.', unsent ? 'MCP_UNAVAILABLE' : 'TRANSPORT_ERROR', unsent ? 'not_executed' : 'unknown',
        'after_connection', 'Проверьте соединение с локальным Runtime.');
    }
    let data;
    try { data = await res.json(); }
    catch (error) {
      uncertain ||= method !== 'GET' && res.ok;
      if (replayable && res.ok && canRetry(delay)) {
        await sleep(delay, signal);
        continue;
      }
      if (uncertain || (signal?.aborted && method !== 'GET')) throw unknownResult();
      signal?.throwIfAborted();
      if (res.ok) throw failure('Ответ Harness не удалось прочитать.', 'TRANSPORT_ERROR', 'unknown', 'after_connection', 'Проверьте соединение.');
      data = { error: `HTTP ${res.status}` };
    }
    // A later rejection describes that attempt only. Require a receipt from the same payload.
    if (uncertain && (!res.ok || !(typeof data?.receipt?.id === 'string' || Array.isArray(data?.targets)))) {
      throw unknownResult();
    }
    if (res.status === 503 && data?.retryable === true) {
      if (method === 'GET' && canRetry(delay)) {
        await sleep(delay, signal);
        continue;
      }
      if (data.execution === 'not_executed') throw failure('Harness ещё не готов.', 'TEMPORARY_FAILURE',
        'not_executed', 'after_connection', 'Дождитесь подключения к Runtime.');
    }
    if (!res.ok) {
      if (route === '/api/agent/send_message' && res.status === 409 && data?.code === 'STATE_CONFLICT' &&
          data.execution === 'not_executed' && ['peer_reply_pending', 'stale_turn'].includes(data.reason)) {
        const error = failure(data.error, data.code, data.execution, 'no', data.hint);
        error.details.reason = data.reason;
        throw error;
      }
      if (['INVALID_ARGUMENTS', 'UNKNOWN_TOOL', 'ACCESS_DENIED', 'ADMISSION_REJECTED'].includes(data?.code) && data.execution === 'not_executed') {
        const { code, tool, execution, missing, invalid, retry, hint, planAdmission } = data;
        throw Object.assign(new Error(code === 'INVALID_ARGUMENTS' ? 'Неверные аргументы' : data.error), { details: {
          code, tool, execution, missing, invalid, retry, hint,
          ...(route === '/api/agent/submit_plan' && code === 'ADMISSION_REJECTED' && planAdmission && { planAdmission }),
        } });
      }
      if (res.status === 401 || res.status === 403) throw failure('Недостаточно полномочий для вызова.', 'ACCESS_DENIED', 'unconfirmed', 'no',
        'Проверьте доступ текущей роли и попытки.');
      if (res.status >= 500 && method !== 'GET' && data?.execution !== 'not_executed') throw unknownResult();
      const code = res.status === 429 ? 'RATE_LIMITED' : res.status >= 500 ? 'TEMPORARY_FAILURE' :
        res.status === 409 ? 'STATE_CONFLICT' : 'TOOL_ERROR';
      throw failure(res.status < 500 && typeof data?.error === 'string' ? data.error : `HTTP ${res.status}`, code,
        data?.execution === 'not_executed' ? 'not_executed' : 'unconfirmed', 'after_reconciliation', 'Сверьте состояние перед следующим действием.');
    }
    return data;
  }
}

const SYNC_RUN_TOOLS = new Set(['worker_run', 'agent']);
const bridgeInstance = randomUUID();
function callTool(name, args, scope, requestId) {
  const route = `/api/agent/${encodeURIComponent(name)}`;
  if (name !== 'send_message' || !args || typeof args !== 'object' || Array.isArray(args)) {
    return api('POST', route, args, { scope });
  }
  const client_op_id = Object.hasOwn(args, 'client_op_id') ? args.client_op_id : (requestId == null ? randomUUID()
    : createHash('sha256').update(JSON.stringify([bridgeInstance, requestId])).digest('base64url'));
  // Only a correlated stdio request can replay its receipt. A standalone CLI call never
  // resends a write after losing its response.
  return api('POST', route, { ...args, client_op_id }, { scope, idempotent: requestId != null });
}
const WAIT_SLICE_MS = 25000;
const RELEASE_MS = 1500;
// a CLI gives up on a tool call after its own timeout (GigaCode over ACP: «Request timed out», the configured one not
// applied): past this the sub-agent goes to the background and its result comes as a message, never to a dead call
const SYNC_WAIT_MS = (Number(process.env.HARNESS_SYNC_WAIT_MIN) || 5) * 60000;

/**
 * worker_run / agent: the server answers { sessionId } at once; we wait here (long-poll) until the sub-agent reports,
 * sending notifications/progress so the caller's tool call does not time out, and return its result like the
 * built-in agent tool would.
 */
export async function runAndWait(name, args, progressToken, notify = () => {}, scope = {}) {
  const started = await api('POST', `/api/agent/${encodeURIComponent(name)}`, args, { scope });
  if (name === 'worker_run' && args.review_changes === true && started?.status === 'not_needed' &&
      !started.sessionId && typeof started.summary === 'string') return { status: 'not_needed', summary: started.summary };
  const sessionId = started?.sessionId;
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw unknownResult();
  // in the background: nothing to wait for here — the harness brings the result to the caller as a message
  if (args.run_in_background === true || args.background === true) {
    return { status: 'started', sessionId, note: 'The sub-agent works in the background in its own chat; its result will come to you as a message. Go on with your work or end your turn.' };
  }
  const deadline = Date.now() + Math.min(Math.max(Number(args.timeoutMin) || 60, 0) * 60000, SYNC_WAIT_MS);
  const route = `/api/agent/worker_wait?sessionId=${encodeURIComponent(sessionId)}`;
  for (let tick = 1; Date.now() < deadline; tick++) {
    // The last poll can consume the whole budget before the server replies.
    if (progressToken !== undefined) notify({ method: 'notifications/progress', params: { progressToken, progress: tick, message: `waiting for sub-agent ${sessionId}` } });
    const timeoutMs = Math.min(WAIT_SLICE_MS, Math.max(1, deadline - Date.now()));
    const r = await api('GET', `${route}&timeoutMs=${timeoutMs}&release=1`, undefined,
      { idempotent: true, until: deadline, scope }).catch(error => {
      if (error.details?.code !== 'DEADLINE_EXCEEDED') throw error;
      return null;
    });
    if (!r) break;
    if (r.done) return { status: r.status, summary: r.summary, sessionId, ...(r.question ? { question: r.question } : {}) };
  }
  // Release the worker to background delivery, or return the report if it just finished.
  const r = await api('GET', `${route}&timeoutMs=0&release=1`, undefined,
    { until: Date.now() + RELEASE_MS, retry: false, scope });
  return { status: r.status, summary: r.summary, sessionId, ...(r.question ? { question: r.question } : {}) };
}

/**
 * A pending receipt ends the MCP call. Its deadline belongs to the stored question.
 * Only a server holding an answer for this call requests long polling via waitMs.
 * Progress notifications alone cannot extend a provider's tool timeout.
 */
export async function askAndWait(args, progressToken, notify = () => {}, scope = {}) {
  const sent = await api('POST', '/api/agent/ask', args, { scope });
  if (!sent || typeof sent !== 'object' || Array.isArray(sent)) throw unknownResult();
  if (args.blocking === false || !sent.waitMs && sent.state !== 'pending') return sent;
  if (typeof sent.questionId !== 'string' || !sent.questionId.trim()) throw unknownResult();
  if (sent.state === 'pending') return sent;
  const deadline = sent.deadlineAt ?? Date.now() + sent.waitMs;
  for (let tick = 1; Date.now() < deadline; tick++) {
    if (progressToken !== undefined) notify({ method: 'notifications/progress', params: { progressToken, progress: tick, message: 'waiting for the answer' } });
    const r = await api('GET', `/api/agent/ask_wait?questionId=${encodeURIComponent(sent.questionId)}&timeoutMs=${Math.min(WAIT_SLICE_MS, deadline - Date.now())}`, undefined, { idempotent: true, until: deadline, scope }).catch(() => null);
    if (!r && Date.now() >= deadline) break;
    if (!r) return { delivered: sent.delivered, questionId: sent.questionId, note: 'Could not verify an answer. Wait for an addressed reply before using one.' };
    if (r.answer != null) return { answer: r.answer, ...(r.agentMessage ? { agentMessage: { ...r.agentMessage, role: 'agent' } } : {}), note: 'This is the answer to your question. Continue the task with it.' };
    if (r.resolution) return { delivered: sent.delivered, questionId: sent.questionId, resolution: r.resolution, note: 'Question closed without an answer. Do not treat this as approval.' };
    if (r.done) break;
  }
  if (Date.now() >= deadline) return { delivered: sent.delivered, questionId: sent.questionId, resolution: 'expired', note: 'Wait expired without an answer. Do not treat this as approval.' };
  return { delivered: sent.delivered, questionId: sent.questionId, note: sent.note };
}

let schemas = new Map();
let lastInvalid;
const fingerprint = args => createHash('sha256').update(JSON.stringify(args)).digest('base64url');
const toolError = (error, details) => ({ content: [{ type: 'text', text: JSON.stringify({ error, ...details }) }], isError: true });

async function handle(msg, notify = () => {}, signal) {
  switch (msg.method) {
    case 'initialize':
      return { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'harness', version: '0.1.0' } };
    case 'ping':
      return {};
    case 'tools/list': {
      const tools = await api('GET', '/api/agent/tools', undefined, { signal });
      schemas = new Map(tools.filter(tool => tool.inputSchema).map(tool => [tool.name, tool.inputSchema]));
      lastInvalid = undefined;
      return { tools };
    }
    case 'tools/call': {
      let args;
      const name = msg.params?.name;
      try {
        const params = msg.params;
        const envelopeError = message => failure(message, 'INVALID_ENVELOPE', 'not_executed', 'after_correction',
          'Передайте name и объект arguments внутри tools/call.params.');
        if (Object.keys(msg).some(key => !['jsonrpc', 'id', 'method', 'params'].includes(key))) {
          throw envelopeError('Лишнее поле в запросе JSON-RPC');
        }
        if (!params || typeof params !== 'object' || Array.isArray(params) ||
            typeof params.name !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(params.name)) throw envelopeError('Требуется имя инструмента в tools/call.params.name');
        const extra = Object.keys(params).find((key) => !['name', 'arguments', '_meta'].includes(key));
        if (extra !== undefined) {
          const field = ['to', 'body', 'id', 'task_id', 'session_id'].includes(extra) ? ` «${extra}»` : '';
          throw envelopeError(`Лишнее поле${field} в tools/call.params. Аргументы инструмента передаются внутри params.arguments`);
        }
        if (Object.hasOwn(params, '_meta') && (!params._meta || typeof params._meta !== 'object' || Array.isArray(params._meta) ||
            Object.hasOwn(params._meta, 'progressToken') && !['string', 'number'].includes(typeof params._meta.progressToken))) {
          throw envelopeError('Некорректный объект tools/call.params._meta');
        }
        args = Object.hasOwn(params, 'arguments') ? params.arguments : {};
        if (typeof args === 'string') {
          if (!args.trim()) throw envelopeError('Пустая строка вместо arguments. Для вызова без параметров передайте {}.');
          const source = args;
          try { args = JSON.parse(source); } catch { throw envelopeError('Некорректный JSON в arguments'); }
          // A lossless round trip excludes duplicate keys and numbers rounded by JSON.parse.
          const compact = source.replace(/"(?:\\.|[^"\\])*"|\s+/gu, token => token.startsWith('"') ? token : '');
          if (JSON.stringify(args) !== compact) throw envelopeError('Передайте arguments как объект без неоднозначного преобразования');
        }
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw envelopeError('tools/call.params.arguments должен быть JSON-объектом');
        // Only deterministic schema rejections can be reused. Never retain the arguments or a tool result.
        if (lastInvalid?.name === name && lastInvalid.key === fingerprint(args)) {
          return toolError('Не повторяйте без изменений.', lastInvalid.details);
        }
        lastInvalid = undefined;
        if (schemas.has(name)) checkArgs(name, schemas.get(name), args);
        const scope = { signal };
        const result = SYNC_RUN_TOOLS.has(name)
          ? await runAndWait(name, args, msg.params?._meta?.progressToken, notify, scope)
          : name === 'ask'
            ? await askAndWait(args, msg.params?._meta?.progressToken, notify, scope)
            : await callTool(name, args, scope, msg.id);
        const content = [{ type: 'text', text: JSON.stringify(result) }];
        const optionalAsk = name === 'ask' && args.blocking === false && result?.blocking === false;
        if (!signal?.aborted && process.env.HARNESS_SESSION_ID && (name !== 'ask' || optionalAsk) &&
            Buffer.byteLength(JSON.stringify(args)) <= 8192) {
          // A bounded probe can append a block to this final response without replacing the tool result.
          const steer = await api('POST', '/api/agent/steer_response', {
            tool: name, input: args,
          },
            { scope, until: Date.now() + 1500, retry: false }).catch(() => null);
          if (typeof steer?.text === 'string') content.push({ type: 'text', text: steer.text });
        }
        return { content, isError: false };
      } catch (e) {
        const details = e.details;
        if (details?.code === 'INVALID_ARGUMENTS' && details.tool === name && details.execution === 'not_executed') {
          lastInvalid = { name, key: fingerprint(args), details };
        }
        return toolError(e.message, details);
      }
    }
    default:
      throw Object.assign(new Error(`Method not found: ${msg.method}`), { code: -32601 });
  }
}

function serveStdio() {
  const active = new Map();
  let closed = false;
  const stop = () => {
    if (closed) return;
    closed = true;
    for (const controller of active.values()) controller.abort();
    process.stdin.destroy();
  };
  const write = (obj) => { if (!closed) rpcWrite(process.stdout, obj, (error) => { if (error) stop(); }); };
  const reject = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });
  readRpcFrames(process.stdin, async (line) => {
    if (closed) return;
    let msg;
    try { msg = JSON.parse(line); } catch { reject(null, -32700, 'Parse error'); return; }
    if (!validRpcMessage(msg) || typeof msg.method !== 'string') { reject(null, -32600, 'Invalid request'); return; }
    if (msg.id == null) return;
    if (active.has(msg.id)) return;
    if (active.size >= 64) { reject(msg.id, -32000, 'MCP request queue is full'); return; }
    const controller = new AbortController();
    active.set(msg.id, controller);
    try {
      write({ jsonrpc: '2.0', id: msg.id, result: await handle(msg, (n) => write({ jsonrpc: '2.0', ...n }), controller.signal) });
    } catch (e) {
      reject(msg.id, e.code || -32603, e.message);
    } finally { active.delete(msg.id); }
  }, stop);
  // Allow a piped one-shot request to flush, but don't leave orphaned long polls or retries.
  process.stdin.on('end', () => { if (active.size) setTimeout(stop, 1000).unref(); });
  process.stdin.on('error', stop);
  process.stdout.on('error', stop);
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const isMain = !!process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url));
async function cliArgs(json) {
  if (json === undefined) return {};
  if (json === '-' || json === '--stdin') {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) throw new Error('JSON stdin exceeds 1 MiB');
      chunks.push(chunk);
    }
    try { json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); }
    catch { throw new Error('stdin must contain UTF-8 JSON'); }
  }
  const args = JSON.parse(json.replace(/^\uFEFF/, ''));
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected a JSON object');
  return args;
}

const [cmd, tool, json, ...extra] = process.argv.slice(2);
if (!isMain) {
  // imported as a module (the mock agent uses api/runAndWait): no CLI, no stdio server
} else if (cmd === 'call' || cmd === 'tools') {
  try {
    const actor = process.env.HARNESS_SESSION_ID;
    const sessionEnv = process.env.HARNESS_CLI || process.env.HARNESS_CREDENTIAL_EXCHANGE === '1';
    if ((sessionEnv && !actor) || (actor && !process.env.HARNESS_TOKEN)) {
      throw failure('Нет авторизации текущей сессии', 'ACCESS_DENIED', 'not_executed', 'no');
    }
    let result;
    if (cmd === 'tools') {
      result = await api('GET', '/api/agent/tools');
      if (actor) result = result.filter(entry => entry.name !== 'mcp_enable');
    } else {
      if (!tool || !/^[a-z][a-z0-9_]*$/.test(tool) || extra.length) throw new Error('usage: harness-mcp.js call <tool> [JSON | --stdin]');
      const args = await cliArgs(json);
      if (['credential', 'steer_response'].includes(tool) || actor && (tool === 'mcp_enable' || SYNC_RUN_TOOLS.has(tool) && args.mcp?.length)) {
        throw failure('Операция недоступна через резервный CLI', 'ACCESS_DENIED', 'not_executed', 'no');
      }
      result = SYNC_RUN_TOOLS.has(tool) ? await runAndWait(tool, args) : tool === 'ask' ? await askAndWait(args) : await callTool(tool, args);
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(JSON.stringify({ error: e instanceof SyntaxError ? 'Некорректный JSON аргументов. Используйте --stdin (UTF-8).' : e.message, ...e.details }));
    process.exitCode = 1;
  }
} else {
  serveStdio();
}
