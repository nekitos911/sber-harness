// ACP transport (agents.<id>.transport: "acp"): one long-lived `<cli> --acp` process per session, JSON-RPC 2.0 over
// ndjson stdio (Agent Client Protocol). The harness is the client: it answers fs/* and session/request_permission
// (held until the user answers in the UI) and turns session/update notifications into the same events as headless.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { ACP_RECOVERY_TOOLS, approvalOption } from './orchestration-policy.js';
import { endChild, exitCodeText, readTail, spawnOptions } from './runner.js';
import { delegationSource } from './delegation.js';
import { readRpcFrames, rpcWrite, validRpcMessage } from './rpc-frames.js';
import { resolveInside } from './fs.js';
import { acpFailureDisposition } from './acp-recovery.js';
import { acpModelCatalogue, catalogueHit } from './models.js';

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

/** JSON-RPC 2.0 over a child's stdio (newline-delimited JSON). */
function connect(child, { onRequest, onNotify, log }) {
  let seq = 0;
  const pending = new Map(); // id -> { resolve, reject }
  let failure = null;
  const failAll = (error) => {
    failure = error;
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  };
  const write = (msg) => rpcWrite(child.stdin, { jsonrpc: '2.0', ...msg }, (error) => { if (error) failAll(error); });
  child.stdin.on('error', failAll);
  child.stdout.on('close', () => failAll(Object.assign(new Error('Процесс ACP-агента завершился: канал вывода закрыт'), { transportClosed: true })));
  readRpcFrames(child.stdout, (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { log('[acp] non-JSON stdout\n'); return; }
    if (!validRpcMessage(msg)) { log('[acp] invalid JSON-RPC frame\n'); return; }
    if (msg.method && msg.id != null) {
      Promise.resolve()
        .then(() => onRequest(msg.method, msg.params || {}))
        .then((result) => write({ id: msg.id, result: result ?? null }), (e) => write({ id: msg.id, error: { code: e.code || -32603, message: e.message } }));
    } else if (msg.method) {
      try { onNotify(msg.method, msg.params || {}, !Object.hasOwn(msg, 'id')); } catch { log('[acp] invalid notification\n'); }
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
  }, (error) => { failAll(error); endChild(child); });
  return {
    request(method, params, timeoutMs = 3600000, onResult) {
      if (failure) return Promise.reject(failure);
      if (pending.size >= 64) return Promise.reject(new Error('ACP request queue is full'));
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const timer = timeoutMs ? setTimeout(() => { pending.delete(id); reject(Object.assign(new Error(`ACP ${method}: нет ответа за ${Math.round(timeoutMs / 1000)} с`), { rpcTimedOut: true })); }, timeoutMs) : null;
        pending.set(id, { method, sessionId: params?.sessionId, onResult, resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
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

/** The step's token usage as a harness 'usage' event; GigaCode reports it in the chunk's _meta, not in the prompt response. */
function usageFrom(update) {
  const u = update?._meta?.usage;
  return u && Number.isFinite(u.inputTokens)
    ? [{ type: 'usage', contextTokens: (u.inputTokens || 0) + (u.outputTokens || 0), input: u.inputTokens || 0, output: u.outputTokens || 0, cacheRead: u.cachedReadTokens || 0 }]
    : [];
}

const isEmptyInput = (v) => v == null || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);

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
      const { name, input } = acpToolCall(update);
      // a wrapper that has not named its tool yet: the card is «инструмент», not a call of ToolCall that hangs
      const known = name && name !== 'tool';
      return [{ type: 'tool_call', id: update.toolCallId, name: name || update.kind || 'tool',
        input: known ? input : isEmptyInput(update.rawInput) ? null : update.rawInput,
        ...(delegationSource(name, update._meta?.provenance) === 'native' ? { provenance: 'builtin' } : {}) }];
    }
    case 'tool_call_update': {
      if (typeof update.toolCallId !== 'string' || !update.toolCallId) return [];
      // the call came with rawInput {} (announced before the model finished it); the real input follows in an update
      const call = acpToolCall(update);
      const named = update._meta?.toolName ? call.name : wrapperName(String(update.title ?? ''), null);
      const name = named && named !== 'tool' && (update._meta?.toolName || /^mcp__/i.test(named)) ? named : null;
      const input = !isEmptyInput(update.rawInput) ? update.rawInput :
        name ? update._meta?.toolName ? call.input : titleObject(String(update.title ?? '')) : null;
      const native = delegationSource(name, update._meta?.provenance) === 'native';
      const out = input != null || name ? [{ type: 'tool_input', id: update.toolCallId, input, name, ...(native ? { provenance: 'builtin' } : {}) }] : [];
      if (update.status === 'completed' || update.status === 'failed') {
        out.push({ type: 'tool_result', id: update.toolCallId, output: textOf(update.content) || (update.rawOutput != null ? JSON.stringify(update.rawOutput) : ''), isError: update.status === 'failed',
          ...(update.rawOutput && typeof update.rawOutput === 'object' ? { observation: update.rawOutput } : {}) });
      }
      return out;
    }
    case 'plan':
      return [{ type: 'plan', entries: update.entries || [], text: `План:\n${(update.entries || []).map((e) => `${e.status === 'completed' ? '✓' : e.status === 'in_progress' ? '…' : '·'} ${e.content}`).join('\n')}` }];
    default:
      return []; // user_message_chunk, available_commands_update, current_mode_update, ...
  }
}

/**
 * Whether a permission request is answered by the harness itself, and with which option: the harness's own MCP tools
 * (server `harness` in `_meta.serverId`) are pre-allowed in every mode, and in «Полный доступ» (`turn.fullAccess`)
 * everything is; a question is never — it waits for the person. null = the user answers the card.
 */
export function autoApprove({ toolCall, options, recoveryOnly = false } = {}) {
  // a question waits for the person in every mode: pre-allowing «may I ask?» would answer the question itself
  const call = acpToolCall(toolCall);
  const asks = Array.isArray(call.input?.questions) || /ask[_-]?user[_-]?question/i.test(call.name ?? '');
  if (asks) return null;
  const mine = toolCall?._meta?.serverId === 'harness' || /^mcp__harness__/.test(String(toolCall?._meta?.toolName ?? ''));
  if (recoveryOnly && (!mine || !ACP_RECOVERY_TOOLS.has(call.name?.replace(/^mcp__harness__/, '')))) return null;
  if (!mine && !toolCall?.fullAccess) return null;
  const pick = approvalOption(options);
  if (!pick) return null;
  return { optionId: pick.optionId, why: mine ? 'инструмент harness' : 'Полный доступ — вопросы не задаются' };
}

/**
 * Per-session ACP connections of one harness. `onWarm(sid, warm)` reports a process loaded / unloaded (session.warm).
 * An idle process (no prompt, no held permission) is unloaded after `idleMs` and reloaded with session/load on the next
 * message.
 */
export function createAcp({ onWarm = () => {}, onIdleEvents = () => {}, idleFullAccess = () => false, blocksNative = null } = {}) {
  const conns = new Map(); // sid -> connection state
  const retiring = new Map(); // sid -> process awaiting exit
  const idleTimers = new Map(); // sid -> timer

  function armIdle(c, idleMs) {
    clearTimeout(idleTimers.get(c.sid));
    if (!(idleMs > 0)) return;
    const t = setTimeout(() => {
      // still idle: unload, the next message reloads — not while a background sub-agent of the CLI works inside it
      if (!c.turn && !c.held.size && !c.helpers?.size && !c.keepAlive?.()) drop(c.sid);
      else if (!c.dead && conns.get(c.sid) === c) armIdle(c, idleMs); // busy (e.g. a helper prompt): looked at again later
    }, idleMs);
    t.unref?.();
    idleTimers.set(c.sid, t);
  }

  function drop(sid) {
    clearTimeout(idleTimers.get(sid));
    idleTimers.delete(sid);
    const c = conns.get(sid);
    if (!c) return;
    conns.delete(sid);
    c.dead = true;
    retiring.set(sid, c);
    c.rpc.failAll(new Error('ACP: соединение закрыто'));
    for (const resolve of c.held.values()) resolve({ outcome: { outcome: 'cancelled' } });
    c.held.clear();
    endChild(c.child);
    onWarm(sid, false);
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
    const policy = JSON.stringify([o.policy, o.command.file, o.cwd, args, o.roots, !!o.ctx.session?.readOnly, o.ctx.session?.mcpInclude, o.ctx.session?.allowedTools]);
    if (cur && !cur.dead) {
      if (cur.policy === policy) return cur;
      if (cur.keepAlive?.() || cur.helpers.size) throw new Error('ACP: изменение режима ожидает завершения фоновой работы');
      drop(o.sid);
    }
    const previous = retiring.get(o.sid);
    if (previous) {
      let timer;
      try {
        await Promise.race([previous.exited, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('ACP: предыдущий процесс не завершился')), PROCESS_EXIT_MS);
          timer.unref?.();
        })]);
      } finally {
        clearTimeout(timer);
      }
    }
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
    const c = { sid: o.sid, policy, readOnly: !!o.readOnly, agent: o.agent ?? null, keepAlive: o.keepAlive ?? null, cwd: o.cwd, mcp: acpMcpServers(o.ctx.harnessMcp, { timeoutMs: o.ctx.mcpTimeoutMs }), child, held: new Map(), helpers: new Map(), loading: false, turn: null, dead: false, errFile, sessionId: null };
    conns.set(o.sid, c);
    const exited = new Promise((resolve) => {
      child.once('close', (code, signal) => resolve({ code, signal }));
      child.once('error', (error) => { if (!child.pid) resolve({ error }); });
    });
    c.exited = exited;
    child.on('error', (e) => log(`[acp] ${e.message}\n`));
    child.stdin.on('error', (e) => c.rpc?.failAll(e));
    exited.then(({ code, signal }) => {
      c.dead = true;
      if (retiring.get(o.sid) === c) retiring.delete(o.sid);
      if (conns.get(o.sid) === c) {
        conns.delete(o.sid);
        onWarm(o.sid, false);
      }
      log(`=== ACP process exited code=${code} signal=${signal}\n`);
      c.rpc.failAll(Object.assign(new Error(`Процесс ACP-агента завершился (код ${exitCodeText(code)}${signal ? `, ${signal}` : ''})`), { exited: true }));
      for (const resolve of c.held.values()) resolve({ outcome: { outcome: 'cancelled' } });
      c.held.clear();
    });
    const roots = () => c.turn?.roots || o.roots;
    const guard = (p) => {
      for (const base of roots()) {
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
        if (method !== 'session/update' || c.loading) return; // load replays the transcript we already have
        const helper = c.helpers.get(params.sessionId);
        if (helper) { // a hidden helper session (e.g. /models) on this warm process
          if (params.update?.sessionUpdate === 'agent_message_chunk' && params.update.content?.type === 'text') helper.text += params.update.content.text;
          return;
        }
        if (!c.sessionId || params.sessionId !== c.sessionId || c.turn?.cancelling) return;
        const events = acpEvents(params.update);
        // New output after end_turn closes this window; usage telemetry alone does not.
        const invalidatesFollowup = events.some((event) => ['text', 'thought', 'tool_call', 'tool_result', 'init', 'session'].includes(event.type));
        if (invalidatesFollowup) c.followup = null;
        if (!c.turn) {
          onIdleEvents(o.sid, events, invalidatesFollowup);
          return;
        }
        if (c.turn.usage) c.turn.usage.push(...usageFrom(params.update));
        for (const ev of events) c.turn.emit(ev);
      },
      async onRequest(method, params) {
        if (c.dead || conns.get(o.sid) !== c || c.turn?.cancelling || (c.sessionId && params.sessionId && params.sessionId !== c.sessionId)) {
          throw Object.assign(new Error('ACP: запрос устарел'), { code: -32600 });
        }
        if (method === 'session/request_permission') {
          const call = acpToolCall(params.toolCall);
          const source = delegationSource(call.name, params.toolCall?._meta?.provenance);
          if ((blocksNative?.(o.sid) ?? o.ctx.noBuiltinAgent) && (source === 'native' || source === 'ambiguous')) {
            c.turn?.emit({ type: 'delegation_blocked', reason: source === 'native' ? 'builtin_permission' : 'unverified_permission' });
            return { outcome: { outcome: 'cancelled' } };
          }
          if (c.readOnly || o.ctx.session?.investigationOnly || o.ctx.session?.sddParticipant || o.ctx.session?.workflow?.intent === 'draft-sdd' ||
            (o.ctx.session?.workflow?.harness && (o.ctx.session.atRoot || o.ctx.session.role === 'coordinator'))) {
            const read = c.turn && autoApprove({ ...params, toolCall: { ...params.toolCall, fullAccess: false }, recoveryOnly: c.readOnly || o.ctx.session?.investigationOnly });
            return read ? { outcome: { outcome: 'selected', optionId: read.optionId } } : { outcome: { outcome: 'cancelled' } };
          }
          if (!c.turn) {
            // its own turn (woken by the CLI): «Полный доступ» answers as in any turn; otherwise nobody can answer it now
            const yes = idleFullAccess(o.sid) && autoApprove({ ...params, toolCall: { ...params.toolCall, fullAccess: true } });
            return yes ? { outcome: { outcome: 'selected', optionId: yes.optionId } } : { outcome: { outcome: 'cancelled' } };
          }
          // the card's own title: the person decides on «Запись out.txt», while the event line keeps the tool's name
          const labelled = acpToolCall(params.toolCall, { label: true });
          // the ToolCall wrapper announces {} and carries the real arguments only here: the card may still be pending
          if (params.toolCall?.toolCallId && call.input != null) c.turn.emit({ type: 'tool_input', id: params.toolCall.toolCallId, input: call.input, name: call.name });
          const yes = autoApprove({ ...params, toolCall: { ...params.toolCall, fullAccess: !!c.turn.fullAccess && idleFullAccess(o.sid) } });
          if (yes) {
            c.turn.emit({ type: 'permission_auto', toolId: params.toolCall?.toolCallId, tool: call.name, input: call.input, why: yes.why });
            return { outcome: { outcome: 'selected', optionId: yes.optionId } };
          }
          const id = `p_${randomBytes(4).toString('hex')}`;
          const answer = new Promise((resolve) => c.held.set(id, resolve));
          c.turn.emit({
            type: 'permission', id, toolId: params.toolCall?.toolCallId ?? null, tool: labelled.name, permissionName: call.name,
            input: call.input, options: (params.options || []).map((x) => ({ id: x.optionId, label: x.name, kind: x.kind })),
          });
          return answer;
        }
        if (method === 'fs/read_text_file') {
          const text = fs.readFileSync(guard(params.path), 'utf8');
          if (!params.line && !params.limit) return { content: text };
          const lines = text.split('\n');
          const from = Math.max((params.line || 1) - 1, 0);
          return { content: lines.slice(from, params.limit ? from + params.limit : undefined).join('\n') };
        }
        if (method === 'fs/write_text_file') {
          if (c.readOnly) throw Object.assign(new Error('ACP: восстановление разрешает только чтение'), { code: -32600 });
          if (o.ctx.session?.readOnly) throw Object.assign(new Error('Роль допускает только чтение исходников'), { code: -32602 });
          const file = guard(params.path);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          if (c.turn) c.turn.markSideEffect();
          fs.writeFileSync(file, String(params.content ?? ''));
          return null;
        }
        throw Object.assign(new Error(`harness не поддерживает метод ${method}`), { code: -32601 });
      },
    });
    try {
      const initializingAt = performance.now();
      const init = await Promise.race([
        // files stay the agent's own business by default: with the harness as its file system, GigaCode's «read before
        // edit» guard never saw the reads and refused every edit (agents.<id>.acpClientFs: true brings it back)
        patientRequest(c.rpc, 'initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: !!o.clientFs, writeTextFile: !!o.clientFs && !o.ctx.session?.readOnly && o.ctx.session?.workflow?.intent !== 'draft-sdd' }, terminal: false } }, { idleMs: o.initTimeoutMs || ACP_INIT_TIMEOUT_MS, errFile }),
        exited.then(({ code }) => { throw new Error(`ACP-агент завершился при запуске (код ${exitCodeText(code)})`); }),
      ]);
      if (o.startup) o.startup.initializeMs = Math.round(performance.now() - initializingAt);
      const sessionStartedAt = performance.now();
      const mcpServers = acpMcpServers(o.ctx.harnessMcp, { timeoutMs: o.ctx.mcpTimeoutMs });
      c.note = null;
      if (o.externalSessionId && init?.agentCapabilities?.loadSession) {
        c.loading = true;
        try {
          // a load right after «extension store busy» failed with «Internal error» once and worked a moment later
          for (let n = 1; ; n++) {
            try {
              const observe = o.observeModels?.('load');
              const loaded = await c.rpc.request('session/load', { sessionId: o.externalSessionId, cwd: o.cwd, mcpServers }, o.initTimeoutMs || ACP_INIT_TIMEOUT_MS);
              c.models = loaded?.models ?? null;
              observe?.(c.models);
              c.sessionId = o.externalSessionId;
              c.successfulPrompts = Math.max(0, (o.launcher.acpFollowupMinTurns || 1) - 1);
              break;
            } catch (e) {
              if (c.dead || e.rpcTimedOut || o.cancelled?.() || n >= LOAD_ATTEMPTS || acpFailureDisposition({ startFailure: e.rpcFailure })) throw e;
              await new Promise((r) => setTimeout(r, LOAD_RETRY_MS));
            }
          }
        } catch (e) {
          if (c.dead || e.rpcTimedOut || o.cancelled?.() || acpFailureDisposition({ startFailure: e.rpcFailure })) throw e;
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
        c.models = created.models || null;
        observe?.(c.models);
      }
      if (o.startup) o.startup.sessionMs = Math.round(performance.now() - sessionStartedAt);
      onWarm(o.sid, true);
    } catch (e) {
      if (conns.get(o.sid) === c) drop(o.sid);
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

  /**
   * One prompt as a turn; returns the same handle shape as runner.runTurn ({ pid, startedAt, stop, detach, done }).
   * o = { sid, launcher, ctx, command, cwd, env, logFile, roots, externalSessionId, prompt, onEvent, initTimeoutMs, clientFs,
   *       fullAccess: the chat runs in «Полный доступ» — permission requests are answered without a card }
   */
  /**
   * Puts the session on the asked model when this account really has it: `session/new` answers with its own catalogue
   * (`models.currentModelId` / `availableModels`), so an id that left the catalogue gets a note in the chat instead of a
   * failed turn. Best effort: an agent without `session/set_model` keeps whatever it chose.
   */
  async function fitModel(o, c) {
    let wanted = o.ctx.acpWantedModel ?? null;
    const models = c.models;
    const observed = acpModelCatalogue(models);
    const latest = o.knownModels?.();
    const ids = latest?.size ? latest : new Set(observed?.models.map(m => m.id) ?? []);
    const current = models?.currentModelId ?? null;
    const conflict = (message) => Object.assign(new Error(message), { action: 'pick-model' });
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
        await c.rpc.request('session/set_model', { sessionId: c.sessionId, modelId: hit }, o.initTimeoutMs / 4 || 30000);
        c.models = { ...models, currentModelId: hit };
        // the switch is real, so the bar may say so (a silent agent would otherwise keep the old name)
        o.onEvent({ type: 'init', model: hit });
      } catch (e) {
        if (o.ctx.requireModel) throw conflict(`GigaCode не переключился на «${hit}» (${e.message}). Выберите доступную модель.`);
        o.onEvent({ type: 'note', text: `⚠ Не удалось переключить сессию на «${hit}» (${e.message}) — ход идёт с моделью по умолчанию` });
      }
    }
    c.fittedModel = current === hit ? wanted : hit;
  }

  function turn(o) {
    const res = { code: null, signal: null, sawResult: false, timedOut: false, stopped: false, detached: false, error: null, stderrTail: '', eventCount: 0, priorOutput: false };
    let c = null;
    let stop = false;
    let prompting = false;
    let answered = false;
    let stderrStart = 0;
    let cancelTimer;
    let settle;
    const usage = []; // per-step usage from the chunk _meta: the turn's totals for the counter
    const done = new Promise((resolve) => { settle = resolve; });
    const emit = (ev) => {
      res.eventCount++;
      try {
        o.onEvent(ev);
      } catch {}
    };
    (async () => {
      try {
        c = await ensure({ ...o, cancelled: () => stop });
        if (c.turn) {
          c = null;
          throw new Error('В текущей ACP-сессии ещё выполняется запрос');
        }
        clearTimeout(idleTimers.get(o.sid));
        c.followup = null;
        stderrStart = Math.max(0, sizeOf(c.errFile));
        c.turn = {
          emit(ev) {
            if (prompting) {
              if (!res.promptActivity) o.onPromptActivity?.();
              res.promptActivity = true;
              if (ev.type === 'text' && typeof ev.text === 'string' && ev.text.trim()) answered = true;
              if (ev.type === 'tool_call' || ev.type === 'permission_auto') res.sideEffectPossible = true;
            }
            emit(ev);
          },
          markSideEffect: () => { res.sideEffectPossible = true; },
          roots: o.roots, usage, fullAccess: !!o.fullAccess,
        };
        // the model lives in the session: session/new has already told us what this account can run, so a stale id is
        // switched (or dropped to the agent's own default) HERE, without a respawn
        await fitModel(o, c);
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
        let text = o.prompt;
        const recap = c.lostContext && o.recap ? o.recap() : '';
        c.lostContext = false;
        if (recap) text = text.startsWith('/') ? `${text}\n\n${recap}` : `${recap}\n\n${text}`;
        o.beforePrompt?.(c.sessionId);
        prompting = true;
        res.promptSent = true;
        res.sessionId = c.sessionId;
        const r = await c.rpc.request('session/prompt', { sessionId: c.sessionId, prompt: [{ type: 'text', text }] }, undefined, (result) => {
          if (result?.stopReason !== 'end_turn' || stop || c.dead || !o.launcher.acpFollowup) return;
          c.successfulPrompts = (c.successfulPrompts || 0) + 1;
          if (!o.onFollowup || !answered || c.held.size || c.successfulPrompts < (o.launcher.acpFollowupMinTurns || 1)) return;
          c.followup = { publish: o.onFollowup, promptId: o.launcher.acpFollowupPromptId?.(result),
            expiresAt: performance.now() + FOLLOWUP_WINDOW_MS, delivered: false };
        });
        res.code = 0;
        res.sawResult = true;
        res.stopReason = r?.stopReason;
        // before the result event: the turn closes at result, an error stop reason must already be known then
        if (r?.stopReason === 'cancelled') res.stopped = true;
        else if (r?.stopReason && !['end_turn', 'max_turn_requests'].includes(r.stopReason)) res.error = `Агент остановился: ${r.stopReason}`;
        // GigaCode puts the step's usage in the chunk _meta (already emitted as 'usage'); other agents answer it here
        if (r?.usage && Number.isFinite(r.usage.inputTokens)) {
          emit({ type: 'usage', contextTokens: (r.usage.inputTokens || 0) + (r.usage.outputTokens || 0), input: r.usage.inputTokens || 0, output: r.usage.outputTokens || 0, cacheRead: r.usage.cachedReadTokens || 0 });
        }
        const total = [...usage].pop();
        emit({ type: 'result', tokensIn: total?.input ?? 0, tokensOut: total?.output ?? 0, deliveryCompleted: !res.error && !res.stopped });
      } catch (e) {
        if (stop || e.stopped) res.stopped = true;
        else {
          res.promptFailed = prompting;
          if (prompting && e.rpcFailure?.method === 'session/prompt' && e.rpcFailure.sessionId === res.sessionId) res.promptFailure = e.rpcFailure;
          if (!prompting) {
            res.startFailure = e.rpcFailure;
            res.startTransportFailure = !!(e.transportClosed || e.rpcTimedOut || /^(ECONNRESET|EPIPE|ETIMEDOUT)$/.test(e.code ?? ''));
          }
          res.error = e.message;
          if (e.credentials) res.credentials = true;
          res.action = e.action;
          res.stderrTail = e.stderrTail ?? (c && sizeOf(c.errFile) > stderrStart ? readTail(c.errFile, Math.min(8000, sizeOf(c.errFile) - stderrStart)) : '');
        }
      } finally {
        clearTimeout(cancelTimer);
        if (c) {
          c.turn = null;
          if (prompting && stop && conns.get(o.sid) === c && !c.keepAlive?.()) drop(o.sid);
          else if (!c.dead) armIdle(c, o.idleMs);
        }
        settle(res);
      }
    })();
    return {
      get pid() { return c?.child.pid ?? null; },
      startedAt: null, // not re-attachable: the process cannot outlive the harness (stdio pipes)
      stop() {
        if (stop) return;
        stop = true;
        res.stopped = true;
        if (!prompting) {
          drop(o.sid);
          return;
        }
        if (!c || c.dead) return;
        c.turn.cancelling = true;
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
        drop(o.sid);
        settle(res);
      },
      done,
    };
  }

  return {
    turn,
    /** The user's answer to a held session/request_permission; false when nothing waits for it any more. */
    answer(sid, permissionId, optionId) {
      const c = conns.get(sid);
      const resolve = c?.held.get(permissionId);
      if (!resolve) return false;
      c.held.delete(permissionId);
      c.turn?.markSideEffect();
      resolve({ outcome: { outcome: 'selected', optionId } });
      return true;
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
    /**
     * A prompt in a hidden extra session on a warm process of `agent` (e.g. /models without another cold start).
     * null when no process of that agent is warm; `models` / `current` — the catalogue that session/new named, so a
     * reply without ids (26.11 has no /models) still has one to offer.
     */
    async helperPrompt(agent, text, timeoutMs = 120000, catalogueOnly = false, target = null) {
      const c = target ? conns.get(target.sid) : [...conns.values()].find((x) => x.agent === agent && !x.dead && x.sessionId);
      if (!c || c.agent !== agent || c.dead || !c.sessionId) return null;
      const created = await c.rpc.request('session/new', { cwd: c.cwd, mcpServers: c.mcp }, timeoutMs);
      const { sessionId } = created;
      const observed = acpModelCatalogue(created.models);
      if (catalogueOnly) return observed;
      if (target?.model && target.model !== observed?.current) {
        const modelId = catalogueHit(observed?.models.map(m => m.id) ?? [], target.model);
        if (!modelId) return null;
        if (modelId !== observed.current) await c.rpc.request('session/set_model', { sessionId, modelId }, timeoutMs);
      }
      const helper = { text: '' };
      c.helpers.set(sessionId, helper);
      try {
        await c.rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, timeoutMs);
        return Object.assign(String(helper.text ?? ''), observed || {});
      } finally {
        c.helpers.delete(sessionId);
      }
    },
    drop,
    close() {
      for (const sid of [...conns.keys()]) drop(sid);
    },
  };
}
