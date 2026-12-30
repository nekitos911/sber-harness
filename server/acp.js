// ACP transport (agents.<id>.transport: "acp"): one long-lived `<cli> --acp` process per session, JSON-RPC 2.0 over
// ndjson stdio (Agent Client Protocol). The harness is the client: it answers fs/* and session/request_permission
// (held until the user answers in the UI) and turns session/update notifications into the same events as headless.
import fs from 'node:fs';
import { ACP_POOL_DEFAULTS } from './config.js';
import { commandName, harnessDisplayMethod } from './command-tools.js';
import { archiveTarget } from './check-policy.js';
import { connectionKey } from './agent-connection.js';
import { turnTokenUsage } from './token-usage.js';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createMemoryPressure } from './execution-admission.js';
import { acpLookup, ACP_RECOVERY_TOOLS, approvalOption } from './orchestration-policy.js';
import { endChild, exitCodeText, processIdentity, readTail, spawnOptions } from './runner.js';
import { launchAccessError } from './access-errors.js';
import { acpCacheRead, editorTargets, gigaCheckInBindings, gigaDeferredPlanError, gigaPlanDiscovery, gigaShellInput, gigaShellPermission, providerMcpName, ROOT_EDITORS, rootShellAllowed, withProviderIdentity } from './launchers.js';
import { isDeepStrictEqual } from 'node:util';
import { delegationSource } from './delegation.js';
import { readRpcFrames, rpcWrite, validRpcMessage } from './rpc-frames.js';
import { resolveInside } from './fs.js';
import { nativeWritePath, safeNativeRead, readWorkspaceText } from './workspace-operations.js';
import { acpFailureDisposition, connectAcp, retryCompression } from './acp-recovery.js';
import { acpModelCatalogue, acpModelOption, acpSessionModels, catalogueHit } from './models.js';

const PROTOCOL_VERSION = 1;
/** The managed-launch dead end, in the words the chat shows (START_FATAL in sessions.js: no retries). */
export const CREDENTIALS_WANTED = 'GigaCode в режиме ACP ждёт вход от GigaCode Desktop (session/requestCredentialsRefresh): '
  + 'запуск с --acp он считает запуском из Desktop, а такой вход харнесу недоступен. Обычный ACP со своим входом — флаг '
  + '--experimental-acp (agents.<id>.acpFlag); если эта версия GigaCode его уже не знает — Настройки → Агенты → «Запуск»: '
  + '«На каждое сообщение»: так GigaCode входит сам, как в консоли.';
/** The default plain-ACP switch refused by a CLI («Unknown argument»): it is gone, --acp is all that is left. */
const FLAG_REFUSED = /unknown (argument|arguments|option)|experimental-acp.*(not|unknown|invalid)/i;
const ACP_INIT_TIMEOUT_MS = 120000;
const MCP_START_TIMEOUT_MS = 30000; // how long the agent may start one MCP server (mcpServers.<name>.timeoutMs)
const LOAD_ATTEMPTS = 3; // session/load: tries before a new session
const LOAD_RETRY_MS = 3000;
const FOLLOWUP_WINDOW_MS = 15_000;
const CANCEL_GRACE_MS = 5000;
const PROCESS_EXIT_MS = 8000;
const ACP_RPC_TIMEOUT_MS = 3600000;
const PROMPT_PROGRESS_HISTORY_SIZE = 4096;

export function acpProviderId(agent, cwd, key, isolatedHome) {
  return createHash('sha256').update(JSON.stringify([agent, cwd, key, !!isolatedHome])).digest('hex');
}

/** JSON-RPC 2.0 over a child's stdio (newline-delimited JSON). */
function connect(child, { onRequest, onNotify, log }) {
  let seq = 0;
  const pending = new Map(); // id -> { resolve, reject }
  let incoming = 0;
  let uncertain = false;
  let failure = null;
  const failAll = (error) => {
    if (pending.size || incoming) uncertain = true;
    failure = error;
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  };
  const write = (msg, flushed) => rpcWrite(child.stdin, { jsonrpc: '2.0', ...msg }, (error) => {
    if (error) failAll(error);
    flushed?.();
  });
  child.stdin.on('error', failAll);
  child.stdout.on('close', () => failAll(Object.assign(new Error('Процесс ACP-агента завершился: канал вывода закрыт'), { transportClosed: true })));
  let discardedFrame = false;
  const partialFrame = readRpcFrames(child.stdout, (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { discardedFrame = true; log('[acp] non-JSON stdout\n'); return; }
    if (!validRpcMessage(msg)) { discardedFrame = true; log('[acp] invalid JSON-RPC frame\n'); return; }
    if (msg.method && msg.id != null) {
      incoming++;
      const replied = () => { incoming--; };
      Promise.resolve()
        .then(() => onRequest(msg.method, msg.params || {}))
        .then((result) => write({ id: msg.id, result: result ?? null }, replied), (e) => write({ id: msg.id, error: { code: e.code || -32603, message: e.message } }, replied));
    } else if (msg.method) {
      try { onNotify(msg.method, msg.params || {}, !Object.hasOwn(msg, 'id')); } catch { discardedFrame = true; log('[acp] invalid notification\n'); }
    } else if (pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      const details = typeof msg.error?.data?.details === 'string' ? msg.error.data.details : '';
      const { status, headers } = msg.error?.data ?? {};
      if (msg.error) p.reject(Object.assign(new Error([msg.error.message || 'ACP error', details].filter(Boolean).join(': ')), {
        code: msg.error.code,
        rpcFailure: { method: p.method, sessionId: p.sessionId, requestId: msg.id, code: msg.error.code, message: msg.error.message, details,
          ...(Number.isInteger(status) && { httpStatus: status }),
          ...(typeof (headers?.['retry-after'] ?? headers?.['Retry-After']) === 'string' &&
            { retryAfter: headers['retry-after'] ?? headers['Retry-After'] }) },
      }));
      else {
        try { p.onResult?.(msg.result); } catch { log('[acp] invalid result metadata\n'); }
        p.resolve(msg.result);
      }
    }
  }, (error) => {
    // The local frame reader has permanently closed this pipe. Mark the
    // transport loss before rejecting the in-flight RPC, just as on EOF.
    failAll(Object.assign(error, { transportClosed: true }));
    endChild(child);
  });
  return {
    pending: () => incoming + pending.size,
    uncertain: () => uncertain,
    incomplete: () => discardedFrame || partialFrame(),
    request(method, params, timeoutMs = ACP_RPC_TIMEOUT_MS, onResult, idle) {
      if (failure) return Promise.reject(failure);
      if (pending.size >= 64) return Promise.reject(new Error('ACP request queue is full'));
      if (method === 'session/prompt') discardedFrame = false;
      const id = ++seq;
      return new Promise((resolve, reject) => {
        let timer, duration, deadline, remaining, pauses = 0, disabled = false;
        const expire = () => {
          uncertain = true;
          pending.delete(id);
          const reason = idle ? 'нет активности' : 'нет ответа';
          reject(Object.assign(new Error(`ACP ${method}: ${reason} за ${Math.round(timeoutMs / 1000)} с`),
            { rpcTimedOut: true, ...(idle && { promptIdleTimeout: true }) }));
        };
        const arm = (ms) => {
          clearTimeout(timer);
          duration = ms;
          deadline = performance.now() + ms;
          timer = setTimeout(expire, ms);
        };
        pending.set(id, { method, sessionId: params?.sessionId, onResult, resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
        if (timeoutMs) arm(timeoutMs);
        if (idle) {
          const active = () => !disabled && pending.has(id);
          idle.refresh = () => {
            if (!active() || pauses) return;
            // After a permission pause the timer may have a shorter duration.
            if (duration !== timeoutMs) arm(timeoutMs);
            else {
              deadline = performance.now() + timeoutMs;
              timer.refresh();
            }
          };
          idle.pause = () => {
            if (!active()) return;
            if (pauses++ === 0) {
              remaining = Math.max(0, deadline - performance.now());
              clearTimeout(timer);
            }
            return () => { if (--pauses === 0 && active()) arm(remaining); };
          };
          idle.disable = () => { disabled = true; clearTimeout(timer); };
        }
        write({ id, method, params });
      });
    },
    notify: (method, params) => write({ method, params }),
    failAll,
  };
}

const sizeOf = (file) => {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
};

/**
 * A start request (initialize, session/new) that waits as long as the agent shows signs of life: GigaCode answers only
 * after its MCP servers are up, and on a loaded machine that took longer than any fixed limit while its stderr kept
 * growing (MCP warnings, «event loop stall»). It fails after `idleMs` of silence, or after PATIENCE × idleMs in all.
 */
export function patientRequest(rpc, method, params, { idleMs, errFile, pollMs = 2000 }) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    let size = sizeOf(errFile);
    let last = started;
    const tick = setInterval(() => {
      const now = Date.now();
      const cur = sizeOf(errFile);
      if (cur !== size) {
        size = cur;
        last = now;
      }
      if (now - last >= idleMs || now - started >= idleMs * PATIENCE) {
        clearInterval(tick);
        reject(Object.assign(new Error(`ACP ${method}: нет ответа за ${Math.round((now - started) / 1000)} с`), { rpcTimedOut: true }));
      }
    }, Math.min(pollMs, idleMs));
    tick.unref?.();
    rpc.request(method, params).then((v) => { clearInterval(tick); resolve(v); }, (e) => { clearInterval(tick); reject(e); });
  });
}
const PATIENCE = 2; // a start that keeps writing still gives up after 2 × the limit: waiting longer only hid a dead start

/**
 * The MCP servers an ACP session gets, in ACP shape (MCP SDK schema): stdio { name, command, args, env: [{ name, value }] },
 * http { type: 'http', name, url, headers: [{ name, value }], enabled: true }. An extra key inside a server object is
 * fine; an extra key in session/new params is not — the agent parses them strictly and rejects the whole request.
 *
 * Only the harness server: the servers set up in the harness are for its own task and PR work, while a chat starts the
 * agent's own list from its settings.json. The agent waits for every server it is given before it answers session/new,
 * so a chat would hang on a tracker or documentation server it never uses.
 *
 * `timeoutMs` comes from the config (mcpServers.<name>.timeoutMs, harness's own harnessMcp.timeout): the agent gives up
 * on a server that does not start after it and goes on with the rest (VERIFY: field name in the ACP schema).
 */
export function acpMcpServers(harnessMcp, { timeoutMs = MCP_START_TIMEOUT_MS } = {}) {
  const pairs = (obj) => Object.entries(obj || {}).map(([name, value]) => ({ name, value: String(value) }));
  return [{ name: 'harness', ...(harnessMcp.command
    ? { command: harnessMcp.command, args: harnessMcp.args || [], env: pairs(harnessMcp.env) }
    : { type: 'http', url: harnessMcp.url || harnessMcp.httpUrl, headers: pairs(harnessMcp.headers), enabled: true }),
  timeoutMs }];
}

const textOf = (content) => (Array.isArray(content) ? content : [content]).filter(Boolean).map((c) => {
  if (c.type === 'diff') {
    // shortcut: whole-file before/after, not a minimal hunk; the UI shows it as a diff block
    const lines = (t, sign) => (t ? String(t).split('\n').map((l) => `${sign}${l}`) : []);
    return [`--- ${c.path}`, `+++ ${c.path}`, ...lines(c.oldText, '-'), ...lines(c.newText, '+')].join('\n');
  }
  const inner = c.type === 'content' ? c.content : c;
  return inner?.type === 'text' ? inner.text : inner ? JSON.stringify(inner) : '';
}).join('\n');

function seenPayload(recent, key) {
  const repeated = recent.delete(key);
  recent.add(key);
  if (recent.size > 64) recent.delete(recent.values().next().value);
  return repeated;
}

function measureInspectContext(c, ev, payload, bytes) {
  if (ev.isError || bytes > 256 * 1024) return;
  const output = ev.resultBlocks ? textOf(ev.resultBlocks[0]) : ev.output;
  let context;
  try { context = JSON.parse(output); } catch { return; }
  for (const section of ['plan', 'workRun', 'facilities']) {
    if (!context?.[section] || typeof context[section] !== 'object') continue;
    const text = JSON.stringify(context[section]);
    const digest = createHash('sha256').update(text).digest('hex');
    const recent = c.recentInspectSections ??= new Set();
    if (seenPayload(recent, section + ':' + digest)) {
      const counts = payload.repeatedInspectContextBytes ??= {};
      counts[section] = (counts[section] ?? 0) + Buffer.byteLength(text);
    }
  }
}

/** The step's token usage as a harness 'usage' event; GigaCode reports it in the chunk's _meta, not in the prompt response. */
function usageFrom(update) {
  const u = update?._meta?.usage;
  // A nested prompt must not replace the main agent's latest step. The final prompt receipt remains authoritative.
  if (update?._meta?.parentToolCallId || !Number.isSafeInteger(u?.inputTokens) || u.inputTokens < 0) return [];
  const output = Number.isSafeInteger(u.outputTokens) && u.outputTokens >= 0 ? u.outputTokens : 0;
  if (!u.inputTokens && !output) return [];
  const conflict = u.cachedReadTokens != null && u.cacheReadTokens != null && u.cachedReadTokens !== u.cacheReadTokens;
  return [{ type: 'usage', contextTokens: u.inputTokens, input: u.inputTokens, output, cacheRead: conflict ? undefined : acpCacheRead(u) }];
}

