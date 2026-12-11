#!/usr/bin/env node
// Harness orchestration tools for agents.
//   stdio MCP server (default):  node mcp/harness-mcp.js
//   CLI:                          node mcp/harness-mcp.js call <tool> '<json-args>'
// Connection: HARNESS_URL, HARNESS_TOKEN, HARNESS_SESSION_ID from env; falls back to <repo>/data/server.json + data/token.
// HARNESS_SERVER_JSON (set by the harness): the current URL is read from there on every call, so calls survive a harness
// restart - while it is down (no file, connection refused) calls are retried with backoff (HARNESS_RETRY_MS, default 2 min;
// worker_wait until the run's own timeout).
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readRpcFrames, rpcWrite, validRpcMessage } from '../server/rpc-frames.js';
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One harness API call. Retried while the harness is down: always when the request never reached it (no server.json,
 * connection refused); with `idempotent`, also when the connection broke mid-request.
 */
export async function api(method, route, body, { idempotent = false, until = Date.now() + (Number(process.env.HARNESS_RETRY_MS) || 120000), scope = {}, signal } = {}) {
  for (let delay = 250; ; delay = Math.min(delay * 2, 4000)) {
    let res;
    try {
      const c = connection();
      const headers = { 'x-harness-token': c.token, 'content-type': 'application/json' };
      if (c.session) headers['x-harness-session'] = c.session;
      if (!scope.token && process.env.HARNESS_CREDENTIAL_EXCHANGE === '1') {
        let issued;
        try { issued = await fetch(c.url + '/api/agent/credential', { method: 'POST', headers }); }
        catch (error) { throw Object.assign(error, { beforeCall: true }); }
        if (!issued.ok) throw Object.assign(new Error('Harness MCP attempt is inactive'), { rejected: true });
        const lease = await issued.json();
        if (typeof lease?.token !== 'string') throw Object.assign(new Error('Invalid harness MCP credential response'), { rejected: true });
        scope.token = lease.token;
      }
      scope.token ||= c.token;
      headers['x-harness-token'] = scope.token;
      res = await fetch(`${c.url}${route}`, { method, headers, signal, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) {
      if (e.rejected) throw e;
      const unsent = e.down || e.beforeCall || e.cause?.code === 'ECONNREFUSED';
      if ((unsent || idempotent) && Date.now() + delay < until) {
        await sleep(delay);
        continue;
      }
      throw e.down ? e : new Error(`harness is not reachable: ${e.cause?.code || e.message}`);
    }
    let data;
    try { data = await res.json(); }
    catch (error) {
      if (idempotent && res.ok && Date.now() + delay < until) {
        await sleep(delay);
        continue;
      }
      if (res.ok) throw new Error(`Harness returned an unreadable response: ${error.message}`);
      data = { error: `HTTP ${res.status}` };
    }
    if (res.status === 503 && data.retryable === true && Date.now() + delay < until) {
      await sleep(delay);
      continue;
    }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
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
  const client_op_id = args.client_op_id ?? (requestId == null ? randomUUID()
    : createHash('sha256').update(JSON.stringify([bridgeInstance, requestId])).digest('base64url'));
  return api('POST', route, { ...args, client_op_id }, { scope, idempotent: true });
}
const WAIT_SLICE_MS = 25000;
// a CLI gives up on a tool call after its own timeout (GigaCode over ACP: «Request timed out», the configured one not
// applied): past this the sub-agent goes to the background and its result comes as a message, never to a dead call
const SYNC_WAIT_MS = (Number(process.env.HARNESS_SYNC_WAIT_MIN) || 5) * 60000;

/**
 * worker_run / agent: the server answers { sessionId } at once; we wait here (long-poll) until the sub-agent reports,
 * sending notifications/progress so the caller's tool call does not time out, and return its result like the
 * built-in agent tool would.
 */
export async function runAndWait(name, args, progressToken, notify = () => {}, scope = {}) {
  const { sessionId } = await api('POST', `/api/agent/${encodeURIComponent(name)}`, args, { scope });
  // in the background: nothing to wait for here — the harness brings the result to the caller as a message
  if (args.run_in_background === true || args.background === true) {
    return { status: 'started', sessionId, note: 'The sub-agent works in the background in its own chat; its result will come to you as a message. Go on with your work or end your turn.' };
  }
  const deadline = Date.now() + Math.min(Math.max(Number(args.timeoutMin) || 60, 0) * 60000, SYNC_WAIT_MS);
  for (let tick = 1; ; tick++) {
    const left = deadline - Date.now();
    if (left <= 0) {
      // not «timeout» and a lost result: the harness hands it over (or returns it, if it just finished)
      const r = await api('GET', `/api/agent/worker_wait?sessionId=${encodeURIComponent(sessionId)}&timeoutMs=0&release=1`, undefined, { idempotent: true, scope });
      return { status: r.status, summary: r.summary, sessionId, ...(r.question ? { question: r.question } : {}) };
    }
    // stateless on the server: after a harness restart the same poll simply continues. release=1: this call is over in
    // this same request — the sub-agent is taken off the waiter only now, so a message to it still ends the call
    const r = await api('GET', `/api/agent/worker_wait?sessionId=${encodeURIComponent(sessionId)}&timeoutMs=${Math.min(WAIT_SLICE_MS, left)}&release=1`, undefined, { idempotent: true, until: deadline, scope });
    if (r.done) return { status: r.status, summary: r.summary, sessionId, ...(r.question ? { question: r.question } : {}) };
    if (progressToken !== undefined) notify({ method: 'notifications/progress', params: { progressToken, progress: tick, message: `sub-agent ${sessionId}: ${r.status ?? 'running'}` } });
  }
}

/**
 * ask: the question goes out at once; then this call waits (long-poll, progress so it does not time out) for the
 * answer, which the agent gets as the result. Models do not reliably «end the turn» after a question — they went on
 * without the answer. The server persists the unanswered question and its deadline separately from the active call.
 */
export async function askAndWait(args, progressToken, notify = () => {}, scope = {}) {
  const sent = await api('POST', '/api/agent/ask', args, { scope });
  if (args.blocking === false) return sent;
  if (!sent.waitMs) return sent;
  const deadline = sent.deadlineAt ?? Date.now() + sent.waitMs;
  for (let tick = 1; Date.now() < deadline; tick++) {
    const r = await api('GET', `/api/agent/ask_wait?questionId=${encodeURIComponent(sent.questionId ?? '')}&timeoutMs=${Math.min(WAIT_SLICE_MS, deadline - Date.now())}`, undefined, { idempotent: true, until: deadline, scope }).catch(() => null);
    if (!r) return { delivered: sent.delivered, questionId: sent.questionId, note: 'Could not verify an answer. Wait for an addressed reply before using one.' };
    if (r.answer != null) return { answer: r.answer, ...(r.agentMessage ? { agentMessage: { ...r.agentMessage, role: 'agent' } } : {}), note: 'This is the answer to your question. Continue the task with it.' };
    if (r.resolution) return { delivered: sent.delivered, questionId: sent.questionId, resolution: r.resolution, note: 'Question closed without an answer. Do not treat this as approval.' };
    if (r.done) break;
    if (progressToken !== undefined) notify({ method: 'notifications/progress', params: { progressToken, progress: tick, message: 'waiting for the answer' } });
  }
  if (Date.now() >= deadline) return { delivered: sent.delivered, questionId: sent.questionId, resolution: 'expired', note: 'Wait expired without an answer. Do not treat this as approval.' };
  return { delivered: sent.delivered, questionId: sent.questionId, note: sent.note };
}

async function handle(msg, notify = () => {}) {
  switch (msg.method) {
    case 'initialize':
      return { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'harness', version: '0.1.0' } };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: await api('GET', '/api/agent/tools') };
    case 'tools/call': {
      try {
        const params = msg.params;
        if (!params || typeof params !== 'object' || Array.isArray(params) ||
            typeof params.name !== 'string' || !params.name.trim()) {
          throw new Error('В tools/call.params требуется имя инструмента в name');
        }
        const extra = Object.keys(params).find((key) => !['name', 'arguments', '_meta'].includes(key));
        if (extra !== undefined) {
          const field = /^[\w.-]{1,60}$/.test(extra) ? ` «${extra}»` : '';
          throw new Error(`Лишнее поле${field} в tools/call.params. Аргументы инструмента передаются внутри params.arguments`);
        }
        if (Object.hasOwn(params, 'arguments') && (!params.arguments || typeof params.arguments !== 'object' || Array.isArray(params.arguments))) {
          throw new Error('tools/call.params.arguments должен быть JSON-объектом');
        }
        const name = params.name;
        const args = params.arguments ?? {};
        const scope = {};
        const result = SYNC_RUN_TOOLS.has(name)
          ? await runAndWait(name, args, msg.params?._meta?.progressToken, notify, scope)
          : name === 'ask'
            ? await askAndWait(args, msg.params?._meta?.progressToken, notify, scope)
            : await callTool(name, args, scope, msg.id);
        const content = [{ type: 'text', text: JSON.stringify(result, null, 2) }];
        if (process.env.HARNESS_SESSION_ID && name !== 'ask') {
          // A bounded probe can append a block to this final response without replacing the tool result.
          const steer = await api('POST', '/api/agent/steer_response', { tool: name },
            { scope, until: Date.now(), signal: AbortSignal.timeout(1500) }).catch(() => null);
          if (typeof steer?.text === 'string') content.push({ type: 'text', text: steer.text });
        }
        return { content, isError: false };
      } catch (e) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: e.message }) }], isError: true };
      }
    }
    default:
      throw Object.assign(new Error(`Method not found: ${msg.method}`), { code: -32601 });
  }
}