const isEmptyInput = (v) => v == null || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);

// Only provider metadata identifies a tool. Arguments can contradict that identity, never establish it.
function observePermissionTool(calls, update) {
  const { sessionUpdate, toolCallId: id, _meta: meta, status } = update;
  if (!id || !['tool_call', 'tool_call_update'].includes(sessionUpdate)) return;
  if (status === 'completed' || status === 'failed' || (sessionUpdate === 'tool_call' && calls.has(id))) {
    calls.set(id, null);
    return;
  }
  const prior = calls.get(id);
  const name = providerMcpName(meta?.toolName, meta);
  if (prior?.editor || ROOT_EDITORS.includes(meta?.toolName)) {
    const editor = prior?.editor ?? meta.toolName;
    const input = isEmptyInput(update.rawInput) ? null : update.rawInput;
    if ((calls.has(id) && !prior?.editor) || (meta?.toolName && meta.toolName !== editor) ||
        meta?.serverId !== undefined || (meta?.provenance !== undefined && meta.provenance !== 'builtin') ||
        (input && prior?.input && !isDeepStrictEqual(prior.input, input))) calls.set(id, null);
    else calls.set(id, { editor, builtin: prior?.builtin || meta?.provenance === 'builtin', input: input ?? prior?.input });
    return;
  }
  if (prior?.shell || (meta?.toolName === 'run_shell_command' && !name)) {
    const command = update.rawInput?.command;
    if ((calls.has(id) && !prior?.shell) || (meta?.toolName && meta.toolName !== 'run_shell_command') ||
        meta?.serverId !== undefined || (meta?.provenance !== undefined && meta.provenance !== 'builtin') ||
        (prior?.command !== undefined && command !== undefined && prior.command !== command)) {
      calls.set(id, null);
    } else {
      calls.set(id, { shell: true, builtin: prior?.builtin || meta?.provenance === 'builtin', command: command ?? prior?.command });
    }
    return;
  }
  if (!meta?.toolName) {
    const pinned = calls.get(id);
    if (pinned && providerMcpName(pinned, meta) !== pinned) calls.set(id, null);
    return;
  }
  if (meta.toolName === 'tool_call' && meta.phase === 'preparing' && !calls.has(id)) return;
  const expected = calls.has(id) ? calls.get(id) : meta.toolName;
  calls.set(id, expected === name ? name : null);
}

function externalPermissionTool(calls, { toolCallId: id, _meta: meta }) {
  if (!calls || typeof id !== 'string' || !id || typeof meta?.toolName !== 'string') return null;
  const name = providerMcpName(meta.toolName, meta);
  if (!name || (calls.has(id) ? calls.get(id) !== name : name !== meta.toolName)) return null;
  const server = name.split('__', 2)[1];
  if ((meta.serverId !== undefined && meta.serverId !== server) || (meta.provenance !== undefined && meta.provenance !== 'mcp')) return null;
  return { name, server };
}

const rejected = option => /^reject(_once|_always)?$/.test(option?.kind) ||
  !option?.kind && ['reject', 'deny', 'cancel'].includes(option?.optionId);

function holdPermission(c, toolCall, name, input, options, sessionId, recheck) {
  const turn = c.turn;
  const resumeIdle = sessionId === c.sessionId ? turn.promptIdle?.pause?.() : undefined;
  const id = `p_${randomBytes(4).toString('hex')}`;
  const answer = new Promise(resolve => c.held.set(id, response => {
    if (response.outcome.outcome === 'selected') {
      const option = options.find(o => o.optionId === response.outcome.optionId);
      if (rejected(option)) turn.rejectPermission();
      else if (recheck && (!option || c.turn !== turn || turn.cancelling || !recheck())) {
        if (c.turn === turn && !turn.cancelling) turn.emit({ type: 'workspace_denied', id: toolCall.toolCallId, tool: name, external: true });
        resolve({ outcome: { outcome: 'cancelled' } });
        return 'workspace_denied';
      }
    }
    resolve(response);
  }));
  turn.emit({
    type: 'permission', id, toolId: toolCall?.toolCallId ?? null, tool: recheck ? name : acpToolCall(toolCall, { label: true }).name,
    permissionName: name, input, options: options.map(x => ({ id: x.optionId, label: x.name, kind: x.kind })),
  });
  return resumeIdle ? answer.finally(resumeIdle) : answer;
}

function rememberRecent(set, key) {
  const known = set.delete(key);
  if (!known && set.size >= PROMPT_PROGRESS_HISTORY_SIZE) set.delete(set.values().next().value);
  set.add(key);
  return !known;
}

// ACP updates identify a session, so only the single outstanding prompt can
// own them. Track recent call IDs and output without changing emitted events.
function promptProgress(callIds, sessionId) {
  const activeCalls = new Set();
  const seen = new Set();
  return (event) => {
    if (event.type === 'tool_call') {
      const key = JSON.stringify([sessionId, event.id]);
      if (!rememberRecent(callIds, key) || activeCalls.has(event.id)) return false;
      rememberRecent(activeCalls, event.id);
      return true;
    }
    if (event.type === 'tool_result') return activeCalls.delete(event.id);
    const text = event.type === 'tool_progress' && activeCalls.has(event.id) ? event.output
      : ['text', 'thought'].includes(event.type) ? event.text : null;
    const trimmed = typeof text === 'string' && text.trim();
    if (!trimmed) return false;
    const key = createHash('sha256').update(JSON.stringify([event.type, event.id, trimmed])).digest('hex');
    return rememberRecent(seen, key);
  };
}

/**
 * An ACP tool call as the harness sees it: `{ name, input }`. GigaCode's `title` is its own card title (`Shell: git
 * status (…)`), so the tool name comes from `_meta.toolName` and the arguments from `rawInput` or, for the ToolCall /
 * ToolSearch wrappers, from the wrapper's own arguments (`{"prompt": …}` after `agent (harness MCP Server): `, the
 * pattern after `Поиск `).
 */
export function acpToolCall(tc = {}, { label = false } = {}) {
  const meta = tc._meta || {};
  const title = String(tc.title ?? '');
  const raw = isEmptyInput(tc.rawInput) ? null : tc.rawInput;
  // the call the wrapper names is still being prepared: its title is the wrapper's (`ToolCall`, `ToolSearch: harness`),
  // so a card under that name would hang for a minute, and the query in it is not the wrapped tool's name either — the
  // card appears with the next update. `tool_search` is the wrapper's own tool and is never replaced.
  const wrapper = String(meta.toolName ?? '');
  if (/^(tool_call|toolsearch)$/i.test(wrapper) && !wrapperName(title, '')) return { name: wrapper === 'tool_call' ? 'tool' : wrapper, input: null };
  const input = raw ?? wrapperInput(title);
  // a bare `update` names nothing: the harness keeps the tool it announced (null = keep it)
  if (!meta.toolName) return { name: tc.title ? title : null, kind: tc.kind ?? null, input };
  const name = meta.provenance === 'mcp' && meta.serverId === 'harness' && meta.toolName === 'agent'
    ? 'mcp__harness__agent' : String(meta.toolName);
  // a permission card names the call the way the agent titled it (`Запись out.txt`) — the person answers that, not `write_file`
  const shown = label && tc.title ? title : name;
  // `glob` / `search` / `run_shell_command`: the tool itself; `Glob: '**\/*.md'` is only its card title, and an
  // announced call may carry nothing at all: the pattern is still readable from the title
  if (!/^(tool_call|toolsearch)$/i.test(name)) return { name: shown,
    input: raw ?? (/^mcp__/i.test(name) ? titleObject(title) : fromTitle(name, title, tc.kind)) };
  const inner = wrapperName(title, name);
  // the wrapper's own arguments (`agent (harness MCP Server): {…}`) are the wrapped call's; `ToolSearch: harness` is a query
  if (inner !== name) return { name: label && tc.title ? title : inner, input: raw ?? toolArguments(title) };
  // the wrapper is still on its own title (`ToolCall` / `ToolSearch: harness agent`): the call it wraps is not named yet
  return { name: 'tool', input: null };
}

/** Arguments an empty call still spells out in its title: the pattern after `Поиск: `, the command after `Shell: `. */
function fromTitle(name, title, kind) {
  const sep = title.indexOf(': ');
  if (sep < 0) return null;
  const text = title.slice(sep + 2).trim();
  if (!text) return null;
  if (/shell|bash|command/i.test(name) || kind === 'execute') return { command: text.replace(/\s+\([^(]*\)$/, '') };
  return /^(?:glob|search|grep_search)$/i.test(name) || kind === 'search' ? { pattern: text.replace(/^'(.*)'$/, '$1') } : null;
}

/** The wrapped tool's arguments: the JSON after `: ` if it is an object (`select:mcp__harness__ask` → its name only). */
function toolArguments(title) {
  const input = wrapperInput(title);
  return input && typeof input === 'object' && !/^select:/i.test(title.slice(title.indexOf(':') + 1).trim()) ? input : null;
}

/** The wrapper's tool: `agent (harness MCP Server): {…}` → `mcp__harness__agent`; `select:mcp__harness__ask` → itself. */
function wrapperName(title, fallback) {
  const server = title.match(/^(\S+) \(([^)]*) MCP Server\)/i);
  if (server) {
    const id = server[2].match(/[a-z0-9-]+$/i)?.[0];
    return id ? `mcp__${id}__${server[1]}` : server[1];
  }
  const selected = title.match(/^\S*:\s*(mcp__\w+)/);
  if (selected) return selected[1];
  const tool = title.match(/^([a-zA-Z_][\w.]{1,60})(?::|$)/);
  return tool && !/^tool_?call$/i.test(tool[1]) ? tool[1] : fallback;
}

/** The wrapper's arguments: JSON after `: `, else `<Verb>: <arg>` (`Поиск **\/*.md` → `{ search: '**\/*.md' }`). */
function wrapperInput(title) {
  const parsed = titleObject(title);
  if (parsed) return parsed;
  const sep = title.indexOf(': ');
  return sep < 0 ? null : { [title.slice(0, sep).trim().toLowerCase()]: title.slice(sep + 2).trim() };
}

function titleObject(title) {
  const json = title.match(/:\s*(\{[\s\S]*\})\s*$/)?.[1];
  if (json) {
    try {
      return JSON.parse(json);
    } catch {}
  }
  return null;
}

/** session/update -> the normalized events headless turns produce (plus 'plan'). Replays during session/load are skipped by the caller. */
export function acpEvents(update) {
  const parent = update?._meta?.parentToolCallId;
  if (parent == null) return normalizeUpdate(update);
  // Only provider metadata can identify a nested call. Its plan, model and
  // accounting must never replace those of the foreground session.
  if (typeof parent !== 'string' || !parent.trim() || parent === update.toolCallId ||
      !['tool_call', 'tool_call_update', 'agent_message_chunk', 'agent_thought_chunk'].includes(update.sessionUpdate)) return [];
  const events = normalizeUpdate(update);
  for (const event of events) event.parentToolId = parent;
  return events;
}

function normalizeUpdate(update) {
  const usage = usageFrom(update);
  switch (update?.sessionUpdate) {
    // a switch on the agent's side (a warm process, a model chosen in the chat): the bar says which model runs now
    case 'current_model_update':
      return update.modelId ? [{ type: 'init', model: update.modelId }] : [];
    case 'agent_message_chunk':
      return update.content?.type === 'text' ? [...usage, { type: 'text', text: update.content.text, delta: true }] : usage;
    case 'agent_thought_chunk':
      return update.content?.type === 'text' ? [{ type: 'thought', text: update.content.text, delta: true }] : [];
    case 'tool_call': {
      if (typeof update.toolCallId !== 'string' || !update.toolCallId) return [];
      const { name: displayed, input } = acpToolCall(update);
      const name = !update._meta?.toolName && harnessDisplayMethod(displayed) ? 'tool' : displayed;
      // a wrapper that has not named its tool yet: the card is «инструмент», not a call of ToolCall that hangs
      const known = name && name !== 'tool';
      const mcpCall = providerMcpName(update._meta?.toolName, update._meta);
      const execution = known && update.kind === 'execute' && update._meta?.provenance === 'builtin' &&
        update._meta.serverId === undefined && update._meta.toolName === name && /^(?!mcp__)[\w-]+$/i.test(name);
      return [withProviderIdentity({ ...(mcpCall && { mcpCall }), type: 'tool_call', id: update.toolCallId, name: name || update.kind || 'tool',
        ...(execution && { execution: true }),
        input: known ? input : isEmptyInput(update.rawInput) ? null : update.rawInput,
        ...(mcpCall && !isEmptyInput(update.rawInput) && { mcpRawInput: true }),
        ...(delegationSource(name, update._meta?.provenance) === 'native' ? { provenance: 'builtin' } : {}) }, update._meta)];
    }
    case 'tool_call_update': {
      if (typeof update.toolCallId !== 'string' || !update.toolCallId) return [];
      const settled = update.status === 'completed' || update.status === 'failed';
      const output = settled ? textOf(update.content) || (update.rawOutput != null ? JSON.stringify(update.rawOutput) : '') : '';
      if (update.status === 'failed' && /\[tool_call bridge refused\]\s*params must NOT have additional properties/i.test(output)) {
        return [withProviderIdentity({ type: 'tool_result', id: update.toolCallId, isError: true,
          output: 'GigaCode tool_call отклонил обёртку: в params есть лишнее поле. Провайдер не подтвердил вызов MCP. Заново обнаружь инструмент и проверь схему обёртки и вложенные arguments.' }, update._meta)];
      }
      // the call came with rawInput {} (announced before the model finished it); the real input follows in an update
      const call = acpToolCall(update);
      const named = update._meta?.toolName ? call.name : wrapperName(String(update.title ?? ''), null);
      const name = named && named !== 'tool' && (update._meta?.toolName || /^mcp__/i.test(named) && !harnessDisplayMethod(named)) ? named : null;
      const input = !isEmptyInput(update.rawInput) ? update.rawInput :
        name ? update._meta?.toolName ? call.input : titleObject(String(update.title ?? '')) : null;
      const native = delegationSource(name, update._meta?.provenance) === 'native';
      const mcpCall = providerMcpName(update._meta?.toolName, update._meta);
      const out = input != null || name || mcpCall ? [{ ...(mcpCall && { mcpCall }), type: 'tool_input', id: update.toolCallId,
        input, name, ...(!isEmptyInput(update.rawInput) && { mcpRawInput: true }), ...(native ? { provenance: 'builtin' } : {}) }] : [];
      if (update.status === 'in_progress' && !mcpCall) {
        const content = Array.isArray(update.content) ? update.content : [update.content];
        const preview = textOf(content.filter(block => (block?.type === 'content' ? block.content : block)?.type === 'text'))
          || (typeof update.rawOutput === 'string' ? update.rawOutput : update.rawOutput?.output);
        if (typeof preview === 'string' && preview) out.push({ type: 'tool_progress', id: update.toolCallId, output: preview });
      }
      if (settled) {
        out.push({ type: 'tool_result', id: update.toolCallId, output, isError: update.status === 'failed',
          ...(update.status === 'failed' && !update.content?.length && gigaDeferredPlanError(update.rawOutput) &&
            { rawBridgeError: update.rawOutput }),
          ...(Array.isArray(update.content) && update.content.length > 1 && { resultBlocks: update.content }),
          ...(update.rawOutput && typeof update.rawOutput === 'object' ? { observation: update.rawOutput } : {}) });
      }
      if (!out.length && update.status === 'in_progress' &&
          (update._meta?.serverId !== undefined || update._meta?.provenance !== undefined)) {
        out.push({ type: 'tool_identity', id: update.toolCallId });
      }
      for (const event of out) withProviderIdentity(event, update._meta);
      return out;
    }
    case 'plan':
      if (!Array.isArray(update.entries) || update.entries.some(e => typeof e?.content !== 'string' || !e.content.trim())) return [];
      return [{ type: 'plan', entries: update.entries || [], text: `План:\n${(update.entries || []).map((e) => `${e.status === 'completed' ? '✓' : e.status === 'in_progress' ? '…' : '·'} ${e.content}`).join('\n')}` }];
    default:
      return []; // user_message_chunk, current_mode_update, ...
  }
}

export function questionTool(name, configured) {
  const short = String(name ?? '').replace(/^.*[.:]/, '');
  return configured?.includes(short) ?? /^(?:ask_user|ask[_-]?user[_-]?question)$/i.test(short);
}

// Loose matches only veto automatic submission. They cannot establish a native tool's identity.
function asksQuestion(call, configured) {
  return Array.isArray(call.input?.questions) || /ask[_-]?user[_-]?question/i.test(call.name ?? '') ||
    questionTool(call.name?.split('__').at(-1)) || !!configured && questionTool(call.name, configured);
}

function workspaceQuestion(toolCall, call, configured) {
  const meta = toolCall?._meta;
  if (meta?.serverId !== undefined || meta?.provenance !== undefined && meta.provenance !== 'builtin' ||
      toolCall?.kind && toolCall.kind !== 'other') return false;
  const batch = Array.isArray(toolCall?.rawInput?.questions);
  if (!meta?.toolName) return batch && !/^mcp__/i.test(call.name ?? '');
  return meta.toolName === call.name && !/[.:]/.test(call.name) && questionTool(call.name) &&
    (batch || questionTool(call.name, configured) && typeof toolCall.rawInput?.question === 'string' && !!toolCall.rawInput.question.trim());
}

/**
 * Whether a permission request is answered by the harness itself, and with which option: the harness's own MCP tools
 * (server `harness` in `_meta.serverId`) are pre-allowed in every mode, and in «Полный доступ» (`turn.fullAccess`)
 * everything is; a question is never — it waits for the person. null = the user answers the card.
 */
export function autoApprove({ toolCall, options, recoveryOnly = false, questionTools } = {}) {
  // a question waits for the person in every mode: pre-allowing «may I ask?» would answer the question itself
  const call = acpToolCall(toolCall);
  if (asksQuestion(call, questionTools)) return null;
  const mine = toolCall?._meta?.serverId === 'harness' || /^mcp__harness__/.test(String(toolCall?._meta?.toolName ?? ''));
  if (recoveryOnly && (!mine || !ACP_RECOVERY_TOOLS.has(call.name?.replace(/^mcp__harness__/, '')))) return null;
  if (!mine && !toolCall?.fullAccess) return null;
  const pick = approvalOption(options);
  if (!pick) return null;
  return { optionId: pick.optionId, why: mine ? 'инструмент harness' : 'Полный доступ — вопросы не задаются' };
}

const BUILTIN_READ_TOOLS = new Set(['read_file', 'list_directory', 'glob', 'grep_search']);

function matchesBuiltinRead({ _meta: meta, kind }, name) {
  return meta?.serverId === undefined && (meta?.provenance === undefined || meta.provenance === 'builtin') &&
    (meta?.toolName === undefined || meta.toolName === name) && (kind === undefined || kind === 'read' || kind === 'search');
}

function pinnedRead(update, name) {
  return update?._meta?.provenance === 'builtin' && update._meta.toolName === name &&
    BUILTIN_READ_TOOLS.has(name) && matchesBuiltinRead(update, name);
}

// A confirmed tool result closes just that call. Compression is a separate
// control request and never clears the normal unknown-delivery evidence.
function compressionTools() {
  const pending = new Map(), finished = new Set();
  let reordered = false, replay, lastRead;
  let unmatched = false, failed = false, readsOnly = true;
  function observeUpdate(update) {
    replay = null;
    const { sessionUpdate, toolCallId: id, status } = update;
    if (typeof id !== 'string' || !id ||
        (status !== undefined && !['pending', 'in_progress', 'completed', 'failed'].includes(status))) unmatched = true;
    if (sessionUpdate !== 'tool_call_update') return;
    const call = pending.get(id);
    if (!call) {
      // Retain at most one result. Never hash or copy a transcript of large reads.
      if (status === 'completed' && lastRead?.toolCallId === id && isDeepStrictEqual(lastRead, update)) {
        reordered = true;
        replay = update;
        return;
      }
      // Input can precede its announcement. Require both the announcement and a matching terminal frame.
      const { toolName: name, startedAt } = update._meta ?? {};
      if (!finished.has(id) && status === 'in_progress' && pinnedRead(update, name) &&
          Number.isSafeInteger(startedAt) && startedAt > 0 && !isEmptyInput(update.rawInput)) {
        reordered = true;
        pending.set(id, { name, read: true, early: startedAt, input: update.rawInput });
        return;
      }
      unmatched = true;
    } else if (call.read) {
      if (!matchesBuiltinRead(update, call.name)) call.read = false;
      if (!isEmptyInput(update.rawInput)) {
        if (call.input && !isDeepStrictEqual(call.input, update.rawInput)) call.read = false;
        call.input = update.rawInput;
      }
    }
    if (call?.lookup && (update._meta?.serverId && update._meta.serverId !== 'harness' ||
        update._meta?.provenance && update._meta.provenance !== 'mcp' ||
        update._meta?.toolName && update._meta.toolName !== call.name)) call.lookup = false;
  }
  function observePermission(toolCall) {
    // Keep the existing failure handling for calls that requested permission.
    const call = pending.get(toolCall?.toolCallId);
    if (call) call.read = call.lookup = false;
  }
  function observe(ev, update) {
    if (update && update === replay) return;
    if (ev.type === 'tool_call') {
      const prior = pending.get(ev.id);
      const read = pinnedRead(update, ev.name);
      if (prior?.read && read && prior.name === ev.name && (update.status == null || update.status === 'pending') &&
          (prior.announcement ? isDeepStrictEqual(prior.announcement, update) :
            prior.early != null && (ev.input == null || isDeepStrictEqual(prior.input, ev.input)))) {
        reordered = prior.repeated = true;
        prior.announcement = update;
        return;
      }
      if (!ev.id || pending.has(ev.id) || finished.has(ev.id)) unmatched = true;
      else {
        const meta = update?._meta;
        const lookup = meta?.provenance === 'mcp' && meta.serverId === 'harness' && meta.toolName === ev.name && acpLookup(ev.name);
        pending.set(ev.id, { name: ev.name, read, lookup, ...(read && { announcement: update,
          input: isEmptyInput(update.rawInput) ? null : update.rawInput }) });
      }
    } else if (ev.type === 'tool_input' || ev.type === 'tool_progress') {
      const call = pending.get(ev.id);
      // The ACP wrapper can announce a placeholder and name the operation later.
      if (!call || (ev.name && call.name !== 'tool' && call.name !== ev.name)) unmatched = true;
      else if (ev.name) call.name = ev.name;
    } else if (ev.type === 'permission_auto' || ev.type === 'permission') {
      if (!pending.has(ev.toolId)) unmatched = true;
    } else if (ev.type === 'tool_result') {
      const call = pending.get(ev.id);
      if (!call || call.name === 'tool') unmatched = true;
      else {
        // Only a terminal failure of a pinned built-in read can safely close
        // with an error. A structured error inside a success is still ambiguous.
        const closedRead = call.read && update?.status === 'failed';
        if ((ev.isError || ev.observation?.isError === true) && !closedRead) failed = true;
        if (!(call.read || call.lookup) || ev.unconfirmed || ev.observation?.isError === true && update?.status !== 'failed') readsOnly = false;
        pending.delete(ev.id);
        const confirmed = call.read && call.announcement &&
          update?.status === 'completed' && !ev.isError && !ev.unconfirmed && ev.observation?.isError !== true &&
          (call.early == null || update._meta?.startedAt === call.early);
        if ((call.early != null || call.repeated) && !confirmed) unmatched = true;
        lastRead = confirmed ? update : null;
        finished.add(ev.id);
      }
    }
  }
  function blocker() {
    // Reordering can only affect the read-only continuation after inspection, never compression retries.
    if (unmatched || reordered) return 'unmatched_tool';
    if (failed) return 'tool_failed';
    return pending.size ? 'pending_tool' : null;
  }
  return { observeUpdate, observePermission, observe, blocker,
    closedReadCount: () => readsOnly && !unmatched && pending.size === 0 ? finished.size : null,
    settledFailure: () => failed && !unmatched && !reordered && pending.size === 0 };
}

// A process option is not a request to change persistent machine policy.
// Keep direct policy changes out of automatically approved development commands.
function changesExecutionPolicy(command) {
  return typeof command === 'string' && /(?:^|[\r\n;&|])[ \t]*Set-ExecutionPolicy\b/i.test(command);
}

/**
 * Per-session ACP connections of one harness. `onWarm(sid, warm)` reports a process loaded / unloaded (session.warm).
 * The admission queue counts OS children until exit. Only proven idle connections with an exact reload route may retire.
 */