function serveStdio() {
  let active = 0;
  let closed = false;
  const stop = () => { closed = true; process.stdin.destroy(); };
  const write = (obj) => { if (!closed) rpcWrite(process.stdout, obj, (error) => { if (error) stop(); }); };
  const reject = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });
  readRpcFrames(process.stdin, async (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { reject(null, -32700, 'Parse error'); return; }
    if (!validRpcMessage(msg) || typeof msg.method !== 'string') { reject(null, -32600, 'Invalid request'); return; }
    if (msg.id == null) return;
    if (active >= 64) { reject(msg.id, -32000, 'MCP request queue is full'); return; }
    active++;
    try {
      write({ jsonrpc: '2.0', id: msg.id, result: await handle(msg, (n) => write({ jsonrpc: '2.0', ...n })) });
    } catch (e) {
      reject(msg.id, e.code || -32603, e.message);
    } finally { active--; }
  }, stop);
  process.stdout.on('error', stop);
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const isMain = !!process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url));
const [cmd, tool, json] = process.argv.slice(2);
if (!isMain) {
  // imported as a module (the mock agent uses api/runAndWait): no CLI, no stdio server
} else if (cmd === 'call') {
  try {
    if (!tool) throw new Error("usage: harness-mcp.js call <tool> '<json-args>'");
    const args = json ? JSON.parse(json) : {};
    const result = SYNC_RUN_TOOLS.has(tool) ? await runAndWait(tool, args, undefined, () => {}) : tool === 'ask' ? await askAndWait(args) : await callTool(tool, args);
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exit(1);
  }
} else if (cmd === 'tools') {
  console.log(JSON.stringify(await api('GET', '/api/agent/tools'), null, 2));
} else {
  serveStdio();
}