export function createAcp({ onFileWritten, onWarm = () => {}, onIdleEvents = () => {}, idleFullAccess = () => false, blocksNative = null,
  settings = () => ({}), heldBySession = () => null, beforeEvict = () => {}, onCapacity = () => {}, hasWaiters = () => false,
  onRetiring = () => {}, memoryFloorMiB = () => 0,
  memoryPressure = createMemoryPressure(memoryFloorMiB) } = {}) {
  const conns = new Map();
  const retiring = new Map();
  const reservations = new Map(); // includes preparation and the cold-start semaphore, before spawn
  let timer, scheduled = false, closed = false, waitingForMemory = false;

  function usage(agent) {
    const ids = new Set();
    for (const [sid, lease] of reservations) if (lease.agent === agent) ids.add(sid);
    for (const c of [...conns.values(), ...retiring.values()]) if (c.agent === agent) ids.add(c.sid);
    return ids.size;
  }
  function hold(c) {
    if (c.held.size) return 'permission';
    if (c.turn || reservations.has(c.sid)) return 'turn';
    if (!c.idleSince || !c.sessionId) return 'starting';
    if (c.helperCalls || c.rpc.pending()) return 'rpc';
    if (c.rpc.uncertain()) return 'unknown_result';
    if (c.keepAlive?.()) return 'background';
    if (c.followup?.expiresAt > performance.now()) return 'followup';
    return heldBySession(c.sid, c.sessionId, c.agent) || (!c.supportsLoad && 'no_session_load') || null;
  }
  function candidates(agent) {
    return [...conns.values()].filter(c => c.agent === agent && !hold(c)).sort((a,b) => a.idleSince - b.idleSince);
  }
  const isWarm = c => !!c.idleSince && !c.turn && !reservations.has(c.sid) && !retiring.has(c.sid);
  // Inspect the same holds as eviction without attempting a checkpoint.
  // A checkpoint error may contain a local path. Expose only fixed categories.
  function waitInfo(agent) {
    const held = {};
    for (const c of conns.values()) {
      if (c.agent !== agent || !isWarm(c)) continue;
      const why = hold(c) || c.evictionError;
      if (!why) continue;
      const code = ['no_session_load', 'external_operation', 'unknown_result', 'background', 'permission', 'followup',
        'rpc', 'tool_call', 'provider_identity', 'provider_changed', 'turn'].includes(why)
        ? why : why.startsWith('waiting_') ? 'answer' : 'protected';
      held[code] = (held[code] ?? 0) + 1;
    }
    return { occupied: usage(agent), held };
  }
  function evict(c, reason) {
    try { beforeEvict(c.sid, { sessionId: c.sessionId, provider: c.provider, reason }); }
    catch (error) { c.evictionError = error.message; return false; }
    drop(c.sid);
    return true;
  }
  function canStart(sid, agent) {
    if (retiring.has(sid)) return false;
    if (conns.has(sid) || reservations.has(sid)) return true;
    if (memoryPressure()) {
      if (!waitingForMemory) { waitingForMemory = true; changed(); }
      return false;
    }
    waitingForMemory = false;
    const max = settings(agent).acpMaxLoaded ?? ACP_POOL_DEFAULTS.acpMaxLoaded;
    if (usage(agent) < max) return true;
    if (![...retiring.values()].some(c => c.agent === agent)) {
      candidates(agent).some(c => evict(c, 'capacity'));
    }
    return false; // a process counts until its exit is confirmed
  }
  function refresh() {
    clearTimeout(timer);
    if (closed || (!conns.size && !waitingForMemory)) return;
    const pressure = memoryPressure();
    waitingForMemory = waitingForMemory && pressure && hasWaiters();
    const now = performance.now();
    let next = 5000; // one host-memory sample for the pool, including when all idle timers are disabled
    for (const agent of new Set([...conns.values()].map(c => c.agent))) {
      const profile = settings(agent);
      const idle = [...conns.values()].filter(c => c.agent === agent && c.idleSince && !reservations.has(c.sid) && !c.turn)
        .sort((a, b) => a.idleSince - b.idleSince);
      const retiringCount = [...retiring.values()].filter(c => c.agent === agent).length;
      const overLoaded = usage(agent) - retiringCount - (profile.acpMaxLoaded ?? ACP_POOL_DEFAULTS.acpMaxLoaded);
      let excess = Math.max(overLoaded, idle.length - (profile.acpMaxWarm ?? ACP_POOL_DEFAULTS.acpMaxWarm));
      for (const c of idle) {
        const minutes = profile.acpIdleMin ?? profile.acpIdleTimeoutMin;
        const idleMs = minutes === undefined ? c.idleMs : minutes * 60000;
        const remaining = idleMs > 0 ? idleMs - (now - c.idleSince) : Infinity;
        const reason = pressure ? 'memory' : excess > 0 ? 'limit' : remaining <= 0 ? 'idle' : null;
        if (reason) { if (!hold(c) && evict(c, reason)) excess--; }
        else next = Math.min(next, remaining);
      }
    }
    if (conns.size || waitingForMemory) {
      timer = setTimeout(changed, Math.max(1, next));
      timer.unref();
    }
  }
  function changed() {
    if (closed || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (closed) return;
      refresh();
      onCapacity();
    });
  }
  function trackRetirement(sid, c) {
    retiring.set(sid, c);
    c.exited.then(() => {
      if (retiring.get(sid) !== c) return;
      retiring.delete(sid);
      onRetiring(sid, null);
      changed();
    });
  }

  function restoreRetirement(sid, agent, pid) {
    // No handle survives a restart. Only ESRCH proves absence, never signal a saved PID.
    const exited = new Promise(resolve => {
      const check = async () => {
        if (closed) return;
        if (await processIdentity(pid, null) === 'lost') resolve();
        else setTimeout(check, 1000).unref();
      };
      check();
    });
    trackRetirement(sid, { sid, agent, child: { pid }, dead: true, exited });
  }

  function drop(sid) {
    const c = conns.get(sid);
    if (!c) return;
    conns.delete(sid);
    c.dead = true;
    if (c.child.pid) onRetiring(sid, c.child.pid);
    trackRetirement(sid, c);
    // A descendant can keep stdout open past exit. Only retired calls have already been fenced.
    if (c.child.exitCode !== null || c.child.signalCode !== null) c.finishExit(c.child.exitCode, c.child.signalCode);
    else c.child.once('exit', c.finishExit);
    c.rpc.failAll(new Error('ACP: соединение закрыто'));
    for (const resolve of c.held.values()) resolve({ outcome: { outcome: 'cancelled' } });
    c.held.clear();
    endChild(c.child);
    onWarm(sid, false);
  }

  async function waitForRetired(sid) {
    const previous = retiring.get(sid);
    if (!previous) return;
    let timer;
    try {
      await Promise.race([previous.exited, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('ACP: предыдущий процесс не завершился'),
          { errorCode: 'ACP_RETIRING' })), PROCESS_EXIT_MS);
        timer.unref?.();
      })]);
    } finally { clearTimeout(timer); }
  }

  function canRetireForSettings(sid, { preserveSession = false } = {}) {
    const current = conns.get(sid);
    return !current || !(current.keepAlive?.() || current.helperCalls || current.rpc.pending() ||
      preserveSession && (current.turn || current.rpc.uncertain()));
  }

  function retireForSettings(sid, { preserveSession = false } = {}) {
    if (!canRetireForSettings(sid, { preserveSession })) {
      throw Object.assign(new Error('ACP: текущий процесс ещё используется'), { code: 'EBUSY' });
    }
    const current = conns.get(sid);
    if (preserveSession && current?.sessionId) {
      if (!current.supportsLoad) {
        throw Object.assign(new Error('ACP: исходная сессия не поддерживает загрузку с обновлёнными настройками'),
          { code: 'ACP_SESSION_LOAD_UNSUPPORTED' });
      }
      if (!evict(current, 'settings')) {
        throw Object.assign(new Error('ACP: пока не удалось сохранить исходную сессию для загрузки'), { code: 'EBUSY' });
      }
      return;
    }
    drop(sid);
  }

  /** agent -> the ACP switch that worked when its default was refused (for this harness run) */
  const flagFallback = new Map();

  /** Starts (or reuses) the agent process + ACP session. `externalSessionId` -> session/load when supported. */
  async function ensure(o) {
    const cur = conns.get(o.sid);
    if (flagFallback.has(o.agent)) o = { ...o, ctx: { ...o.ctx, agentCfg: { ...o.ctx.agentCfg, acpFlag: flagFallback.get(o.agent) } } };
    const log = (t) => {
      try {
        fs.appendFileSync(o.logFile, t);
      } catch {} // the session (and its run folder) may be gone by the time the process exits
    };
    const args = [...o.command.args, ...o.launcher.acpArgs(o.ctx)];
    const key = o.providerKey ?? connectionKey(o.command, o.ctx.agentCfg ?? {});
    const provider = acpProviderId(o.agent, o.cwd, key, o.ctx.agentCfg?.isolatedHome);
    if (o.expectedReload && (o.expectedReload.sessionId !== o.externalSessionId || o.expectedReload.provider !== provider))
      throw new Error('Исходный провайдер ACP изменился. Автоматическая загрузка сессии остановлена.');
    const rootClientWrite = !!(o.clientFs && !o.readOnly && !o.ctx.acpRecovery && o.ctx.rootEditors?.length);
    const policy = JSON.stringify([o.policy, o.command.file, o.cwd, args, o.roots, !!o.ctx.session?.readOnly, o.ctx.session?.mcpInclude,
      rootClientWrite, o.ctx.rootEditors,
      o.ctx.session?.allowedTools, o.ctx.session?.workspaceFence && o.ctx.session?.plainRootId]);
    if (cur && !cur.dead) {
      if (cur.expiredPromptSession) throw new Error('ACP: исход предыдущего запроса неизвестен, требуется сверка');
      if (cur.policy === policy) return cur;
      if (cur.keepAlive?.() || cur.helperCalls || cur.rpc.pending()) throw new Error('ACP: изменение режима ожидает завершения фоновой работы');
      drop(o.sid);
    }
    await waitForRetired(o.sid);
    if (o.cancelled?.()) throw Object.assign(new Error('stopped'), { stopped: true });
    log(`\n=== ${new Date().toISOString()} ACP ${o.command.file} ${args.join(' ')}\n`);
    const errFile = path.join(path.dirname(o.logFile), 'acp.err.txt');
    const err = fs.openSync(errFile, 'a');
    let child;
    try {
      child = spawn(o.command.file, args, spawnOptions({ cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', err] }, { group: true }));
    } finally {
      fs.closeSync(err);
    }
    const c = { sid: o.sid, policy, provider, idleMs: o.idleMs, idleSince: 0, readOnly: !!o.readOnly, agent: o.agent ?? null, keepAlive: o.keepAlive ?? null, cwd: o.cwd, mcp: acpMcpServers(o.ctx.harnessMcp, { timeoutMs: o.ctx.mcpTimeoutMs }), child, held: new Map(), helpers: new Map(), loading: false, turn: null, dead: false, errFile, sessionId: null };
    conns.set(o.sid, c);
    const exited = new Promise((resolve) => {
      c.finishExit = (code, signal) => resolve({ code, signal });
      child.once('close', c.finishExit);
      child.once('error', (error) => { if (!child.pid) resolve({ error }); });
    });
    c.exited = exited;
    child.on('error', (e) => log(`[acp] ${e.message}\n`));
    child.stdin.on('error', (e) => c.rpc?.failAll(e));
    exited.then(({ code, signal }) => {
      c.dead = true;
      if (conns.get(o.sid) === c) {
        conns.delete(o.sid);
        onWarm(o.sid, false);
      }
      changed();
      log(`=== ACP process exited code=${code} signal=${signal}\n`);
      c.rpc.failAll(Object.assign(new Error(`Процесс ACP-агента завершился (код ${exitCodeText(code)}${signal ? `, ${signal}` : ''})`), { exited: true }));
      for (const resolve of c.held.values()) resolve({ outcome: { outcome: 'cancelled' } });
      c.held.clear();
    });
    const roots = () => c.turn?.roots || o.roots;
    const guard = (p, extraRoot) => {
      for (const base of extraRoot ? [extraRoot] : roots()) {
        try {
          return resolveInside(base, p).abs;
        } catch {}
      }
      throw Object.assign(new Error(`путь вне папки сессии и её дополнительных папок: ${p}`), { code: -32602 });
    };
    c.rpc = connect(child, {
      log,
      onNotify(method, params, withoutId) {
        if (c.dead || conns.get(o.sid) !== c) return;
        const offer = o.launcher.acpFollowup?.(method, params);
        if (offer !== undefined) {
          const followup = c.followup;
          const own = !!offer && withoutId && offer.sessionId === c.sessionId && !c.loading;
          const replay = own && c.followupIds?.has(offer.promptId);
          // Remember recognizable early or stale frames too: replay must not move one across the next answer.
          if (own) (c.followupIds ??= new Set()).add(offer.promptId);
          const rejected = !offer || !withoutId ? 'invalid frame'
            : offer.sessionId !== c.sessionId ? 'foreign session'
              : replay ? 'duplicate'
                : c.loading || !followup ? 'no completed prompt'
                  : performance.now() > followup.expiresAt ? 'expired prompt'
                    : followup.promptId && offer.promptId !== followup.promptId ? 'foreign prompt'
                      : followup.delivered ? 'duplicate' : null;
          if (rejected) {
            const reasons = c.followupDiagnostics ??= new Set();
            if (!reasons.has(rejected)) {
              reasons.add(rejected);
              log(`[acp] follow-up ignored: ${rejected}\n`);
            }
            return;
          }
          followup.delivered = true;
          // More output may already be buffered after this notification in the same stdout read.
          queueMicrotask(() => {
            if (c.dead || c.followup !== followup) return;
            try { followup.publish(offer); } catch { log('[acp] follow-up publish failed\n'); }
          });
          return;
        }
        if (method === 'session/requestCredentialsRefresh') {
          // GigaCode 26.11+ treats every --acp launch as «managed» (Desktop app, IDE plugin) and parks until the client
          // publishes its credentials (session/updateCredentials) — the harness has none: say so now, not after 120 s
          log('[acp] session/requestCredentialsRefresh: агент ждёт учётные данные от клиента\n');
          c.rpc.failAll(Object.assign(new Error(CREDENTIALS_WANTED), { credentials: true }));
          drop(o.sid);
          return;
        }
        if (method !== 'session/update') return;
        // The catalogue can arrive before session/new replies, or while the transcript replays.
        if (params.update?.sessionUpdate === 'available_commands_update') {
          if (!withoutId || c.dead || !params.sessionId || typeof params.sessionId !== 'string' ||
              c.sessionId && params.sessionId !== c.sessionId || c.loading && params.sessionId !== o.externalSessionId ||
              !Array.isArray(params.update.availableCommands)) return;
          c.commandList = { id: params.sessionId, entries: params.update.availableCommands.slice(0, 512)
            .filter(row => typeof row?.name === 'string' && row.name.length <= 160)
            .map(({ name, description }) => ({ name, description: typeof description === 'string' ? description.slice(0, 240) : undefined })) };
          return;
        }
        if (c.loading) return; // load replays the transcript we already have
        const helper = c.helpers.get(params.sessionId);
        if (helper) { // a hidden helper session (e.g. /models) on this warm process
          if (withoutId && params.update?.sessionUpdate === 'current_model_update') {
            helper.models = { ...helper.models, currentModelId: params.update.modelId };
          }
          if (params.update?.sessionUpdate === 'agent_message_chunk' && params.update.content?.type === 'text') helper.text += params.update.content.text;
          return;
        }
        if (!c.sessionId || params.sessionId !== c.sessionId || c.turn?.cancelling) return;
        if (c.expiredPromptSession === params.sessionId) return;
        if (params.update?._meta?.parentToolCallId != null) {
          // A child can reuse the parent's tool IDs. Keep its stream out of the
          // parent's permission, editor, MCP and verification bookkeeping.
          if (withoutId && c.turn) for (const event of acpEvents(params.update)) {
            if (c.turn.promptIdle?.progress(event)) c.turn.promptIdle.refresh();
            c.turn.emit(event, params.update);
          }
          return;
        }
        if (c.turn?.permissionTools && params.update && (c.turn.workspaceFence ||
            params.update._meta?.toolName === 'run_shell_command' || c.turn.permissionTools.has(params.update.toolCallId))) {
          observePermissionTool(c.turn.permissionTools, params.update);
        }
        if (c.turn?.editorWrites?.size && ['completed', 'failed'].includes(params.update?.status)) {
          for (const [file, grant] of c.turn.editorWrites) {
            if (grant.id === params.update.toolCallId) c.turn.editorWrites.delete(file);
          }
        }
        const events = acpEvents(params.update);
        // fitModel must compare the next prompt with the live session, not the initial catalogue.
        const model = events.find(event => event.type === 'init')?.model;
        if (withoutId && typeof model === 'string' && model.trim()) c.models = { ...c.models, currentModelId: model };
        // New output after end_turn closes this window; usage telemetry alone does not.
        const invalidatesFollowup = events.some((event) => ['text', 'thought', 'tool_call', 'tool_result', 'init', 'session'].includes(event.type));
        if (invalidatesFollowup) c.followup = null;
        if (!c.turn) {
          const shellSource = withoutId && process.platform === 'win32' && o.ctx.agentCfg?.launcher === 'gigacode'
            ? { parent: c.child, update: params.update } : null;
          onIdleEvents(o.sid, events, invalidatesFollowup, shellSource);
          return;
        }
        // Some providers attach their only sample to a non-message update.
        // Do not count such telemetry as another model step.
        if (params.update?.sessionUpdate !== 'agent_message_chunk' && params.update?._meta?.usage) {
          c.turn.fallbackUsage?.(usageFrom(params.update)[0]);
        }
        c.turn.observeToolUpdate?.(params.update);
        for (const ev of events) {
          const idle = c.turn.promptIdle;
          if (withoutId && idle?.progress(ev)) idle.refresh();
          c.turn.emit(ev, params.update);
        }
      },
      async onRequest(method, params) {
        if (c.dead || conns.get(o.sid) !== c || c.turn?.cancelling || c.expiredPromptSession ||
            (c.sessionId && params.sessionId && params.sessionId !== c.sessionId)) {
          throw Object.assign(new Error('ACP: запрос устарел'), { code: -32600 });
        }
        if (c.turn?.compressionOnly) {
          c.turn.compressionConflict = true;
          if (method === 'session/request_permission') return { outcome: { outcome: 'cancelled' } };
          throw Object.assign(new Error('ACP: выполняется только сжатие контекста'), { code: -32600 });
        }
        if (method === 'session/request_permission') {
          const confirmTool = c.turn?.observeToolPermission?.(params);
          const call = acpToolCall(params.toolCall);
          const questionTools = o.ctx.agentCfg?.questionTools;
          const wantsQuestion = asksQuestion(call, questionTools);
          if (wantsQuestion && o.ctx.autonomy?.() === 'no_questions') {
            c.turn?.emit({ type: 'note', text: 'Политика «Без вопросов»: техническое ожидание пользователя пропущено.' });
            return { outcome: { outcome: 'cancelled' } };
          }
          const source = delegationSource(call.name, params.toolCall?._meta?.provenance);
          if ((blocksNative?.(o.sid) ?? o.ctx.noBuiltinAgent) && (source === 'native' || source === 'ambiguous')) {
            c.turn?.emit({ type: 'delegation_blocked', reason: source === 'native' ? 'builtin_permission' : 'unverified_permission' });
            return { outcome: { outcome: 'cancelled' } };
          }
          const turn = c.turn;
          const id = params.toolCall?.toolCallId;
          const meta = params.toolCall?._meta;
          const native = !meta?.serverId && meta?.provenance !== 'mcp';
          const shell = native && (commandName(call.name) || params.toolCall?.kind === 'execute');
          if (shell || native && ROOT_EDITORS.includes(call.name)) {
            const check = turn ? turn.skipTestCommand : o.ctx.skipTestCommand;
            const command = call.input?.command ?? call.input?.cmd;
            const policyDenied = shell && changesExecutionPolicy(command);
            const change = shell ? archiveTarget(command) : null;
            const announced = shell && turn?.permissionTools?.get(id)?.command;
            const inconsistent = announced && announced !== command && (change != null || archiveTarget(announced) != null);
            const archiveDenied = inconsistent || change != null && (!change || !turn?.archiveAllowed?.(change, command, call.input, id));
            const tests = shell && !policyDenied && check?.(command, id) === true;
            const yielding = turn?.yielding || (id && turn?.beforeNativeCall(id));
            if (policyDenied || archiveDenied || tests || yielding) {
              // Refuse the entire invocation before either full-access path
              // can grant it. Never rewrite a command or approve a fragment.
              const event = policyDenied ? { type: 'workspace_denied', id, tool: call.name, policy: 'execution' }
                : { type: 'tool_skipped', id, name: call.name, input: call.input, tests,
                  ...(archiveDenied && { policy: 'archive' }) };
              if (turn) {
                if (id) turn.permissionTools?.set(id, null);
                turn.emit(event);
              } else onIdleEvents(o.sid, [event], true);
              const options = Array.isArray(params.options) ? params.options : [];
              const reject = options.find(opt => opt?.kind === 'reject_once' && typeof opt.optionId === 'string' && opt.optionId);
              if (!yielding && reject && options.filter(opt => opt?.optionId === reject.optionId).length === 1) {
                return { outcome: { outcome: 'selected', optionId: reject.optionId } };
              }
              return { outcome: { outcome: 'cancelled' } };
            }
          }
          if (turn?.yielding) return { outcome: { outcome: 'cancelled' } };
          if ((c.turn?.workspaceFence ?? o.ctx.session?.workspaceFence) && !c.readOnly &&
              !(wantsQuestion && workspaceQuestion(params.toolCall, call, questionTools))) {
            const toolCall = params.toolCall;
            const turn = c.turn;
            const meta = toolCall?._meta;
            const external = toolCall && externalPermissionTool(turn?.permissionTools, toolCall);
            const deny = () => {
              const tool = external?.name ?? (typeof meta?.toolName === 'string' && /^[\w.-]{1,256}$/.test(meta.toolName) ? meta.toolName : 'tool');
              if (turn && turn === c.turn && !turn.cancelling && !c.dead) {
                turn.emit({ type: 'workspace_denied', id: toolCall?.toolCallId, tool, external: !!external });
              }
              return { outcome: { outcome: 'cancelled' } };
            };
            if (wantsQuestion) return deny();
            if (external || meta?.toolName === 'run_shell_command' || ROOT_EDITORS.includes(meta?.toolName)) {
              const options = Array.isArray(params.options) ? params.options.filter(o => typeof o?.optionId === 'string' && o.optionId) : [];
              const once = approvalOption(options);
              if (!once || options.filter(o => o.optionId === once.optionId).length !== 1) return deny();
              if (external) {
                const permission = () => {
                  if (params.sessionId !== c.sessionId || externalPermissionTool(turn.permissionTools, toolCall)?.name !== external.name) return null;
                  try { return turn.externalMcpPermission?.(external.server, external.name); } catch { return null; }
                };
                const mode = permission();
                if (mode === 'auto') {
                  turn.emit({ type: 'permission_auto', toolId: toolCall.toolCallId, tool: external.name, why: 'Разрешённый внешний MCP' });
                  return { outcome: { outcome: 'selected', optionId: once.optionId } };
                }
                if (mode !== 'ask') return deny();
                return holdPermission(c, toolCall, external.name, toolCall.rawInput,
                  options.filter(o => o === once || o.kind === 'reject_once' || !o.kind && rejected(o)),
                  params.sessionId, () => ['auto', 'ask'].includes(permission()));
              }
              const id = toolCall.toolCallId;
              const observed = turn?.permissionTools?.get(id);
              if (ROOT_EDITORS.includes(meta?.toolName)) {
                if (!observed?.editor || observed.editor !== meta.toolName || typeof id !== 'string' ||
                    params.sessionId !== c.sessionId || once.kind !== 'allow_once' || meta.serverId !== undefined ||
                    (meta.provenance === undefined ? !observed.builtin : meta.provenance !== 'builtin')) return deny();
                const raw = toolCall.rawInput;
                const files = turn.editorPaths(observed.editor, raw);
                if (!files || (observed.input && !isDeepStrictEqual(observed.input, raw)) ||
                    (rootClientWrite && observed.editor === 'write_file' && typeof raw.content !== 'string')) return deny();
                turn.permissionTools.set(id, null);
                if (rootClientWrite) for (const file of files) {
                  turn.editorWrites.set(file, { id, editor: observed.editor, input: raw });
                }
                turn.emit({ type: 'permission_auto', toolId: id, tool: observed.editor, why: 'Полный доступ в общей папке' });
                return { outcome: { outcome: 'selected', optionId: once.optionId } };
              }
              const command = toolCall.rawInput?.command;
              if (!observed?.shell || typeof id !== 'string' || params.sessionId !== c.sessionId ||
                  meta.serverId !== undefined || (meta.provenance === undefined ? !observed.builtin : meta.provenance !== 'builtin') ||
                  typeof command !== 'string' || !command.trim() || (observed.command !== undefined && observed.command !== command)) return deny();
              if (once.kind !== 'allow_once' || !turn.rootShellAllowed()) return deny();
              turn.permissionTools.set(id, null);
              // GigaCode may announce an empty card and supply the actual
              // command and background flag only with the permission request.
              confirmTool?.();
              turn.emit({ type: 'tool_input', id, name: meta.toolName, input: toolCall.rawInput, approvedShell: true });
              turn.emit({ type: 'permission_auto', toolId: id, tool: meta.toolName, why: 'Полный доступ в общей папке' });
              return { outcome: { outcome: 'selected', optionId: once.optionId } };
            }
            if ((meta?.serverId && meta.serverId !== 'harness') || /^mcp__(?!harness__)/.test(meta?.toolName)) return deny();
            const name = call.name?.replace(/^mcp__harness__/, '');
            const approved = c.turn && o.ctx.workspaceToolAllowed?.(name) &&
              autoApprove({ ...params, toolCall: { ...toolCall, fullAccess: false } });
            if (approved) {
              confirmTool?.();
              return { outcome: { outcome: 'selected', optionId: approved.optionId } };
            }
            const readPath = call.input?.path ?? call.input?.file_path;
            const extraReadRoot = turn?.extraReadRoot(readPath);
            const safe = turn && native && !shell && toolCall?._meta?.toolName === call.name && toolCall.rawInput === call.input &&
              (!o.ctx.assertPlainRead || await o.ctx.assertPlainRead(call.input?.path ?? call.input?.file_path)
                .then(() => c.turn === turn && !turn.cancelling && !c.dead, () => false)) &&
              safeNativeRead(turn.scratchRoot(readPath) ?? o.ctx.sentReadRoot?.(readPath) ?? extraReadRoot ?? o.cwd, call);
            const autoRead = o.ctx.session.workspaceAuto || extraReadRoot && turn.extraReadAuto;
            if (!safe || o.ctx.autonomy?.() === 'no_questions' && !autoRead) {
              return deny();
            }
            if (autoRead) {
              const option = approvalOption(params.options);
              if (option) {
                c.turn.emit({ type: 'permission_auto', toolId: toolCall.toolCallId, tool: call.name, why: 'Точный путь чтения в назначенном дереве' });
                return { outcome: { outcome: 'selected', optionId: option.optionId } };
              }
            }
            params = { ...params, options: params.options?.filter((option) => option.kind !== 'allow_always') };
          }
          if (c.readOnly || o.ctx.session?.investigationOnly || o.ctx.session?.sddParticipant || o.ctx.session?.workflow?.intent === 'draft-sdd' ||
            (o.ctx.session?.workflow?.harness && (o.ctx.session.atRoot || o.ctx.session.role === 'coordinator'))) {
            const read = c.turn && autoApprove({ ...params, questionTools, toolCall: { ...params.toolCall, fullAccess: false }, recoveryOnly: c.readOnly || o.ctx.session?.investigationOnly });
            if (read) confirmTool?.();
            return read ? { outcome: { outcome: 'selected', optionId: read.optionId } } : { outcome: { outcome: 'cancelled' } };
          }
          if (!c.turn) {
            // its own turn (woken by the CLI): «Полный доступ» answers as in any turn; otherwise nobody can answer it now
            const yes = idleFullAccess(o.sid) && autoApprove({ ...params, questionTools, toolCall: { ...params.toolCall, fullAccess: true } });
            return yes ? { outcome: { outcome: 'selected', optionId: yes.optionId } } : { outcome: { outcome: 'cancelled' } };
          }
          // the ToolCall wrapper announces {} and carries the real arguments only here: the card may still be pending
          if (params.toolCall?.toolCallId && call.input != null) c.turn.emit({ type: 'tool_input', id: params.toolCall.toolCallId, input: call.input, name: call.name });
          const yes = autoApprove({ ...params, questionTools, toolCall: { ...params.toolCall, fullAccess: !!c.turn.fullAccess && idleFullAccess(o.sid) } });
          if (yes) {
            confirmTool?.();
            c.turn.emit({ type: 'permission_auto', toolId: params.toolCall?.toolCallId, tool: call.name, input: call.input, why: yes.why });
            return { outcome: { outcome: 'selected', optionId: yes.optionId } };
          }
          const decision = await holdPermission(c, params.toolCall, call.name, call.input, params.options || [], params.sessionId);
          if (confirmTool && turn && turn === c.turn && !turn.cancelling && decision.outcome?.outcome === 'selected') {
            const options = (params.options ?? []).filter(option => option.optionId === decision.outcome.optionId);
            if (options.length === 1 && ['allow_once', 'allow_always'].includes(options[0].kind)) confirmTool();
          }
          return decision;
        }
        if (method === 'fs/read_text_file') {
          if (o.ctx.assertPlainRead) {
            const turn = c.turn;
            await o.ctx.assertPlainRead(params.path);
            if (!turn || turn !== c.turn || turn.cancelling || c.dead) throw Object.assign(new Error('ACP: запрос устарел'), { code: -32600 });
          }
          const text = o.ctx.session?.workspaceFence
            ? readWorkspaceText(c.turn?.scratchRoot(params.path) ?? o.ctx.sentReadRoot?.(params.path) ?? c.turn?.extraReadRoot(params.path) ?? o.cwd, params.path)
            : fs.readFileSync(guard(params.path), 'utf8');
          if (!params.line && !params.limit) return { content: text };
          const lines = text.split('\n');
          const from = Math.max((params.line || 1) - 1, 0);
          return { content: lines.slice(from, params.limit ? from + params.limit : undefined).join('\n') };
        }
        if (method === 'fs/write_text_file') {
          try {
            if (c.readOnly) throw Object.assign(new Error('ACP: восстановление разрешает только чтение'), { code: -32600 });
            const scratch = rootClientWrite && c.turn?.scratchRoot(params.path);
            const file = guard(params.path, scratch || (rootClientWrite && c.turn?.extraReadRoot(params.path)));
            if (o.ctx.session?.workspaceFence) {
              const turn = c.turn;
              const grant = rootClientWrite && turn?.editorWrites?.get(file);
              if (!grant || params.sessionId !== c.sessionId || !turn.editorPaths(grant.editor, grant.input)?.includes(file) ||
                  typeof params.content !== 'string' || (grant.editor === 'write_file' && grant.input.content !== params.content)) {
                throw Object.assign(new Error('Запись выполняется через workspace_ops в допущенных путях'), { code: -32602 });
              }
              turn.editorWrites.delete(file);
            } else if (o.ctx.session?.readOnly) throw Object.assign(new Error('Роль допускает только чтение исходников'), { code: -32602 });
            c.turn?.markSideEffect();
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const content = String(params.content ?? '');
            fs.writeFileSync(file, content);
            if (!scratch) onFileWritten?.(o.sid, file, content);
            return null;
          } catch (error) {
            if (c.turn) c.turn.compressionConflict = true;
            throw error;
          }
        }
        throw Object.assign(new Error(`harness не поддерживает метод ${method}`), { code: -32601 });
      },
    });
    try {
      const initializingAt = performance.now();
      const init = await Promise.race([
        // files stay the agent's own business by default: with the harness as its file system, GigaCode's «read before
        // edit» guard never saw the reads and refused every edit (agents.<id>.acpClientFs: true brings it back)
        patientRequest(c.rpc, 'initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: !!o.clientFs, writeTextFile: rootClientWrite || (!!o.clientFs && !o.ctx.session?.workspaceFence && !o.ctx.session?.readOnly && o.ctx.session?.workflow?.intent !== 'draft-sdd') }, terminal: false } }, { idleMs: o.initTimeoutMs || ACP_INIT_TIMEOUT_MS, errFile }),
        exited.then(({ code }) => { throw new Error(`ACP-агент завершился при запуске (код ${exitCodeText(code)})`); }),
      ]);
      if (o.startup) o.startup.initializeMs = Math.round(performance.now() - initializingAt);
      const sessionStartedAt = performance.now();
      const mcpServers = acpMcpServers(o.ctx.harnessMcp, { timeoutMs: o.ctx.mcpTimeoutMs });
      c.note = null;
      c.supportsLoad = init?.agentCapabilities?.loadSession === true;
      if (o.expectedReload && !c.supportsLoad) throw new Error('Провайдер ACP больше не поддерживает загрузку исходной сессии.');
      if (o.externalSessionId && c.supportsLoad) {
        c.loading = true;
        try {
          // a load right after «extension store busy» failed with «Internal error» once and worked a moment later
          for (let n = 1; ; n++) {
            try {
              const observe = o.observeModels?.('load');
              const loaded = await c.rpc.request('session/load', { sessionId: o.externalSessionId, cwd: o.cwd, mcpServers }, o.initTimeoutMs || ACP_INIT_TIMEOUT_MS);
              if (o.expectedReload && loaded?.sessionId != null && loaded.sessionId !== o.externalSessionId)
                throw new Error('Провайдер ACP вернул другой идентификатор сессии.');
              c.models = acpSessionModels(loaded);
              observe?.(c.models);
              c.sessionId = o.externalSessionId;
              break;
            } catch (e) {
              if (c.dead || e.rpcTimedOut || o.cancelled?.() || n >= LOAD_ATTEMPTS || acpFailureDisposition({ startFailure: e.rpcFailure })) throw e;
              await new Promise((r) => setTimeout(r, LOAD_RETRY_MS));
            }
          }
        } catch (e) {
          if (c.dead || e.rpcTimedOut || o.cancelled?.() || acpFailureDisposition({ startFailure: e.rpcFailure })) throw e;
          if (o.expectedReload) throw new Error('Не удалось восстановить исходную ACP-сессию: ' + e.message);
          c.note = `ACP: не удалось загрузить сессию агента (${e.message}) — начата новая; харнесс передал ей правила и краткую запись этого чата.`;
          c.lostContext = true;
        } finally {
          c.loading = false;
        }
      } else if (o.externalSessionId) {
        c.note = 'ACP: агент не умеет загружать сессии — начата новая; харнесс передал ей правила и краткую запись этого чата.';
        c.lostContext = true;
      }
      // session/new can be long (the agent cold-starts the MCP servers); the child dying is the only other outcome
      if (!c.sessionId) {
        const observe = o.observeModels?.('new');
        const created = await Promise.race([
          patientRequest(c.rpc, 'session/new', { cwd: o.cwd, mcpServers }, { idleMs: o.initTimeoutMs || ACP_INIT_TIMEOUT_MS, errFile }),
          exited.then(({ code }) => { throw new Error(`ACP-агент завершился при создании сессии (код ${exitCodeText(code)})`); }),
        ]);
        c.sessionId = created.sessionId;
        c.models = acpSessionModels(created);
        observe?.(c.models);
      }
      if (o.startup) o.startup.sessionMs = Math.round(performance.now() - sessionStartedAt);
      onWarm(o.sid, true);
    } catch (e) {
      if (conns.get(o.sid) === c) drop(o.sid);
      // The pipe can close before initialize observes the original spawn error.
      if (!child.pid) {
        const { error } = await exited;
        const denied = launchAccessError(error);
        if (denied) throw denied;
        if (error?.code === 'ENOENT' && fs.existsSync(o.cwd)) {
          throw Object.assign(error, { errorCode: 'AGENT_EXECUTABLE_NOT_FOUND' });
        }
      }
      const tail = readTail(errFile);
      // the default plain-ACP switch is gone in this CLI: once more with --acp (remembered for the agent)
      if (!o.flagRetried && args.includes('--experimental-acp') && FLAG_REFUSED.test(tail)) {
        flagFallback.set(o.agent, '--acp');
        log('[acp] --experimental-acp не принят — запуск с --acp\n');
        return ensure({ ...o, flagRetried: true });
      }
      throw Object.assign(e, { stderrTail: tail });
    }
    return c;
  }

  const conflict = (message) => Object.assign(new Error(message), { action: 'pick-model' });

  // GigaCode's legacy set_model can change the user's default. Once a session
  // advertises a model select, use it exclusively, including for helpers.
  async function switchSessionModel(c, modelId, timeoutMs, ids) {
    const { rpc, sessionId, models } = c;
    if (!models?.optionIds) {
      await rpc.request('session/set_model', { sessionId, modelId }, timeoutMs);
      // Older agents may send a current_model_update before the empty acknowledgement.
      if (c.models !== models && catalogueHit(ids, c.models.currentModelId) !== modelId) {
        throw conflict(`Вместо «${modelId}» агент сообщил «${c.models.currentModelId}». Выберите модель для отправки.`);
      }
      c.models = { ...models, currentModelId: modelId };
      return;
    }
    if (!models.optionIds.includes(modelId)) throw new Error('В списке выбора этой сессии нет требуемой модели.');
    const result = await rpc.request('session/set_config_option', { sessionId, configId: 'model', value: modelId }, timeoutMs);
    const option = acpModelOption(result?.configOptions);
    if (option?.current !== modelId || c.models !== models && c.models?.currentModelId !== modelId) {
      throw new Error('Ответ ACP не подтвердил выбор модели в этой сессии.');
    }
    c.models = { ...models, currentModelId: modelId, optionIds: option.ids };
  }

  /** Resolve the requested model against the freshest catalogue before sending a prompt. */
  async function fitModel(o, c) {
    let wanted = o.ctx.acpWantedModel ?? null;
    const models = c.models;
    const observed = acpModelCatalogue(models);
    const latest = o.knownModels?.();
    const ids = latest?.size ? latest : new Set(observed?.models.map(m => m.id) ?? models?.optionIds ?? []);
    const current = models?.currentModelId ?? null;
    const switchFailure = (id, error) => conflict(`ACP не подтвердил переключение на «${id}» (${error.message}). Выберите модель для отправки.`);
    if (models?.optionIds && (!models.optionIds.length || !current && !wanted && !o.ctx.acpModelChoices)) {
      throw conflict('ACP не подтвердил текущую модель. Обновите каталог и выберите модель.');
    }
    const setModel = async (id) => {
      const deadline = Date.now() + (o.initTimeoutMs / 4 || 30000);
      for (const delay of [0, 100, 400]) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        if (o.cancelled?.()) throw Object.assign(new Error('stopped'), { stopped: true });
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw conflict('Истёк срок переключения модели');
        try {
          return await switchSessionModel(c, id, remaining, ids);
        } catch (error) {
          const failure = error.rpcFailure;
          if (delay === 400 || failure?.method !== 'session/set_model' || failure.sessionId !== c.sessionId ||
              !/\b(?:EPERM|EBUSY|ERROR_SHARING_VIOLATION)\b/i.test(error.message) ||
              !/[\\/]\.gigacode[\\/]settings\.json\.tmp\b/i.test(error.message)) throw error;
        }
      }
    };
    if (o.ctx.acpModelChoices) {
      // session/new can be older than a later catalogue refresh on a warm
      // connection. A different model still requires a confirmed switch.
      const offered = [...ids];
      const choices = [...new Set(o.ctx.acpModelChoices.map(id => catalogueHit(offered, id) ??
        (!offered.length && catalogueHit([current].filter(Boolean), id))).filter(Boolean))];
      for (const id of choices) {
        if (o.cancelled?.()) throw Object.assign(new Error('stopped'), { stopped: true });
        if (c.models?.currentModelId !== id) {
          const before = c.models;
          try {
            await setModel(id);
          } catch (error) {
            if (error.action === 'pick-model') throw error;
            const failure = error.rpcFailure;
            // Only a definitive rejection before switching permits another
            // configured choice. Timeouts and missing echoes must hold the queue.
            const rejected = models?.optionIds
              ? failure?.method === 'session/set_config_option' && failure.code === -32602 && !failure.httpStatus &&
                failure.sessionId === c.sessionId && c.models === before
              : failure?.method === 'session/set_model' && ![401, 403, 429].includes(failure.httpStatus ?? failure.code);
            c.models = { ...models, currentModelId: null };
            c.fittedModel = null;
            o.onEvent({ type: 'model_unconfirmed' });
            if (rejected && /(?:model|модел).*(?:unavailable|not found|not present|недоступ)/i.test(error.message)) continue;
            if (models?.optionIds) throw switchFailure(id, error);
            throw error;
          }
        }
        c.fittedModel = id;
        if (!catalogueHit([id], wanted)) o.onEvent({ type: 'model_fallback', model: id,
          reason: wanted ? `ACP не подтвердил доступность ${wanted}` : 'Выбран вариант из разрешённого уровня по свежему каталогу ACP' });
        return;
      }
      throw conflict('GigaCode не подтвердил ни одну из разрешённых для этой попытки моделей.');
    }
    if (!wanted && ids.size && current && !catalogueHit(ids, current)) {
      wanted = catalogueHit(ids, o.defaultModel?.());
      if (!wanted && o.ctx.agentCfg.launcher === 'gigacode') {
        throw conflict('Текущая модель недоступна, а GigaCode не подтвердил модель по умолчанию. Выберите доступную модель.');
      }
    }
    if (!wanted) return;
    const hit = catalogueHit(ids, wanted);
    if (!hit) {
      if (o.ctx.requireModel && (ids.size || !catalogueHit([current], wanted))) throw conflict(ids.size
        ? `Модели «${wanted}» нет в актуальном каталоге. Выберите доступную модель.`
        : `GigaCode не подтвердил модель «${wanted}». Обновите каталог или выберите модель по умолчанию.`);
      if (!ids.size || c.fittedModel === wanted) return;
      c.fittedModel = wanted;
      o.onEvent({ type: 'note', text: `⚠ Модели «${wanted}» нет в каталоге сервера — ход идёт с моделью по умолчанию` });
      return;
    }
    if (hit !== current) {
      try {
        await setModel(hit);
        // the switch is real, so the bar may say so (a silent agent would otherwise keep the old name)
        o.onEvent({ type: 'init', model: hit });
      } catch (e) {
        if (e.action === 'pick-model') throw e;
        c.models = { ...models, currentModelId: null };
        c.fittedModel = null;
        o.onEvent({ type: 'model_unconfirmed' });
        if (o.ctx.requireModel || models?.optionIds) throw switchFailure(hit, e);
        o.onEvent({ type: 'note', text: `⚠ Не удалось подтвердить переключение на «${hit}». Фактическая модель неизвестна.` });
        return;
      }
    }
    c.fittedModel = current === hit ? wanted : hit;
  }

  /** One prompt as a turn, with the same handle shape as runner.runTurn. */
  function turn(o) {
    const previous = conns.get(o.sid);
    const res = { code: null, signal: null, sawResult: false, timedOut: false, stopped: false, detached: false, error: null, stderrTail: '', eventCount: 0, priorOutput: false };
    let c = null;
    let stop = false;
    let prompting = false;
    let workspaceDenied = false;
    let answered = false;
    let stderrStart = 0;
    let cancelTimer;
    let compressionController;
    const connectionController = new AbortController();
    const tools = o.compressionRetry || o.inspectOnDisconnect ? compressionTools() : null;
    const planDiscovery = o.ctx.agentCfg?.launcher === 'gigacode' && gigaPlanDiscovery();
    let settle;
    const usage = o.tokenUsage ?? turnTokenUsage();
    const inspections = new Set();
    const nativeShells = o.ctx.agentCfg?.launcher === 'gigacode' && process.platform === 'win32' ? new Map() : null;
    const wrappedCheckIns = o.ctx.agentCfg?.launcher === 'gigacode' ? gigaCheckInBindings() : null;
    const done = new Promise((resolve) => { settle = resolve; });
    const emit = (ev) => {
      res.eventCount++;
      try {
        o.onEvent(ev);
      } catch {}
    };
    (async () => {
      try {
        const connect = () => ensure({ ...o, cancelled: () => stop || connectionController.signal.aborted });
        c = o.reconnect ? await connectAcp(connect, { ...o.reconnect, signal: connectionController.signal }) : await connect();
        if (c.turn) {
          c = null;
          throw new Error('В текущей ACP-сессии ещё выполняется запрос');
        }
        c.idleSince = 0;
        c.followup = null;
        stderrStart = Math.max(0, sizeOf(c.errFile));
        c.turn = {
          workspaceFence: !!o.ctx.session?.workspaceFence,
          permissionTools: new Map(),
          extraReadAuto: o.ctx.session?.atRoot && ['auto', 'auto-full', 'auto-edit'].includes(o.ctx.session?.delegatedApprovalMode),
          extraReadRoot(input) {
            if (!prompting || stop || this.cancelling || o.readOnly || o.ctx.acpRecovery) return null;
            try { return o.ctx.extraReadRoot?.(input) ?? null; } catch { return null; }
          },
          editorWrites: o.clientFs && o.ctx.rootEditors?.length ? new Map() : null,
          scratchRoot(input) {
            if (!prompting || stop || this.cancelling || o.readOnly || o.ctx.acpRecovery) return null;
            return o.ctx.scratchRoot?.(input) ?? null;
          },
          editorPaths(name, input) {
            if (!prompting || stop || this.cancelling || o.readOnly || o.ctx.acpRecovery || !o.ctx.rootEditors?.includes(name)) return null;
            try {
              const files = editorTargets(name, input).map(file =>
                nativeWritePath(this.scratchRoot(file) ?? this.extraReadRoot(file) ?? o.cwd, file));
              return files.length && o.ctx.rootEditorAllowed?.(name, files) === true ? files : null;
            } catch { return null; }
          },
          rootShellAllowed() {
            if (!prompting || stop || o.readOnly || o.ctx.acpRecovery || o.ctx.rootShell !== true) return false;
            try { return rootShellAllowed(o.ctx.session, o.ctx.agentCfg) && o.ctx.rootShellAllowed?.() === true; }
            catch { return false; }
          },
          skipTestCommand: (command, id) => !stop && o.ctx.skipTestCommand?.(command, id) === true,
          archiveAllowed: (change, command, input, id) => prompting && !stop && !o.readOnly && !o.ctx.acpRecovery &&
            o.ctx.archiveAllowed?.(change, command, input, id) === true,
          beforeNativeCall: id => prompting && !stop && o.ctx.beforeNativeCall?.(id) === true,
          externalMcpPermission: (server, name) => prompting && !stop && !o.readOnly && !o.ctx.acpRecovery && o.ctx.externalMcpPermission?.(server, name),
          rejectPermission() { res.permissionRejected = true; },
          fallbackUsage(sample) {
            if (prompting && usage.observeFallback(sample)) o.onUsagePreview?.();
          },
          observeToolUpdate(update) {
            if (!['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) return;
            if (this.compressionOnly) this.compressionConflict = true;
            if (prompting) tools?.observeUpdate(update);
            if (prompting && planDiscovery) res.deferredPlanId = planDiscovery(update);
            if (nativeShells && prompting && !this.compressionOnly) gigaShellInput(nativeShells, update);
            if (prompting && !this.compressionOnly) wrappedCheckIns?.observe(update);
          },
          observeToolPermission(params) {
            if (prompting) tools?.observePermission(params.toolCall);
            if (prompting && planDiscovery) res.deferredPlanId = planDiscovery(null);
            if (!prompting || stop) return;
            const checkIn = wrappedCheckIns?.permission(params, c.sessionId);
            if (checkIn) return () => this.emit(checkIn);
            if (nativeShells) return gigaShellPermission(nativeShells, params, c.sessionId);
          },
          emit(ev, update) {
            if (ev.parentToolId) return emit(ev);
            if (ev.type === 'tool_identity') return o.onEvent(ev); // not progress or a new operation
            if (this.compressionOnly) {
              if (ev.type === 'text') {
                this.compressionText = ((this.compressionText || '') + ev.text).slice(0, 2048);
                return;
              }
              if (['tool_call', 'tool_input', 'tool_progress', 'tool_result', 'permission_auto'].includes(ev.type)) this.compressionConflict = true;
            }
            if (ev.type === 'workspace_denied') workspaceDenied = true;
            if (ev.type === 'tool_skipped' && ev.tests) res.testSkipped = true;
            if (ev.type === 'tool_call') res.testSkipped = false;
            if (prompting) {
              if (ev.type === 'tool_call' || ev.type === 'tool_input') {
                if (ev.name === 'mcp__harness__inspect_context' ||
                    ev.name === 'inspect_context' && update?._meta?.serverId === 'harness' && update._meta.provenance === 'mcp') {
                  seenPayload(inspections, ev.id);
                } else if (ev.name && ev.name !== 'tool') inspections.delete(ev.id);
              }
              const inspect = ev.type === 'tool_result' && inspections.delete(ev.id);
              if (ev.type === 'tool_result' && nativeShells?.get(ev.id)?.settled && !ev.isError && !ev.unconfirmed) {
                ev = { ...ev, nativeShell: nativeShells.get(ev.id) };
              }
              // Measure only text we actually saw on this ACP transport. The
              // provider's private context and token accounting are separate.
              if (ev.type === 'tool_result' && typeof ev.output === 'string') {
                const bytes = Buffer.byteLength(ev.output);
                res.payload.toolBytes += bytes;
                res.payload.largestToolBytes = Math.max(res.payload.largestToolBytes, bytes);
                if (bytes >= 4096) {
                  const recent = c.recentOutputs ??= new Set();
                  const key = createHash('sha256').update(ev.output).digest('hex');
                  if (seenPayload(recent, key)) res.payload.repeatedToolBytes += bytes;
                }
                if (inspect) measureInspectContext(c, ev, res.payload, bytes);
              }
              tools?.observe(ev, update);
              usage.observe(ev);
              if (!res.promptActivity) o.onPromptActivity?.();
              res.promptActivity = true;
              if (ev.type === 'text' && typeof ev.text === 'string' && ev.text.trim()) answered = true;
              if (ev.type === 'tool_call' || ev.type === 'permission_auto') res.sideEffectPossible = true;
            }
            emit(ev);
          },
          markSideEffect: () => { res.sideEffectPossible = true; res.untrackedSideEffect = true; },
          roots: o.roots, fullAccess: !!o.fullAccess,
        };
        // Check the configured candidates against the session's catalogue before sending the prompt.
        await fitModel({ ...o, cancelled: () => stop || o.cancelled?.() }, c);
        if (c.sessionId) emit({ type: 'session', id: c.sessionId });
        // what this session really runs: only the agent knows (its catalogue, else its current-model event). A guess from
        // the settings would be a lie the moment the agent picks another model — the chat then says «по умолчанию».
        if (typeof c.models?.currentModelId === 'string' && c.models.currentModelId) emit({ type: 'init', model: c.models.currentModelId });
        if (c.note) {
          emit({ type: 'note', text: c.note });
          c.note = null;
        }
        if (stop) throw Object.assign(new Error('stopped'), { stopped: true });
        // a new session in place of one that would not load: the recap goes with this prompt (a slash command stays first)
        // ensure() can replace a warm process even when session/load returns the same ID.
        const reused = c === previous && c.sessionId === o.externalSessionId && !c.lostContext;
        let text = !reused && o.restoreHints ? o.restoreHints() : o.prompt;
        const recap = c.lostContext && o.recap ? o.recap() : '';
        c.lostContext = false;
        if (recap) text = text.startsWith('/') ? `${text}\n\n${recap}` : `${recap}\n\n${text}`;
        o.beforePrompt?.(c.sessionId);
        prompting = true;
        res.promptSent = true;
        res.selectedModel = c.models?.currentModelId ?? null;
        res.sessionId = c.sessionId;
        res.payload = { promptBytes: 0, toolBytes: 0, largestToolBytes: 0, repeatedToolBytes: 0 };
        const onPromptResult = (result) => {
          if (result?.stopReason !== 'end_turn' || stop || c.dead || c.turn?.yielding || !o.launcher.acpFollowup) return;
          if (!o.onFollowup || !answered || c.held.size) return;
          c.followup = { publish: o.onFollowup, promptId: o.launcher.acpFollowupPromptId?.(result),
            expiresAt: performance.now() + FOLLOWUP_WINDOW_MS, delivered: false };
        };
        let lastPromptUsage;
        const ask = async (text, control = false) => {
          if (res.payload.promptBytes) usage.nextPrompt(lastPromptUsage);
          inspections.clear();
          lastPromptUsage = undefined;
          const prompt = [{ type: 'text', text }];
          if (!control && !res.payload.promptBytes && o.recoveryReference) {
            prompt.push({ type: 'text', text: o.recoveryReference });
            res.payload.promptBytes += Buffer.byteLength(o.recoveryReference);
          }
          res.payload.promptBytes += Buffer.byteLength(text);
          const compress = o.ctx.agentCfg?.compressCommand ?? o.launcher.defaults?.compressCommand ?? o.launcher.acpCompression?.command;
          const context = o.launcher.defaults?.contextCommand;
          const maintenance = control || o.ctx.acpRecovery || o.compressionRetry?.manual ||
            [compress, context, o.launcher.defaults?.contextDetailCommand].includes(text.trim());
          const turn = c.turn;
          const idle = maintenance ? undefined : { progress: promptProgress(c.promptToolIds ??= new Set(), c.sessionId) };
          turn.promptIdle = idle;
          try {
            const result = await c.rpc.request('session/prompt', { sessionId: c.sessionId, prompt },
              control ? 120000 : undefined, control ? undefined : onPromptResult, idle);
            if (result?.usage) lastPromptUsage = { ...result.usage, cacheRead: acpCacheRead(result.usage) };
            return result;
          } finally {
            turn.promptIdle = undefined;
          }
        };
        let r;
        try {
          r = await ask(text);
        } catch (error) {
          const policy = o.compressionRetry;
          const codec = o.launcher.acpCompression;
          if (!policy || !codec || stop || !res.sessionId || error.promptIdleTimeout) throw error;
          const blocker = () => {
            if (stop || c.dead || conns.get(o.sid) !== c || c.sessionId !== res.sessionId || !c.turn ||
                c.turn.cancelling || c.turn.yielding) return 'session_changed';
            if (workspaceDenied || res.permissionRejected || c.held.size) return 'permission';
            if (c.turn.compressionConflict || c.rpc.uncertain() || c.rpc.pending()) return 'unsettled_request';
            return tools.blocker() || (policy.current(res.sessionId) ? null : 'session_busy');
          };
          const available = () => !blocker();
          const controller = new AbortController();
          let checkpoint;
          compressionController = controller;
          try {
            r = await retryCompression(error, {
              codec, manual: policy.manual, sessionId: res.sessionId, available, blocker, signal: controller.signal,
              progress: (value) => {
                if (c.turn) c.turn.compressionOnly = value.state === 'running';
                // A failed tool must never be replayed. A separate read-only inspection
                // is possible only once every announced operation has settled.
                if (!policy.manual && value.state === 'failed' && value.reason === 'interrupted' &&
                    value.blocker === 'tool_failed' && !value.httpStatus && tools.settledFailure()) {
                  res.compressionInspection = true;
                }
                policy.progress(value);
              },
              compress: async () => {
                c.turn.compressionText = '';
                const result = await ask(codec.command, true);
                return { result, text: c.turn.compressionText };
              },
            });
          } catch (failure) {
            if (!failure.contextExhausted || !available() || !policy.shouldContinue() || o.readOnly) throw failure;
            checkpoint = policy.checkpoint?.();
            if (!checkpoint) throw failure;
            // Keep the worker process, access policy, selected model and delivery.
            // A new provider context must be distinct and cannot consume newer input.
            c.turn.compressionOnly = true;
            policy.replaceContext('preparing');
            try {
              const created = await c.rpc.request('session/new', { cwd: c.cwd, mcpServers: c.mcp }, o.initTimeoutMs || ACP_INIT_TIMEOUT_MS);
              const fresh = created?.sessionId;
              if (!available() || !policy.shouldContinue() || typeof fresh !== 'string' || !fresh.trim() ||
                  fresh === c.sessionId || c.helpers.has(fresh) || !policy.acceptsSession(fresh)) throw failure;
              const candidate = { ...c, sessionId: fresh, models: acpSessionModels(created) };
              await fitModel({ ...o, cancelled: () => stop || o.cancelled?.() }, candidate);
              if (!available() || !policy.shouldContinue() || !policy.acceptsSession(fresh) ||
                  res.selectedModel && candidate.models?.currentModelId !== res.selectedModel) throw failure;
              c.sessionId = res.sessionId = fresh;
              c.models = candidate.models;
              c.followup = null;
              emit({ type: 'session', id: fresh });
              o.beforePrompt?.(fresh);
              policy.replaceContext('ready');
            } catch {
              policy.replaceContext('failed');
              throw failure;
            }
          } finally {
            compressionController = null;
            if (c.turn) c.turn.compressionOnly = false;
          }
          if (checkpoint && (!available() || !policy.shouldContinue())) throw error;
          if (!policy.manual && available() && policy.shouldContinue()) {
            answered = false;
            r = await ask(checkpoint || '[harness] Сверь уже выполненное и продолжи с первого незавершённого шага в рамках прежнего поручения. Не повторяй операции с подтверждённым или неизвестным исходом. Если задание не сохранилось в контексте, сообщи об этом.');
          }
        }
        res.code = 0;
        res.sawResult = true;
        res.stopReason = r?.stopReason;
        if (o.ctx.acpRecovery) res.recoveryReport = answered;
        // before the result event: the turn closes at result, an error stop reason must already be known then
        if (r?.stopReason === 'cancelled') {
          // A cooperative yield between finished calls keeps this session and
          // its transport. An explicit Stop or a rejected permission wins.
          res.yielded = !!c.turn?.yielding && !stop && !workspaceDenied && !res.permissionRejected;
          res.stopped = !res.yielded && !(res.testSkipped && !stop && !workspaceDenied && !res.permissionRejected);
          if (workspaceDenied && !stop && !res.permissionRejected) res.workspaceDenied = true;
        } else if (r?.stopReason && !['end_turn', 'max_turn_requests'].includes(r.stopReason)) res.error = `Агент остановился: ${r.stopReason}`;
        // The whole-prompt receipt accounts for spending. Without a step
        // sample the previous reading no longer describes the current window.
        if (!usage.reported) emit({ type: 'usage', contextTokens: null });
        emit({ type: 'result', ...usage.total(lastPromptUsage, !!res.error || res.stopped), deliveryCompleted: !res.error && !res.stopped,
          ...(res.stopReason === 'max_turn_requests' && { turnLimit: true }),
          ...(res.workspaceDenied && { workspaceDenied: true }) });
      } catch (e) {
        if (stop || e.stopped) res.stopped = true;
        else {
          res.promptFailed = prompting;
          if (prompting && tools && !res.untrackedSideEffect && !c.rpc.incomplete()) res.closedReadCount = tools.closedReadCount();
          if (prompting && !e.rpcFailure && (e.transportClosed || /^(ECONNRESET|EPIPE)$/.test(e.code ?? ''))) {
            res.transportClosed = true;
          }
          if (e.rpcTimedOut) res.rpcTimedOut = true;
          if (e.promptIdleTimeout) {
            res.promptIdleTimeout = true;
            res.sideEffectPossible = true;
            c.expiredPromptSession = res.sessionId;
          }
          if (e.compressionFailure) res.compressionFailure = true;
          if (prompting && e.rpcFailure?.method === 'session/prompt' && e.rpcFailure.sessionId === res.sessionId) res.promptFailure = e.rpcFailure;
          if (!prompting) {
            if (e.errorCode) res.errorCode = e.errorCode;
            res.startFailure = e.rpcFailure;
            res.startTransportFailure = !!(e.transportClosed || e.rpcTimedOut || /^(ECONNRESET|EPIPE|ETIMEDOUT)$/.test(e.code ?? ''));
          }
          const denied = !prompting && !e.rpcFailure && launchAccessError(e);
          if (denied) res.errorCode = denied.errorCode;
          res.error = denied ? denied.message : e.message;
          if (e.credentials) res.credentials = true;
          res.action = e.action;
          res.stderrTail = e.stderrTail ?? (c && sizeOf(c.errFile) > stderrStart ? readTail(c.errFile, Math.min(8000, sizeOf(c.errFile) - stderrStart)) : '');
        }
      } finally {
        clearTimeout(cancelTimer);
        // The prompt may have failed after paid steps. A usage receipt is
        // not a successful result and must not acknowledge or replay input.
        if (prompting && !res.sawResult && (usage.liveDays || res.promptActivity)) {
          emit({ type: 'token_usage', ...usage.total(null, true) });
        }
        if (c) {
          c.turn = null;
          if (prompting && stop && conns.get(o.sid) === c && !c.keepAlive?.()) drop(o.sid);
          else if (!c.dead) { c.idleSince = performance.now(); changed(); }
        }
        settle(res);
      }
    })();
    return {
      get pid() { return c?.child.pid ?? null; },
      startedAt: null, // not re-attachable: the process cannot outlive the harness (stdio pipes)
      pausePromptIdle(sessionId) {
        if (!prompting || stop || c?.dead || c?.sessionId !== sessionId || !c.turn || c.turn.cancelling) return;
        return c.turn.promptIdle?.pause?.();
      },
      yieldForInput() {
        if (!prompting || stop || compressionController || workspaceDenied || res.permissionRejected || res.sawResult || !c?.turn ||
            c.dead || conns.get(o.sid) !== c || c.turn.yielding || c.turn.cancelling || c.loading ||
            c.held.size || c.turn.editorWrites?.size || !c.sessionId || c.sessionId !== res.sessionId) return false;
        // No kill deadline and no connection drop. Only the response to this
        // prompt can allow the next prompt on the same connection.
        c.turn.yielding = true;
        c.rpc.notify('session/cancel', { sessionId: c.sessionId });
        return true;
      },
      stop() {
        if (stop) return;
        stop = true;
        connectionController.abort();
        compressionController?.abort();
        res.stopped = true;
        if (!prompting) {
          drop(o.sid);
          return;
        }
        if (!c?.turn || c.dead) return;
        c.turn.cancelling = true;
        c.turn.promptIdle?.disable?.();
        c.rpc.notify('session/cancel', { sessionId: c.sessionId });
        cancelTimer = setTimeout(() => {
          if (conns.get(o.sid) !== c) return;
          res.cancelUnsettled = true;
          drop(o.sid);
        }, CANCEL_GRACE_MS);
        cancelTimer.unref?.();
        for (const resolve of c.held.values()) resolve({ outcome: { outcome: 'cancelled' } });
        c.held.clear();
        o.onEvent({ type: 'permission_cancelled' });
      },
      detach() {
        res.detached = true;
        connectionController.abort();
        compressionController?.abort();
        drop(o.sid);
        settle(res);
      },
      done,
    };
  }

  return {
    turn, canStart, changed, waitInfo, waitingReason: sid => !retiring.has(sid) && waitingForMemory ? 'memory' : 'capacity',
    reserve(sid, agent) {
      const lease = { agent };
      reservations.set(sid, lease);
      return () => {
        if (reservations.get(sid) !== lease) return;
        reservations.delete(sid);
        changed();
      };
    },
    processes() {
      return [...conns.values(), ...retiring.values()].filter(c => c.child.pid && c.child.exitCode === null && c.child.signalCode === null && !c.dead)
        .map(c => ({ pid: c.child.pid, handle: c.child, sid: c.sid, provider: c.agent,
          warm: isWarm(c) }));
    },
    saturated(agent) {
      return (usage(agent) >= (settings(agent).acpMaxLoaded ?? ACP_POOL_DEFAULTS.acpMaxLoaded) || memoryPressure())
        && ![...retiring.values()].some(c => c.agent === agent) && !candidates(agent).some(c => !c.evictionError);
    },
    state(sid) {
      const c = conns.get(sid);
      if (c) return { state: 'loaded', pid: c.child.pid, supportsLoad: !!c.supportsLoad, held: hold(c) || c.evictionError || null };
      if (retiring.has(sid)) return { state: 'retiring' };
      if (reservations.has(sid)) return { state: 'reserved' };
      return { state: 'cold' };
    },
    retireForMcp(sid) {
      const c = conns.get(sid);
      return !!c && !hold(c) && evict(c, 'mcp_assignment');
    },
    reclaimIdle(protectedIds) {
      let released = 0;
      for (const c of conns.values()) {
        if (!protectedIds.has(c.sid) && !hold(c) && evict(c, 'memory')) released++;
      }
      return released;
    },
    /** The user's answer to a held session/request_permission; false when nothing waits for it any more. */
    answer(sid, permissionId, optionId) {
      const c = conns.get(sid);
      const resolve = c?.held.get(permissionId);
      if (!resolve) return false;
      c.held.delete(permissionId);
      c.turn?.markSideEffect();
      return resolve({ outcome: { outcome: 'selected', optionId } }) ?? true;
    },
    /** Stop a turn the agent took by itself (no prompt of ours is running): session/cancel on its session. */
    cancelIdle(sid) {
      const c = conns.get(sid);
      if (!c || c.dead || c.turn || !c.sessionId) return false;
      c.rpc.notify('session/cancel', { sessionId: c.sessionId });
      return true;
    },
    pid: (sid) => conns.get(sid)?.child.pid ?? null,
    warm: (sid) => !!conns.get(sid) && !conns.get(sid).dead,
    commands(sid) {
      const c = conns.get(sid);
      return c?.sessionId && !c.dead && c.commandList?.id === c.sessionId ? c.commandList.entries : undefined;
    },
    /**
     * A prompt in a hidden extra session on a warm process of `agent` (e.g. /models without another cold start).
     * null when no process of that agent is warm; `models` / `current` — the catalogue that session/new named, so a
     * reply without ids (26.11 has no /models) still has one to offer.
     */
    async helperPrompt(agent, text, timeoutMs = 120000, catalogueOnly = false, target = null) {
      const c = target ? conns.get(target.sid) : [...conns.values()].find((x) => x.agent === agent && !x.dead && x.sessionId);
      if (!c || c.agent !== agent || c.dead || !c.sessionId) return null;
      c.helperCalls = (c.helperCalls || 0) + 1;
      let sessionId;
      try {
        const created = await c.rpc.request('session/new', { cwd: c.cwd, mcpServers: c.mcp }, timeoutMs);
        sessionId = created.sessionId;
        const helper = { text: '', rpc: c.rpc, sessionId, models: acpSessionModels(created) };
        const observed = acpModelCatalogue(helper.models);
        if (catalogueOnly) return observed;
        c.helpers.set(sessionId, helper);
        if (target?.model && target.model !== observed?.current) {
          const ids = observed?.models.map(m => m.id) ?? [];
          const modelId = catalogueHit(ids, target.model);
          if (!modelId) return null;
          if (modelId !== observed.current) await switchSessionModel(helper, modelId, timeoutMs, ids);
        }
        await c.rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, timeoutMs);
        return Object.assign(String(helper.text ?? ''), acpModelCatalogue(helper.models) || {});
      } finally {
        c.helperCalls--;
        c.helpers.delete(sessionId);
        c.idleSince = performance.now();
        changed();
      }
    },
    drop,
    restoreRetirement,
    canRetireForSettings,
    retireForSettings,
    waitForRetired,
    close() {
      closed = true; clearTimeout(timer); reservations.clear();
      for (const sid of [...conns.keys()]) drop(sid);
    },
  };
}
