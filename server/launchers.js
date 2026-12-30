/**
 * ============================================================================================
 *  AGENT LAUNCHERS — the ONLY file in the harness with knowledge of concrete agent CLIs.
 * ============================================================================================
 *
 *  A launcher turns one chat turn into an executable + argv + env for a headless CLI run, writes the
 *  per-session config files the CLI needs, and normalizes the CLI's stdout (NDJSON, one object per line)
 *  into NormalizedEvent objects (docs/ARCHITECTURE.md "Agent launchers"). runner.js spawns the process
 *  (never through a shell; the prompt is ONE argv element); sessions.js applies the events.
 *
 *  Shape:
 *    { id, defaults: { command, settingsEnv?, firstEventTimeoutMs },
 *      resolve(agentCfg) -> { file, args, env }    executable (+ leading args, env)
 *      buildArgs(ctx) -> string[]                   argv after resolve().args
 *      env(ctx) -> {}                               extra env vars (e.g. path of the per-session settings.json)
 *      prepare(ctx)                                 write runs/<sid>/settings.json or mcp.json (idempotent, every turn)
 *      parse(obj, state) -> events[]                one parsed stdout line -> 0..n NormalizedEvents }
 *  ctx = { prompt, session, agentCfg, settingsPath, mcpConfigPath, harnessMcp, agentMcpServers }
 *  resolve() runs before anything is created (worktree, session) so a broken install fails fast.
 *
 *  HOW TO ADD A LAUNCHER: write an object of the shape above (reuse `geminiFamily(...)` for Gemini-CLI forks),
 *  add it to `launchers` at the bottom and reference it from the config:
 *  "agents": { "<agentId>": { "launcher": "<launcherId>", "command": ... } }.
 *
 *  GigaCode — facts from the target machine (docs/GIGACODE-FACTS.md):
 *   - command = the gigacode.cmd shim (ROOT\bin\gigacode.cmd). The shim sets ROOT=%~dp0.. and runs
 *     "%ROOT%\runtime\node\node.exe" --max-old-space-size=6144 "%ROOT%\lib\cli-entry.js" %*. The .cmd itself cannot
 *     be spawned honestly, so we run the bundled node + cli-entry directly: explicit agents.gigacode.node + cliEntry
 *     if set, else parsed from the shim text, else <shimDir>/../runtime/node/node.exe + <shimDir>/../lib/cli-entry.js,
 *     else the same under <shimDir>. Never the system node (it is too old for cli-entry).
 *   - cli-entry.js needs env GIGACODE_PACKAGE_IDENTITY (64 hex, from the shim's `set "GIGACODE_PACKAGE_IDENTITY=..."`)
 *     and GIGACODE_PACKAGE_LAUNCHER (the shim path); without them it prints to stderr and exits 0 with no stdout.
 *   - argv: [...nodeArgs, cliEntry, (--resume <id>)?, -p, <prompt>, --approval-mode, <mode>, --output-format, stream-json, (--model <m>)?]
 *   - settings: env GIGACODE_SYSTEM_SETTINGS_PATH -> runs/<sid>/settings.json =
 *     { chatRecording: true, mcpServers: { harness, ...agentMcpServers } }.
 *     Never `agents.modelGrades`/`allowedGrades`: the CLI validates those ids against its own catalogue and exits 1
 *     when one is missing; grades are the harness's own lookup (server/models.js).
 *     No `permissions` key: the allow-list travels as --allowed-tools. The CLI merges mcpServers from the run file
 *     with the user's ~/.gigacode/settings.json (verified live), same-name keys win; a `servers` key is ignored.
 *     The user's own servers are never copied there (the run file is above the workspace's settings): only those the
 *     harness adds or changes (config.mcpServers), see agentMcpServersFor.
 *   - stream-json is the system/init · assistant · user · result style (test/fixtures/gigacode.*.ndjson): system/init, assistant, user
 *     (tool results), stream_event (goal_state, ignored), result (usage = run total). Events with a non-null
 *     parent_tool_use_id belong to a built-in sub-agent and are tagged parentToolId (kept out of the main chat).
 * ============================================================================================
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import { Worker } from 'node:worker_threads';
import os from 'node:os';
import path from 'node:path';
import { CODE_ROOT, expandHome } from './config.js';
import { serverDefs, serversFromFile } from './mcp-client.js';
import { atomicContentChanged, writeAtomic } from './store.js';
import { locate, resolveCommand } from './runner.js';
import { insidePath, samePath } from './workspace-paths.js';

// ---------------------------------------------------------------------------------------------
// Tolerant stream-json normalizer: the system/init · assistant · user · result style (GigaCode) and Gemini-CLI style.
// ---------------------------------------------------------------------------------------------

const asText = (v) => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v));
const isTokenCount = v => Number.isSafeInteger(v) && v >= 0;
const num = v => isTokenCount(v) ? v : 0;

const isEmptyInput = (v) => v == null || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);

/**
 * A tool_use of GigaCode's ToolCall / ToolSearch wrappers as the harness shows it: `{ name, input }`. The wrapper only
 * means «call this tool»; the card is about the tool itself (`mcp__harness__agent`, `glob`), with its own arguments —
 * `input.toolName`/`input.tool_name` (or a server-qualified `input.description`, e.g. `agent (harness MCP Server)`),
 * `input.arguments`/`input.args`/`input.input`.
 */
export function unwrapToolCall(name, input) {
  const wrapper = String(name ?? '');
  if (!/^(tool_?call|tool_?search)$/i.test(wrapper)) return { name: wrapper || 'tool', input: input ?? null };
  const i = input && typeof input === 'object' ? input : {};
  const field = String(i.toolName ?? i.tool_name ?? i.name ?? i.tool ?? '').trim();
  const described = String(i.description ?? '').replace(/^(\S+) \(([^)]*) MCP Server\)$/i, (m, tool, server) => `${server}__${tool}`);
  const inner = field || described;
  if (!inner) return { name: wrapper, input: input ?? null };
  const args = i.arguments ?? i.args ?? i.input ?? null;
  return { name: /^tool_?search$/i.test(inner) ? 'tool_search' : inner, input: isEmptyInput(args) ? null : args };
}

// The GigaCode wrapper may not name check_in until its final update. The
// intervening permission request can identify the pending, argument-free call.
// Never infer this from a display title, another session or a recycled call ID.
export function gigaCheckInBindings() {
  const pending = new Map();
  const empty = value => value !== null && typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length;
  return {
    observe(update) {
      const { toolCallId: id, _meta: meta } = update;
      if (typeof id !== 'string' || !id) return;
      pending.set(id, !pending.has(id) && update.sessionUpdate === 'tool_call' && update.status === 'pending' &&
        update.kind === 'other' && meta?.toolName === 'tool_call' && meta.provenance === 'builtin' &&
        meta.serverId === undefined && meta.parentToolCallId === undefined && empty(update.rawInput));
    },
    permission({ sessionId, toolCall }, current) {
      const id = toolCall?.toolCallId;
      if (!pending.get(id)) return;
      pending.set(id, false);
      const meta = toolCall._meta;
      if (sessionId && sessionId === current && toolCall.kind === 'read' && toolCall.status === 'pending' &&
          meta?.toolName === 'mcp__harness__check_in' && meta.serverId === undefined && meta.provenance === undefined &&
          meta.parentToolCallId === undefined && !meta.workflowApproval && empty(toolCall.rawInput)) {
        return { type: 'tool_input', id, name: meta.toolName, input: {} };
      }
    },
  };
}

// The native shell can publish its command and background result in separate
// ACP frames. Keep the exact provider input only for this prompt. A title,
// a repeated ID or a conflicting frame cannot establish process ownership.
export function gigaShellInput(calls, update) {
  const { toolCallId: id, _meta: meta, rawInput: raw, status, sessionUpdate } = update;
  if (!id) return;
  const first = sessionUpdate === 'tool_call';
  if (first && !calls.has(id) && meta?.toolName === 'run_shell_command' &&
      meta.provenance === 'builtin' && meta.serverId === undefined) calls.set(id, { input: {} });
  else if (first) { calls.set(id, null); return; }
  const row = calls.get(id);
  if (!row) return;
  if (row.settled || status === 'failed' || meta?.serverId !== undefined ||
      meta?.toolName !== undefined && meta.toolName !== 'run_shell_command' ||
      meta?.provenance !== undefined && meta.provenance !== 'builtin' ||
      raw != null && (Array.isArray(raw) || typeof raw !== 'object')) { calls.set(id, null); return; }
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (key === 'description') continue;
    if (!['command', 'run_in_background', 'is_background', 'timeout', 'timeout_ms', 'dir_path', 'cwd', 'working_directory', 'directory'].includes(key) ||
        (key === 'run_in_background' || key === 'is_background') && value !== true ||
        Object.hasOwn(row.input, key) && !isDeepStrictEqual(row.input[key], value)) { calls.set(id, null); return; }
    row.input[key] = value;
  }
  if (status === 'completed') row.settled = true;
}

// On 26.11.141 both updates can omit arguments. Bind the permission to
// the builtin call we already saw. A request alone never proves approval.
export function gigaShellPermission(calls, { sessionId, toolCall }, currentSessionId) {
  const id = toolCall?.toolCallId;
  const row = calls.get(id);
  if (!row) return;
  const meta = toolCall._meta;
  if (row.settled || row.permission || !sessionId || sessionId !== currentSessionId ||
      typeof id !== 'string' || toolCall.kind !== 'execute' || meta?.toolName !== 'run_shell_command' ||
      meta.serverId !== undefined || meta.parentToolCallId !== undefined || meta.workflowApproval ||
      meta.provenance !== undefined && meta.provenance !== 'builtin' || toolCall.status === 'failed') {
    calls.set(id, null);
    return;
  }
  row.permission = 'pending';
  return () => {
    if (row.settled || calls.get(id) !== row) return;
    gigaShellInput(calls, { toolCallId: id, _meta: meta, rawInput: toolCall.rawInput });
    row.permission = 'approved';
  };
}

export const GIGA_LONG_CHECK = 'Долгие сборки и тесты при разрешённом shell запускай через run_shell_command с is_background:true (если недоступно, run_in_background по схеме). Сохрани ID и лог. До завершения не запускай повторно и не запускай другие проверки в общую папку результатов. Проверяй журнал отдельным вызовом. До вывода об успехе сверь статус, код выхода и отчёт. Без поручения не меняй глобальные настройки сборки.';
export const GIGA_CHECK_DETAILS = 'Проверь уточнения сразу после запуска и до следующей команды. Если других дел нет, закончи ход и дождись уведомления.';

export function gigaBackgroundFlag(input) {
  return input?.is_background === true && (input.run_in_background === undefined || input.run_in_background === true) ||
    input?.run_in_background === true && input.is_background === undefined;
}

// Read the JSON fields, never strings echoed by the command or nested output.
export function gigaShellStatusJson(text, shell) {
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  if (typeof data?.status !== 'string' || !/^[a-z_]+$/i.test(data.status)) return null;
  // Older status files omit identity. An explicit contradiction invalidates the observation,
  // never redirect a command to a PID supplied by its status file.
  if (shell?.id != null && data.id !== undefined && data.id !== shell.id ||
      shell?.pid != null && data.pid !== undefined && data.pid !== shell.pid && data.pid !== String(shell.pid)) return null;
  const status = data.status.toLowerCase();
  let code = data.exitCode ?? data.exit_code;
  if (code == null && status === 'failed' && typeof data.error === 'string') {
    code = /^exited with code (-?[1-9]\d*)$/.exec(data.error)?.[1];
  }
  if (typeof code === 'string' && /^-?\d+$/.test(code)) code = Number(code);
  return { status, exitCode: Number.isSafeInteger(code) ? code : null };
}

// Only the installed ACP entry point can delegate to the sibling CLI.
// Derive both scripts from the process we spawned, never from a tool result.
export function gigaAcpBridge(parent) {
  const node = parent?.spawnfile;
  const args = parent?.spawnargs;
  if (!Array.isArray(args) || !node || !path.win32.isAbsolute(node) || path.win32.basename(node).toLowerCase() !== 'node.exe') return;
  const i = /^--max-old-space-size=\d+$/.test(args[1]) ? 2 : 1;
  const entry = args[i];
  if (!entry || !path.win32.isAbsolute(entry) || path.win32.basename(entry) !== 'cli-entry.js' ||
      !['--experimental-acp', '--acp'].includes(args[i + 1])) return;
  return { node, entry, cli: path.win32.join(path.win32.dirname(entry), 'cli.js') };
}

// Only request a separate OS inspection. This receipt never authorizes a signal.
export function gigaShellReceipt(row, shell, displayed) {
  if (!row?.settled || row.permission === 'pending' || !gigaBackgroundFlag(row.input) || typeof row.input.command !== 'string' || !row.input.command.trim() ||
      !shell?.id || !Number.isSafeInteger(shell.pid) || shell.pid <= 4 || !shell.statusFile || !shell.outputFile ||
      !displayed || typeof displayed !== 'object' ||
      !Object.keys(displayed).every(key => key === 'description' ||
        Object.hasOwn(row.input, key) && isDeepStrictEqual(displayed[key], row.input[key]))) return false;
  const status = shell.statusFile.replaceAll('/', '\\');
  if (status.split(path.win32.sep).includes('..')) return false;
  return /^[a-z]:\\(?:[^\\]+\\)*\.gigacode\\sandbox\\output\\shell-[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\.status$/i.test(status) &&
    status.slice(0, -7) + '.output' === shell.outputFile.replaceAll('/', '\\');
}

const qualifiedMcp = /^mcp__([\w.-]{1,96}?)__([\w.-]{1,128})$/;

// Only a provider's tool identity can certify an MCP call. Wrapper input and display titles are user-controlled.
export function providerMcpName(name, meta) {
  if (typeof name !== 'string' || (meta?.provenance && meta.provenance !== 'mcp')) return null;
  if (meta?.provenance === 'mcp' && typeof meta.serverId === 'string' && !name.startsWith('mcp__')) name = 'mcp__' + meta.serverId + '__' + name;
  const match = qualifiedMcp.exec(name);
  return match && match[1] !== 'harness' && (!meta?.serverId || meta.serverId === match[1]) ? name : null;
}

// Update metadata can contradict a binding, never establish one. Keep it off persisted events.
const updateIdentity = new WeakMap();
export function withProviderIdentity(event, meta) {
  if (meta) updateIdentity.set(event, { toolName: meta.toolName, serverId: meta.serverId, provenance: meta.provenance });
  return event;
}

export function hasExternalMcpServer(event) {
  const server = updateIdentity.get(event)?.serverId;
  return server !== undefined && server !== 'harness';
}

export function conflictingMcpIdentity(bound, event) {
  if (!bound) return false;
  if (event.mcpCall) return event.mcpCall !== bound;
  const meta = updateIdentity.get(event);
  if (!meta) return false;
  const match = qualifiedMcp.exec(bound);
  return !match || meta.provenance !== undefined && meta.provenance !== 'mcp' ||
    meta.serverId !== undefined && meta.serverId !== match[1] ||
    meta.toolName !== undefined && meta.toolName !== bound && meta.toolName !== match[2];
}

function contentText(c) {
  if (Array.isArray(c)) return c.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
  return asText(c);
}

/** Token counts of a whole run, from the result event only (per-step assistant usage does not add up to it). */
function tokens(o, style) {
  const u = o.usage || o.stats;
  if (!u) return {};
  // GigaCode's computeUsageFromMetrics can omit total_tokens. Cache is still included.
  const cache = style !== 'gigacode' && u.total_tokens == null ? num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens) : 0;
  const tokensIn = num(u.input_tokens ?? u.input_token_count ?? u.prompt_token_count) + cache;
  const tokensOut = num(u.output_tokens ?? u.output_token_count ?? u.candidates_token_count);
  const cacheRead = style === 'gigacode' ? includedCache(tokensIn, u.cache_read_input_tokens) : undefined;
  return tokensIn || tokensOut ? { tokensIn, tokensOut, ...(cacheRead !== undefined && { cacheRead }) } : {};
}

/** GigaCode /context measures the last prompt. Other launchers keep their existing step size. */
export function contextUsage(u, style = false) {
  const prompt = u.input_tokens ?? u.prompt_token_count;
  const input = num(prompt);
  const output = num(u.output_tokens ?? u.candidates_token_count);
  if (style === 'gigacode') {
    // createUsage() initializes split assistant blocks to zero before the measured block arrives.
    if (!isTokenCount(prompt) || (!input && !output)) return null;
    return { type: 'usage', contextTokens: input, input, output, cacheRead: includedCache(input, u.cache_read_input_tokens) };
  }
  const separateCache = style === true || style === 'separate-cache' || style === 'anthropic';
  const cacheRead = num(u.cache_read_input_tokens);
  const contextTokens = separateCache ? input + cacheRead + num(u.cache_creation_input_tokens) + output : input + output;
  return { type: 'usage', contextTokens, input, output, cacheRead };
}

function includedCache(input, count) {
  if (isTokenCount(count) && count <= input) return count;
}

// Both spellings occur even within one GigaCode ACP transcript. Cache
// reads are included in inputTokens. A missing measurement is not a zero.
export function acpCacheRead(usage) {
  const count = usage?.cachedReadTokens ?? usage?.cacheReadTokens;
  if (Number.isSafeInteger(count) && count >= 0 && count <= usage.inputTokens) return count;
}

// Saved CLI logs can contain the same message blocks as the headless
// stream. Reuse its decoder, without replaying any agent or tool calls.
export function recordedCliMessage(row) {
  const blocks = row?.message?.content;
  if (!Array.isArray(blocks) || row.message.parts || !['assistant', 'user'].includes(row.type)) return row;
  const parts = [];
  if (row.type === 'user') {
    for (const b of blocks) if (b?.type === 'text' && typeof b.text === 'string') parts.push({ text: b.text });
  }
  for (const event of normalize(row)) {
    if (event.type === 'text') parts.push({ text: event.text });
    if (event.type === 'tool_call') parts.push({ functionCall: {
      id: event.id, name: event.name, args: event.input, provenance: event.provenance,
    } });
    if (event.type === 'tool_result') parts.push({ functionResponse: {
      id: event.id, response: { output: event.output, error: event.isError },
    } });
  }
  if (!parts.length) return row;
  const result = row.type === 'user' && parts.every(p => p.functionResponse);
  return { ...row, type: result ? 'tool_result' : row.type, model: row.model ?? row.message.model,
    parentToolId: row.parent_tool_use_id, message: { ...row.message, parts } };
}

/** @returns {Array<object>} NormalizedEvents for one parsed stdout object. `state` lives for one turn. */
export function normalize(o, state = {}) {
  if (!o || typeof o !== 'object') return [{ type: 'meta', raw: o }];
  const out = [];
  const sid = o.session_id ?? o.sessionId;
  if (typeof sid === 'string' && sid && sid !== state.sessionId) {
    state.sessionId = sid;
    out.push({ type: 'session', id: sid });
  }
  const body = [];
  switch (o.type) {
    // --- system/init · assistant · user · result style ---
    case 'system':
      if (o.subtype === 'init') {
        const strings = (v) => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : x?.name)).filter((x) => typeof x === 'string') : []);
        const advertised = strings(o.tools);
        const directTools = advertised.filter(name => /^mcp__[\w.-]{1,96}__[\w.-]{1,128}$/.test(name)).slice(0, 512);
        body.push({
          type: 'init',
          model: o.model ?? null,
          slashCommands: strings(o.slash_commands),
          mcpServers: Array.isArray(o.mcp_servers) ? o.mcp_servers.map((s) => ({ name: String(s.name), status: String(s.status) })) : [],
          agents: strings(o.agents),
          version: o.qwen_code_version ?? o.agent_code_version ?? o.claude_code_version ?? o.version ?? null,
          ...(advertised.includes('skill') ? { nativeSkill: true } : {}),
          ...(directTools.length ? { directTools } : {}),
        });
      }
      break;
    case 'assistant': {
      const blocks = Array.isArray(o.message?.content) ? o.message.content : [{ type: 'text', text: contentText(o.message?.content) }];
      for (const b of blocks) {
        if (b?.type === 'text' && b.text && !state.streamedText) body.push({ type: 'text', text: b.text, delta: false });
        else if (b?.type === 'thinking' && b.thinking && !state.streamedText) body.push({ type: 'thought', text: b.thinking, delta: false });
        else if (b?.type === 'tool_use') {
          const call = unwrapToolCall(b.name, b.input);
          const mcpCall = providerMcpName(b.name, b._meta);
          body.push(withProviderIdentity({ ...(mcpCall && { mcpCall }), type: 'tool_call', id: String(b.id ?? ''), name: call.name,
            input: call.input ?? {}, ...(b._meta?.provenance === 'builtin' ? { provenance: 'builtin' } : {}) }, b._meta));
        }
      }
      // the main agent's context after this step (a built-in sub-agent's steps are its own context)
      if (o.message?.usage && !o.parent_tool_use_id) {
        const usage = contextUsage(o.message.usage, state.usageStyle);
        if (usage) body.push(usage);
      }
      break;
    }
    case 'user':
      for (const b of Array.isArray(o.message?.content) ? o.message.content : []) {
        if (b?.type === 'tool_result') body.push(withProviderIdentity({ type: 'tool_result', id: String(b.tool_use_id ?? ''),
          output: contentText(b.content), ...(Array.isArray(b.content) && b.content.length > 1 && { resultBlocks: b.content }),
          isError: b.is_error === true }, b._meta));
      }
      break;
    case 'stream_event': {
      // --include-partial-messages deltas (the full `assistant` event that follows is then skipped);
      // anything else (GigaCode goal_state) is ignored.
      const e = o.event || {};
      if (e.type === 'message_start') state.streamedText = false;
      if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
        state.streamedText = true;
        body.push({ type: 'text', text: e.delta.text, delta: true });
      } else if (e.type === 'content_block_delta' && e.delta?.type === 'thinking_delta') {
        state.streamedText = true;
        body.push({ type: 'thought', text: e.delta.thinking, delta: true });
      }
      return out.concat(body);
    }
    // --- Gemini style (its `init` only carries the session id, handled above) ---
    case 'message':
      if (o.role === 'assistant' || o.role === 'model') {
        const text = contentText(o.content);
        if (text) body.push({ type: 'text', text, delta: o.delta === true });
      }
      break;
    case 'thought':
    case 'thinking': {
      const text = contentText(o.content ?? o.text ?? [o.subject, o.description].filter(Boolean).join(': '));
      if (text) body.push({ type: 'thought', text, delta: o.delta === true });
      break;
    }
    case 'tool_use': {
      const call = unwrapToolCall(o.tool_name ?? o.name, o.parameters ?? o.input);
      const mcpCall = providerMcpName(o.tool_name ?? o.name, o._meta);
      body.push(withProviderIdentity({ ...(mcpCall && { mcpCall }), type: 'tool_call', id: String(o.tool_id ?? o.id ?? ''), name: call.name,
        input: call.input ?? {}, ...(o._meta?.provenance === 'builtin' ? { provenance: 'builtin' } : {}) }, o._meta));
      break;
    }
    case 'tool_result':
      body.push(withProviderIdentity({
        type: 'tool_result',
        id: String(o.tool_id ?? o.tool_use_id ?? ''),
        output: contentText(o.output ?? o.content ?? o.error?.message ?? ''),
        ...(Array.isArray(o.output ?? o.content) && (o.output ?? o.content).length > 1 && { resultBlocks: o.output ?? o.content }),
        isError: o.status === 'error' || o.status === 'failed' || o.is_error === true || !!o.error,
        ...(!['success', 'completed', 'error', 'failed'].includes(o.status) && o.is_error === undefined && { unconfirmed: true }),
      }, o._meta));
      break;
    case 'error':
      body.push({ type: 'error', text: asText(o.message ?? o.error?.message ?? o.error ?? 'error') });
      break;
    // --- both ---
    case 'result': {
      const isError = o.is_error === true || o.status === 'error' || (typeof o.subtype === 'string' && o.subtype.startsWith('error'));
      const text = typeof o.result === 'string' ? o.result : typeof o.response === 'string' ? o.response : isError && o.error ? asText(o.error.message ?? o.error) : null;
      body.push({ type: 'result', text, isError, ...tokens(o, state.usageStyle) });
      break;
    }
  }
  // events of a built-in sub-agent (started by the tool call parent_tool_use_id) stay out of the main chat
  const parent = o.parent_tool_use_id;
  if (parent && o.type !== 'result') for (const ev of body) ev.parentToolId = String(parent);
  out.push(...body);
  if (!out.length) out.push({ type: 'meta', raw: o });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Launchers
// ---------------------------------------------------------------------------------------------

// yargs/commander would read a prompt starting with "-" as a flag.
const argPrompt = (p) => (p.startsWith('-') ? ` ${p}` : p);
const fail = (message, errorCode) => { throw Object.assign(new Error(message), { status: 400, errorCode }); };
const exists = (p) => !!p && fs.existsSync(p);
// HARNESS_USER_SETTINGS: another file (tests: never the machine's own ~/.gigacode, whose mcp.excluded would leak in)
const userSettingsFile = () => process.env.HARNESS_USER_SETTINGS || path.join(os.homedir(), '.gigacode', 'settings.json');

// Diagnostic evidence only. Never feed debug text into prompts, grant an
// approval, or count an installed handler as a completed skill invocation.
export async function gigaHookActivity(session, profile) {
  const empty = { items: [] };
  const id = session.externalSessionId;
  if (profile?.launcher !== 'gigacode' || session.launcherId !== 'gigacode' ||
      (session.transport ?? profile.transport) !== 'acp' || session.origin || session.virtual ||
      !Number.isFinite(session.createdAt) || typeof id !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return empty;
  const root = path.dirname(profile.userSettingsPath || userSettingsFile());
  if (!path.isAbsolute(root) || /^[\\/]{2}/.test(root)) return empty;
  const dir = path.join(root, 'debug');
  const file = path.join(dir, id + '.txt');
  const cap = 128 * 1024;
  let handle;
  try {
    if (!(await fs.promises.lstat(dir)).isDirectory() || !samePath(await fs.promises.realpath(dir), dir)) return empty;
    const stat = await fs.promises.lstat(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) return empty;
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const opened = await handle.stat({ bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || !opened.isFile() || opened.nlink !== 1n ||
        !samePath(await fs.promises.realpath(file), file)) return empty;
    const size = Number(stat.size);
    const partial = size > cap * 2;
    const rows = new Map();
    const now = Date.now();
    for (const offset of partial ? [0, size - cap] : [0]) {
      const buffer = Buffer.alloc(partial ? cap : size);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      const lines = buffer.toString('utf8', 0, bytesRead).split(/\r?\n/);
      if (offset > 0) lines.shift();
      if (offset + bytesRead < size) lines.pop();
      const pending = new Set();
      for (const line of lines) {
        if (line.length > 320) continue;
        const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) \[DEBUG\] \[TRUSTED_HOOKS\] Hook ([\w.:@-]{1,96}) (started|ended) for event ([A-Za-z]{1,48})(?: \(\d{1,4}\/\d{1,4}\)|: (success|failed|failure))$/.exec(line);
        if (!match) continue;
        const [, time, name, action, event, outcome] = match;
        const at = Date.parse(time);
        if (!(at >= session.createdAt && at <= now)) continue;
        const key = name + '/' + event;
        if (action === 'started' && !outcome) {
          pending.add(key);
          const previous = rows.get(key);
          rows.set(key, { name, event, at, status: 'started', count: (previous?.count ?? 0) + 1 });
        } else if (action === 'ended' && outcome && pending.delete(key)) {
          const row = rows.get(key);
          if (at >= row.at) row.status = outcome === 'success' ? 'success' : 'failed';
        }
      }
    }
    return { items: [...rows.values()].slice(0, 64), partial: partial || rows.size > 64 };
  } catch { return empty; }
  finally { await handle?.close().catch(() => {}); }
}

/** A GigaCode settings file as an object ({} when it is missing or broken: the CLI goes on without it too). */
function readSettings(file, fallback = {}) {
  try {
    const settings = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : fallback;
  } catch {
    return fallback;
  }
}
function workspaceSettings(cwd) {
  if (!cwd) return {};
  try {
    const file = fs.realpathSync.native(path.join(cwd, '.gigacode', 'settings.json'));
    if (insidePath(fs.realpathSync.native(cwd), file) && fs.statSync(file).isFile()) return readSettings(file);
  } catch { /* missing or inaccessible */ }
  return {};
}

function gigacodeSettingsLayers(agentCfg, roots) {
  return [
    ['user', readSettings(agentCfg.userSettingsPath || userSettingsFile())],
    ...[...roots].reverse().map(dir => ['project', workspaceSettings(dir), dir]),
    ['agent', agentCfg.settings ?? {}],
  ];
}

export function hookPolicyOverride(agentCfg, access) {
  if (agentCfg.userHooks === false) return { source: 'agent' };
  if (access && (!access.trusted || access.hooks === 'off')) return { source: 'project' };
  return null;
}

function disabledHooksLayer(agentCfg, access, layers) {
  const enforced = hookPolicyOverride(agentCfg, access);
  if (enforced) return enforced;
  for (const [source, settings, scope] of [...layers].reverse()) {
    if (typeof settings.disableAllHooks === 'boolean') return settings.disableAllHooks ? { source, scope } : null;
  }
  return null;
}

function gigacodeHookSnapshot(agentCfg, cwd, access, withRevision) {
  const layers = gigacodeSettingsLayers(agentCfg, projectSettingRoots(cwd));
  const disabledBy = disabledHooksLayer(agentCfg, access, layers);
  const revision = withRevision ? createHash('sha256').update(JSON.stringify([
    disabledBy, layers.map(([, settings]) => [settings.disableAllHooks, settings.hooks]),
  ])).digest('hex') : undefined;
  return { disabled: !!disabledBy, revision };
}

const hookEventName = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const extensionFolderName = /^[a-z0-9][a-z0-9_.-]{0,79}$/i;
const extensionHookBytes = 64 * 1024;

// Never run a command, expand variables or probe arbitrary paths from settings.
// Only inspect direct children of the declaring profile's own hooks directory.
function hookHandlers(groups, root) {
  const handlers = [];
  const identifier = value => typeof value === 'string' && /^[a-z][a-z0-9._:-]{0,79}$/i.test(value) &&
    !/^(?:gh[pousr]_|github_pat_|sk-|AKIA|Bearer|Basic)/i.test(value);
  for (const group of groups) {
    for (const entry of Array.isArray(group?.hooks) ? group.hooks : [group]) {
      if (typeof entry?.command !== 'string' || !entry.command.trim()) continue;
      const info = {};
      const label = [entry.name, entry.id, group.name, group.id].find(identifier);
      if (label) info.name = label;
      if (entry.enabled === false || entry.disabled === true || group.enabled === false || group.disabled === true) info.disabled = true;
      const script = /^(?:node(?:\.exe)?\s+)?(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s|$)/i.exec(entry.command.trim());
      const file = script && (script[1] || script[2] || script[3]);
      if (root && file && path.isAbsolute(file) && !/^[\\/]{2}/.test(file) &&
          /^[a-z][\w.-]{0,70}\.(?:[cm]?js|ps1|py|sh)$/i.test(path.basename(file)) &&
          samePath(path.dirname(file), path.join(root, 'hooks'))) {
        try {
          if (samePath(root, fs.realpathSync.native(root)) && fs.lstatSync(path.join(root, 'hooks')).isDirectory()) {
            const stat = fs.lstatSync(file, { throwIfNoEntry: false });
            if (!stat || stat.isFile()) {
              info.fileState = stat ? 'present' : 'missing';
              const stem = path.parse(file).name;
              if (!label && identifier(stem)) info.name = stem;
            }
          }
        } catch { /* An inaccessible file is not proof of a missing hook. */ }
      }
      handlers.push(info);
      if (handlers.length === 64) return handlers;
    }
  }
  return handlers;
}

function unlinkedExtensionFile(home, parts) {
  let file = home;
  for (const [index, part] of parts.entries()) {
    file = path.join(file, part);
    const stat = fs.lstatSync(file, { bigint: true });
    const last = index === parts.length - 1;
    if (last ? !stat.isFile() || stat.nlink !== 1n : !stat.isDirectory()) return null;
    if (!samePath(file, fs.realpathSync.native(file))) return null;
    if (last) return { file, stat };
  }
  return null;
}

function extensionHookEvents(home, root) {
  const parts = [...root, 'hooks', 'hooks.json'];
  const selected = unlinkedExtensionFile(home, parts);
  if (!selected || selected.stat.size > BigInt(extensionHookBytes)) return [];
  const { file, stat } = selected;
  const matches = (current) => current?.isFile() && current.nlink === 1n && current.dev === stat.dev &&
    current.ino === stat.ino && current.size === stat.size && current.ctimeNs === stat.ctimeNs && current.mtimeNs === stat.mtimeNs;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!matches(fs.fstatSync(fd, { bigint: true })) || !matches(unlinkedExtensionFile(home, parts)?.stat)) return [];
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (length !== Number(stat.size) || !matches(fs.fstatSync(fd, { bigint: true })) ||
        !matches(unlinkedExtensionFile(home, parts)?.stat)) return [];
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
    const hooks = parsed?.hooks;
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return [];
    return Object.entries(hooks).filter(([event, groups]) =>
      hookEventName.test(event) && Array.isArray(groups) && groups.some(group =>
        typeof group?.matcher === 'string' && Array.isArray(group.hooks) && group.hooks.some(handler =>
          typeof handler?.type === 'string' && !!handler.type.trim() &&
          typeof handler.command === 'string' && !!handler.command.trim())))
      .slice(0, 64).map(([event, groups]) => {
        const handlers = hookHandlers(groups.filter(g => typeof g?.matcher === 'string' && Array.isArray(g.hooks)), path.join(home, ...root));
        return { event, ...(handlers.some(h => h.name || h.disabled) && { handlers }) };
      });
  } finally { fs.closeSync(fd); }
}

function declaredExtensionHooks(agentCfg, skills, disabled) {
  const allowed = Array.isArray(agentCfg.localSkillPacks) ? new Set(agentCfg.localSkillPacks) : null;
  if (!allowed?.size || !skills.length) return [];
  const home = os.homedir();
  const personal = path.join(home, '.gigacode', 'extensions');
  const seen = new Set();
  const declarations = [];
  for (const skill of skills) {
    const [pack, folder, name, filename, ...extra] = path.relative(personal, skill.file).split(path.sep);
    if (!allowed.has(pack) || seen.has(pack) || !extensionFolderName.test(pack) || folder !== 'skills' ||
        !name || !extensionFolderName.test(name) || filename !== 'SKILL.md' || extra.length) continue;
    const root = ['.gigacode', 'extensions', pack];
    try {
      if (!samePath(home, fs.realpathSync.native(home))) return [];
      if (!unlinkedExtensionFile(home, [...root, 'skills', name, 'SKILL.md']) ||
          !unlinkedExtensionFile(home, [...root, 'gigacode-extension.json'])) continue;
      seen.add(pack);
      for (const row of extensionHookEvents(home, root)) {
        declarations.push({ extension: pack, ...row, state: disabled ? 'disabled' : 'declared' });
      }
    } catch { /* Missing, malformed or replaced optional declaration. */ }
  }
  return declarations;
}

/** Describe optional facilities without starting a provider or disclosing hook commands, MCP URLs or credentials. */
export function gigacodeFacilities({ agentCfg, session, cwd = session?.cwd, projectDirs, extensions = false, hookAccess, extensionSkills = [] }) {
  const roots = projectSettingRoots(cwd);
  const project = roots.filter(dir => !extensions || !projectDirs || projectDirs.some(scope => insidePath(scope, dir)));
  const allLayers = gigacodeSettingsLayers(agentCfg, roots);
  const layers = allLayers.filter(([source, , scope]) => source !== 'project' || project.includes(scope));
  const hooks = new Map();
  const disabledBy = disabledHooksLayer(agentCfg, hookAccess, allLayers);
  for (const [source, settings, scope] of layers) {
    for (const [event, handlers] of Object.entries(settings.hooks ?? {})) {
      if (hookEventName.test(event) && Array.isArray(handlers) && handlers.length) {
        const id = (extensions && scope ? scope : source) + '/' + event;
        const root = source === 'user' ? path.dirname(agentCfg.userSettingsPath || userSettingsFile())
          : scope && path.join(scope, '.gigacode');
        hooks.set(id, extensions ? { id, source, scope: scope ?? null, event, handlers: hookHandlers(handlers, root) }
          : { source, event });
      }
    }
  }
  const observedCommands = session?.providerCommands;
  const commandNames = (observedCommands?.names ?? []).filter(name => typeof name === 'string' && /^\/?[\w.:-]{1,96}$/.test(name));
  const hookRows = [...hooks.values()].map(hook => ({ ...hook, identity: 'unknown', state: disabledBy ? 'disabled' : 'configured',
    ...(extensions && disabledBy && { disabledBy }) }));
  if (extensions) hookRows.push(...declaredExtensionHooks(agentCfg, extensionSkills, !!disabledBy));
  return {
    hooks: hookRows,
    commands: observedCommands ? { turn: observedCommands.turn, names: commandNames } : null,
    localCommands: facilityNames(facilityDirs(agentCfg, cwd, 'commands', extensions ? project : undefined),
      { nested: true, observed: commandNames.map(name => name.replace(/^\//, '')), includeObservedOnly: false, includePath: extensions }),
    profiles: facilityNames(facilityDirs(agentCfg, cwd, 'agents', extensions ? project : undefined),
      { observed: session?.providerProfiles ?? [], includePath: extensions }),
    ...(extensions ? { mcpLayers: layers.filter(([source]) => source !== 'agent').map(([, settings]) => settings),
      mcpDefinitions: layers.flatMap(([source, settings, scope]) => settingsMcpNames(settings)
      .filter((name) => name !== 'harness' && /^[\w.:-]{1,96}$/.test(name)).map((name) => {
        const definition = !Array.isArray(settings.mcpServers) && (settings.mcpServers ?? settings.mcp?.servers)?.[name];
        const transport = definition?.transport ?? definition?.type ??
          (definition?.url || definition?.httpUrl ? 'http' : definition?.command ? 'stdio' : null);
        const excluded = [...listAt(settings, 'mcp.excluded'), ...listAt(settings, 'excludeMCPServers')].includes(name);
        return { name, source, scope: scope ?? null, definition,
          transport: /^(?:http|streamable-http|sse)$/i.test(transport) ? 'http' : transport === 'stdio' ? 'stdio' : null,
          enabled: definition?.enabled !== false && !excluded };
      })) } : {}),
    plugins: { identity: 'unknown' },
    mcp: (session?.mcpStatus ?? []).filter(({ name }) => typeof name === 'string' && /^[\w.:-]{1,96}$/.test(name) &&
      (name === 'harness' || !restrictedMcp(session, agentCfg, name)))
      .map(({ name, status }) => ({ name, status: ['connected', 'configured', 'disconnected', 'failed'].includes(status) ? status : 'unknown' })),
  };
}
const settingsMcpNames = (settings) => Array.isArray(settings.mcpServers)
  ? settings.mcpServers.filter((name) => typeof name === 'string') : Object.keys(settings.mcpServers || settings.mcp?.servers || {});
/** The value at a dotted key («tools.exclude») of a settings object, as a list ([] when it is not one). */
const listAt = (obj, key) => {
  const v = key.split('.').reduce((o, k) => o?.[k], obj);
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
};

/** The CLI of this agent reads mcpServersFrom itself (GigaCode and ~/.gigacode/settings.json): no copy is needed. */
export function cliReadsMcpFile(config, agentCfg) {
  const from = process.env.CONSOLE_MCP_SETTINGS || config.mcpServersFrom;
  if ((agentCfg?.launcher || 'gigacode') !== 'gigacode' || !from) return false;
  const norm = (f) => {
    const file = path.resolve(f.replace(/^~(?=$|[\\/])/, os.homedir()));
    return process.platform === 'win32' ? file.toLowerCase() : file;
  };
  return norm(String(from)) === norm(agentCfg.userSettingsPath || userSettingsFile());
}

/**
 * The MCP servers a run of the CLI gets, merged as the CLI merges its settings (the person's ~/.gigacode/settings.json,
 * the workspace's .gigacode/settings.json, the run file), minus mcp.excluded. ACP reports no MCP status at all: this is
 * what a chat can list (its status comes from what the harness sees the agent use).
 */
export function runMcpNames({ settingsPath, cwd, userSettingsPath } = {}) {
  const run = settingsPath ? readSettings(settingsPath) : {};
  const user = readSettings(userSettingsPath || userSettingsFile());
  const layers = [user, ...projectSettingRoots(cwd).reverse().map(workspaceSettings), run];
  const excluded = new Set([...(Array.isArray(run.mcp?.excluded) ? [] : mcpSettingExclusions(user)),
    ...layers.slice(1).flatMap(mcpSettingExclusions)]);
  return [...nativeMcpDefinitions(layers)].filter(([name, def]) => name === 'harness' ||
    (def !== false && !excluded.has(name))).map(([name]) => name);
}

/** The person's own mcp.excluded (and the legacy top-level excludeMCPServers the CLI migrates into it). */
const mcpSettingExclusions = (settings = {}) => [...listAt(settings, 'mcp.excluded'), ...listAt(settings, 'excludeMCPServers')];

function userMcpExcluded(file = userSettingsFile()) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    return mcpSettingExclusions(s);
  } catch {
    return [];
  }
}

export function profileMcpExclusions(agentCfg) {
  const key = agentCfg?.mcpExcludeKey;
  return [...(agentCfg?.mcpExclude || []), ...mcpSettingExclusions(agentCfg?.settings),
    ...(key ? listAt(agentCfg?.settings, key) : [])];
}

/** Per-session settings.json for the Gemini-CLI family. Never contains the CLI's `permissions` block. */
/**
 * agents.<id>.mcpExclude under agents.<id>.mcpExcludeKey (default "mcp.excluded": on the target, 2026-11-25, GigaCode
 * honours only that key — a top-level "excludeMCPServers" in a run file was ignored and every server started):
 * servers the harness runs do not start — GigaCode merges the user's settings.json, so a server missing from the run
 * file still starts without it.
 */
function mcpExclusion(agentCfg, rest, cwd) {
  // an old config's explicit "excludeMCPServers" is the key GigaCode ignores: it keeps meaning «exclude», under mcp.excluded
  const key = !agentCfg.mcpExcludeKey || agentCfg.mcpExcludeKey === 'excludeMCPServers' ? 'mcp.excluded' : agentCfg.mcpExcludeKey;
  const own = [...(agentCfg.mcpExclude || []), ...(key === 'mcp.excluded' ? mcpSettingExclusions(rest) : listAt(rest, key))]
    .filter((x) => x !== 'harness');
  if (!own.length) return {};
  // the run file's list replaces the user's mcp.excluded instead of adding to it: a server the person switched off in
  // ~/.gigacode/settings.json (java-lsp, 120 s to start) came back in every harness run and held session/new for 120 s
  // …and a workspace's own .gigacode/settings.json list (the run file is above it too)
  const list = key === 'mcp.excluded' ? [...new Set([...own, ...userMcpExcluded(agentCfg.userSettingsPath),
    ...projectSettingRoots(cwd).flatMap(dir => {
      const project = workspaceSettings(dir);
      return [...listAt(project, key), ...listAt(project, 'excludeMCPServers')];
    })])].filter((x) => x !== 'harness') : own;
  const [head, ...tail] = key.split('.');
  if (!tail.length) return { [head]: list };
  const obj = { ...(rest[head] || {}) };
  let cur = obj;
  for (const k of tail.slice(0, -1)) cur = cur[k] = { ...(cur[k] || {}) };
  cur[tail.at(-1)] = list;
  return { [head]: obj };
}

/** Global agent exclusions. Integration roles only select backends. */
export function managedMcpDeny(config, definitions = serverDefs(config)) {
  const disabled = new Set(config.mcpDisabled ?? []);
  for (const [name, def] of Object.entries(definitions)) {
    if (name !== def.agentName) continue;
    if (def.agentEnabled === false || (def.agentEnabled !== true &&
        (def.providerShadow ? def.providerEnabled === false : !def.managedEnabled))) disabled.add(name);
  }
  return [...disabled].filter((name) => name !== 'harness' && !name.startsWith('user:'));
}

export function mcpSessionRole(session) {
  if (session?.sddParticipant?.stage === 'research') return 'researcher';
  if (session?.workflowVerifier || session?.sddParticipant?.stage === 'review' || session?.role === 'reviewer') return 'reviewer';
  if (session?.workflow?.intent === 'draft-sdd') return 'analyst';
  if (session?.investigationOnly) return 'researcher';
  return session?.role;
}

export function roleMcpExclusions(config, session) {
  const policies = config.orchestration?.mcpRoleExclude || {};
  const role = mcpSessionRole(session);
  const list = policies[role];
  return Array.isArray(list) ? list.filter((name) => typeof name === 'string' && name !== 'harness') : [];
}

/** A hard team policy is separate from the legacy list of connections deferred until mcp_enable. */
function teamMcpDeny(config, session) {
  const list = config.orchestration?.mcpRoleExclude?.team;
  return session?.parentId && Array.isArray(list) ? list.filter(name => typeof name === 'string' && name !== 'harness') : [];
}

export function routedCoordinator(session) {
  return !!(session?.routingId && session.role === 'coordinator' && session.readOnly);
}

export const ROOT_EDITORS = Object.freeze(['write_file', 'edit', 'replace', 'apply_patch']);

// Do not accept conflicting aliases: providers and transcript renderers prefer
// different names for the same path. A patch can affect several files.
export function editorTargets(name, input) {
  if (!ROOT_EDITORS.includes(name) || !input || typeof input !== 'object' || Array.isArray(input)) return [];
  const paths = ['path', 'file_path', 'absolute_path', 'filePath'].filter(k => Object.hasOwn(input, k)).map(k => input[k]);
  if (paths.some(p => typeof p !== 'string' || !p.trim() || p !== paths[0])) return [];
  if (name !== 'apply_patch') return paths.length ? [paths[0]] : [];
  const bodies = ['patch', 'input', 'patchText'].filter(k => Object.hasOwn(input, k)).map(k => input[k]);
  if (!bodies.length) return paths.length ? [paths[0]] : [];
  if (bodies.length !== 1 || typeof bodies[0] !== 'string') return [];
  const lines = bodies[0].trim().split(/\r?\n/);
  if (lines.shift() !== '*** Begin Patch' || lines.pop() !== '*** End Patch') return [];
  const targets = new Set();
  for (const line of lines) {
    if (!line.startsWith('***')) continue;
    const header = /^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/.exec(line);
    if (!header || !header[1].trim() || (paths.length && paths[0] !== header[1])) return [];
    targets.add(header[1]);
  }
  return [...targets];
}

export function implementationWorkflow(session) {
  return session?.workflow?.harness === true &&
    ['implement-sdd', 'implement-description'].includes(session.workflow.intent) &&
    !session.workflowVerifier && !session.sddParticipant && !session.targetRepair &&
    !session.blindReview && !session.independentReview && !session.reconciliation &&
    !session.archived && !session.interrupted && !session.startBlocked && !session.continuedTo;
}

// The shell and the editors have independent user and project rules.
export function rootNativeTools(session, agentCfg) {
  if (session?.fullReview && session.role === 'worker' && session.plan?.reviewChecks && session.plan.access === 'read' &&
      session.readOnly && session.parentId && !session.workflowVerifier && !session.acpRecovery && !session.investigationOnly &&
      agentCfg?.launcher === 'gigacode' && agentCfg.enabled !== false && (session.transport ?? agentCfg.transport) === 'acp') {
    return nativeFileTools(session, agentCfg).filter(name => name === 'run_shell_command');
  }
  if (session?.fullReview && session.role === 'reviewer' && session.reviewAttempt && session.parentId &&
      !session.readOnly && !session.workflowVerifier && !session.stopping && !session.acpRecovery &&
      !session.investigationOnly && agentCfg?.launcher === 'gigacode' && agentCfg.enabled !== false &&
      (session.transport ?? agentCfg.transport) === 'acp') {
    // Independent task reviews use the same check-only tool set as review nodes.
    return nativeFileTools(session, agentCfg).filter(name => name === 'run_shell_command');
  }
  const implementation = implementationWorkflow(session);
  if (session?.workflow && !implementation) return [];
  // A shell at the common root cannot be confined to an explicit subset of projects.
  if (implementation && session.atRoot && session.workRoute?.workspaceIds?.length) return [];
  if (session?.fullProjectLead && session.role === 'coordinator' && !session.parentId &&
      session.workRoute?.executionMode === 'team' && !session.readOnly && !session.stopping && !session.investigationOnly &&
      !session.acpRecovery && session.approvalMode !== 'plan' && agentCfg?.launcher === 'gigacode' &&
      agentCfg.enabled !== false && (session.transport ?? agentCfg.transport) === 'acp') return nativeFileTools(session, agentCfg);
  if (session?.role === 'worker' && (session.fullTeamWriter && session.plan?.access === 'write' ||
      session.fullDirectWriter && !session.plan && session.writerRoot && !session.workflow) &&
      session.parentId && !session.readOnly && !session.acpRecovery && !session.investigationOnly &&
      !session.stopping && session.approvalMode !== 'plan' && agentCfg?.launcher === 'gigacode' && agentCfg.enabled !== false &&
      (session.transport ?? agentCfg.transport) === 'acp') return nativeFileTools(session, agentCfg);
  if (!routedCoordinator(session) || !session.atRoot || session.kind !== 'chat' || session.parentId ||
      agentCfg?.launcher !== 'gigacode' || agentCfg.enabled === false || (session.transport ?? agentCfg.transport) !== 'acp' ||
      session.virtual || session.archived || session.origin || session.profile || (session.taskId && !implementation) ||
      session.plan || session.orchestrationPlan || session.workRoute?.state !== 'ready' ||
      session.workRoute.planId || session.workRoute.targets?.length || session.workRoute.executionMode === 'plan' ||
      session.approvalMode === 'plan' || session.investigationOnly || session.workflowVerifier ||
      session.sddParticipant || session.sddImplementationOwner || session.targetRepair || session.blindReview ||
      session.acpRecovery || session.interrupted || session.startBlocked || session.stopping || session.continuedTo ||
      session.continuityRootId || session.reconciliation || (session.workRoute.taskId && !implementation) ||
      (session.workAssessment?.turn === session.turnCount && session.workAssessment?.result?.state && session.workAssessment.result.state !== 'ready')) return [];
  return nativeFileTools(session, agentCfg);
}

function nativeFileTools(session, agentCfg) {
  const mode = session.delegatedApprovalMode ?? session.approvalMode ?? agentCfg.approvalMode;
  if (!FULL_ACCESS_MODES.includes(mode) || agentCfg.approvalModes?.length && !agentCfg.approvalModes.includes(mode)) return [];
  const rules = ['tools.exclude', 'excludeTools', 'permissions.deny', 'permissions.ask'];
  if (agentCfg.toolsExcludeKey) rules.push(agentCfg.toolsExcludeKey);
  const layers = [agentCfg.settings, ...inheritedMcpSettings({ agentCfg, cwd: session.cwd })];
  const restricted = new Set(layers.flatMap(layer => rules.flatMap(key => listAt(layer, key)))
    .map(rule => rule.trim().toLowerCase().split(/[\s(:]/, 1)[0]));
  if (restricted.has('*')) return [];
  return ['run_shell_command', ...ROOT_EDITORS].filter(name => !restricted.has(name));
}

export function rootShellAllowed(session, agentCfg) {
  return rootNativeTools(session, agentCfg).includes('run_shell_command');
}

export function restrictedMcp(session, agentCfg, server) {
  if (server && session?.plan?.access === 'read' && session.readOnly && session.parentId &&
      session.role === 'worker' && (!session.profile || session.plan.reviewChecks) && !session.workflow && !session.acpRecovery &&
      !session.investigationOnly && !session.workflowVerifier && !session.sddParticipant && !session.reconciliation &&
      !session.blindReview && !session.independentReview && (session.approvalMode === 'default' ||
        session.plan.reviewChecks && FULL_ACCESS_MODES.includes(session.approvalMode)) &&
      agentCfg?.launcher === 'gigacode' && (session.transport ?? agentCfg.transport) === 'acp' &&
      session.plan.sharedMcp?.includes(server)) return false;
  // A routed lead cannot edit a non-repository root. That filesystem boundary
  // is independent of its own GigaCode profile's permitted MCP connections.
  // Never borrow a worker's project settings, or relax plan/recovery scopes.
  if (agentCfg?.launcher === 'gigacode' && routedCoordinator(session) && session.atRoot && !session.parentId &&
      session.workRoute?.state === 'ready' && session.workRoute.executionMode !== 'plan' &&
      ['default', 'auto-edit', 'auto', 'auto-full'].includes(session.delegatedApprovalMode) &&
      session.approvalMode !== 'plan' && !session.investigationOnly && !session.acpRecovery &&
      !session.reconciliation && !session.workflowVerifier && !session.sddParticipant &&
      !session.plan && session.workflow?.intent !== 'draft-sdd') return false;
  return !!(session?.readOnly || session?.role === 'reviewer' && !session.reviewAttempt || session?.plan?.access === 'read' ||
    session?.investigationOnly || session?.workflowVerifier || session?.sddParticipant || session?.workflow?.intent === 'draft-sdd' ||
    (session?.workflow?.harness && (session.atRoot || session.role === 'coordinator')) ||
    (session && (session.approvalMode ?? agentCfg?.approvalMode) === 'plan'));
}

export function canRequestMcp(config, session, name) {
  if (name === 'harness') return false;
  const agentCfg = config.agents[session.agent];
  return resolveMcpAccess(config, { session, agentCfg, cwd: session.cwd }).permission(name, { request: true }).available;
}

function excludedForActor(config, session, name, agent, workspaces) {
  return session?.mcpDisabled?.includes(name) || teamMcpDeny(config, session).includes(name) || roleMcpExclusions(config, session).includes(name) ||
    profileMcpExclusions(agent).includes(name) || userMcpExcluded(agent?.userSettingsPath).includes(name) ||
    workspaces.some(settings => mcpSettingExclusions(settings).includes(name));
}

/** Availability for a fixed server-side integration operation, without granting a CLI connection. */
export function canReadThroughMcp(config, session, name, { definitions = serverDefs(config) } = {}) {
  const definition = definitions[name];
  if (!name || name === 'harness' || !definition?.enabled) return false;
  const project = projectSettingRoots(session.cwd).map(workspaceSettings);
  // Deferred native loading has no bearing on an authorized, mediated operation.
  return ![name, definition.agentName].filter(Boolean).some(ref =>
    excludedForActor(config, session, ref, config.agents[session.agent], project));
}

function inheritedMcpSettings({ agentCfg, cwd } = {}) {
  return [readSettings(agentCfg?.userSettingsPath || userSettingsFile()), ...projectSettingRoots(cwd).reverse().map(workspaceSettings)];
}

export function inheritedMcpNames(scope) {
  return new Set(inheritedMcpSettings(scope).flatMap(settingsMcpNames));
}

/** A host connection contributes only public transport parameters. Authenticated agent definitions are explicit. */
export function publicAgentMcp(def) {
  if (Object.keys(def.headers ?? {}).length || Object.keys(def.env ?? {}).length ||
      /\$\{(?:env|secret):|\$secret:/.test(JSON.stringify([def.command, def.args, def.url]))) return null;
  if (def.transport === 'http') {
    const url = typeof def.url === 'string' && URL.parse(def.url);
    return url && ['http:', 'https:'].includes(url.protocol) && !url.search && !url.hash && !url.username && !url.password
      ? { name: def.agentName, url: def.url } : null;
  }
  // An arbitrary argv might contain a private option or token. It belongs in an explicit agent definition.
  if (!def.command || (def.args?.length && def.agentEnabled !== true)) return null;
  return { name: def.agentName, command: def.command, ...(def.args?.length ? { args: def.args } : {}) };
}

function nativeMcpDefinitions(layers) {
  const native = new Map();
  for (const settings of layers) {
    for (const name of settingsMcpNames(settings)) {
      const entry = (settings.mcpServers ?? settings.mcp?.servers)?.[name];
      native.set(name, entry?.enabled === false ? false : entry ?? true);
    }
  }
  return native;
}

/** Keep inherited CLI connections in their own settings layer; only injected definitions enter runServers. */
export function resolveMcpAccess(config, { session, agentCfg, cwd = session?.cwd, cliReadsFile = false, definitions, inheritedSettings } = {}) {
  const defs = definitions ?? serverDefs(config);
  const layers = inheritedSettings ?? (agentCfg ? inheritedMcpSettings({ agentCfg, cwd }) : []);
  const native = nativeMcpDefinitions(layers);
  if (cliReadsFile && !agentCfg) for (const name of Object.keys(serversFromFile(config).servers)) native.set(name, true);
  const hardDeny = new Set(managedMcpDeny(config, defs));
  const userDeny = new Set(mcpSettingExclusions(layers[0]));
  const projectDeny = new Set(layers.slice(1).flatMap(mcpSettingExclusions));
  const profileDeny = new Set(profileMcpExclusions(agentCfg));
  const roles = new Set(roleMcpExclusions(config, session));
  const teamDeny = new Set(teamMcpDeny(config, session));
  const sessionDeny = new Set(session?.mcpDisabled ?? []);
  // ACP learns loadSession only after process startup. A server deferred here could require
  // abandoning the worker's session. Load eligible servers on its first launch instead.
  const deferred = new Set((session?.transport ?? agentCfg?.transport) === 'acp' ? [] : config.orchestration?.subagentMcpExclude ?? []);
  const explicit = { ...config.agentMcpServers, ...agentCfg?.settings?.mcpServers };
  const injected = Object.create(null);
  for (const [name, def] of Object.entries(defs)) {
    if (def.origin !== 'local' || def.providerShadow || name !== def.agentName || native.has(name) || Object.hasOwn(explicit, name)) continue;
    const projected = publicAgentMcp(def);
    if (projected) injected[name] = projected;
  }
  for (const [name, def] of Object.entries(explicit)) {
    if (!native.has(name) && def && !Array.isArray(def) && typeof def === 'object' && def.enabled !== false) injected[name] = def;
  }
  function permission(name, { request = false } = {}) {
    let permissionReason = null;
    if (typeof name !== 'string' || name === 'harness' || name in Object.prototype || name.startsWith('user:')) permissionReason = 'system_or_alias';
    else if (hardDeny.has(name)) permissionReason = 'globally_disabled';
    else if (native.get(name) === false || explicit[name]?.enabled === false) permissionReason = 'source_disabled';
    else if (projectDeny.has(name)) permissionReason = 'project_excluded';
    else if (userDeny.has(name)) permissionReason = 'user_excluded';
    else if (teamDeny.has(name)) permissionReason = 'team_excluded';
    else if (roles.has(name)) permissionReason = 'role_excluded';
    else if (restrictedMcp(session, agentCfg, name)) permissionReason = 'session_restricted';
    else if (profileDeny.has(name)) permissionReason = 'profile_excluded';
    else if (sessionDeny.has(name)) permissionReason = 'session_disabled';
    else if (!native.has(name) && !Object.hasOwn(injected, name)) permissionReason = 'not_agent_connection';
    else if (!request && session?.parentId && deferred.has(name) && !session.mcpInclude?.includes(name)) permissionReason = 'on_request';
    return { available: !permissionReason, permissionReason: permissionReason ?? 'available' };
  }
  const runServers = Object.create(null);
  for (const [name, def] of Object.entries(injected)) if (permission(name).available) runServers[name] = def;
  const excluded = new Set([...hardDeny, ...roles, ...profileDeny, ...userDeny, ...projectDeny, ...teamDeny, ...sessionDeny]);
  if (session?.parentId) for (const name of deferred) if (!session.mcpInclude?.includes(name)) excluded.add(name);
  for (const name of new Set([...native.keys(), ...Object.keys(explicit), ...Object.keys(injected)])) {
    if (!permission(name).available) excluded.add(name);
  }
  excluded.delete('harness');
  return { permission, runServers, declaredNames: [...new Set([...native.keys(), ...Object.keys(injected)])],
    definitionOf: name => native.get(name) ?? injected[name],
    projectionOf: name => Object.hasOwn(injected, name) ? injected[name] : null, excludedNames: [...excluded] };
}

export function agentMcpServersFor(config, scope) {
  return resolveMcpAccess(config, scope).runServers;
}
/** chatRecording false: the harness's own helper runs (model discovery, commit messages) leave no CLI chat record.
 * `harnessTimeoutMs` (mcp.harnessTimeoutMs) is how long the CLI waits for the harness server: `worker_run` waits for a
 * whole sub-agent run. */
/**
 * `names` added to the CLI's tool exclusion (agents.<id>.toolsExcludeKey, default «tools.exclude»), keeping its own: the
 * run file is above the person's and the workspace's settings, so their lists are carried over, not replaced.
 */
function toolExclusion(agentCfg, rest, names, cwd) {
  const key = agentCfg.toolsExcludeKey || 'tools.exclude';
  names = [...listAt(readSettings(agentCfg.userSettingsPath || userSettingsFile()), key),
    ...projectSettingRoots(cwd).flatMap(dir => listAt(workspaceSettings(dir), key)), ...names];
  const [head, ...tail] = key.split('.');
  if (!tail.length) return { [head]: [...new Set([...(rest[head] || []), ...names])] };
  const obj = { ...(rest[head] || {}) };
  let cur = obj;
  for (const k of tail.slice(0, -1)) cur = cur[k] = { ...(cur[k] || {}) };
  cur[tail.at(-1)] = [...new Set([...(cur[tail.at(-1)] || []), ...names])];
  return { [head]: obj };
}

export function sessionSettings({ agentCfg, harnessMcp, agentMcpServers, chatRecording = true, harnessTimeoutMs = 3600000, noBuiltinAgent = false, session = null, managedMcpDeny: hardDeny = [], acpRecovery = false, rootShell = false, rootEditors = [] }) {
  // `agents` (modelGrades/allowedGrades) is the HARNESS's own grade table: the CLI would validate every id against
  // its account catalogue and refuse to start on a mismatch. The harness picks the sub-agent model itself.
  const { permissions: _own, agents, mcpServers, ...rest } = agentCfg.settings || {};
  if (agentCfg.launcher === 'gigacode' && agents) {
    const limits = Object.entries(agents).filter(([key]) => key === 'maxParallelAgents' || key === 'maxParallelAgentsByModel');
    if (limits.length) rest.agents = Object.fromEntries(limits);
  }
  // GigaCode merges `mcpServers` from the run file with the user's ~/.gigacode/settings.json; the same keys win, so the
  // harness entry is added on top. Never write a whole server list here: a `servers` sibling key is ignored by the CLI,
  // and `trust: true` on a stdio server denies every tool call headlessly.
  const harness = { ...harnessMcp };
  delete harness.trust;
  const coordinator = !!session?.investigationOnly || !!session?.workflowVerifier || !!session?.sddParticipant || routedCoordinator(session) || session?.workflow?.intent === 'draft-sdd' || (session?.workflow?.harness && (session.atRoot || session.role === 'coordinator'));
  const restrictMcp = acpRecovery || restrictedMcp(session, agentCfg);
  const excludedBySession = name => acpRecovery || restrictedMcp(session, agentCfg, name);
  const scopedMcpDeny = restrictMcp ? [
    ...Object.keys(agentMcpServers || {}),
    ...settingsMcpNames({ mcpServers }),
    ...settingsMcpNames(readSettings(agentCfg.userSettingsPath || userSettingsFile())),
    ...projectSettingRoots(session?.cwd).flatMap(dir => settingsMcpNames(workspaceSettings(dir))),
  ].filter((name) => name !== 'harness' && excludedBySession(name)) : [];
  const deny = [...hardDeny, ...scopedMcpDeny];
  const inherited = inheritedMcpNames({ agentCfg, cwd: session?.cwd });
  const exclusion = mcpExclusion(deny.length
    ? { ...agentCfg, mcpExcludeKey: 'mcp.excluded', mcpExclude: [...deny, ...(agentCfg.mcpExclude || []), ...(rest.mcp?.excluded || [])] }
    : agentCfg, rest, session?.cwd);
  // sub-agents through the harness (orchestration.subagents «harness»): the CLI's own `agent` tool is switched off, so
  // the agent cannot slip past the rule into an invisible, sandboxed built-in sub-agent (agents.<id>.toolsExcludeKey)
  const native = session?.workspaceFence && !acpRecovery ? rootNativeTools(session, agentCfg) : [];
  const shell = rootShell === true && native.includes('run_shell_command');
  // GigaCode also applies write_file exclusions to shell commands that write.
  const excludedEditors = ROOT_EDITORS.filter(name => !native.includes(name) || !rootEditors.includes(name));
  const denied = session?.workspaceFence ? ['agent', 'fork', ...(shell ? [] : ['run_shell_command']), ...excludedEditors, 'save_memory']
    : session?.workflowVerifier ? ['agent', 'fork', 'write_file', 'replace', 'edit', 'apply_patch', 'save_memory']
    : coordinator ? ['agent', 'fork', 'run_shell_command', 'write_file', 'replace', 'edit', 'apply_patch', 'save_memory'] : noBuiltinAgent ? ['agent', 'fork'] : [];
  const blocked = denied.length ? toolExclusion((noBuiltinAgent || session?.workspaceFence) && agentCfg.launcher === 'gigacode'
    ? { ...agentCfg, toolsExcludeKey: 'tools.exclude' } : agentCfg, rest, denied, session?.cwd) : {};
  return {
    ...rest,
    ...blocked,
    // opt-in: GigaCode allows a real `auto` only under an action sandbox (restricts tools to the workspace; VERIFY)
    ...(agentCfg.autoSandbox ? { tools: { ...rest.tools, ...blocked.tools, sandbox: agentCfg.autoSandbox } } : {}),
    chatRecording,
    mcpServers: {
      ...Object.fromEntries(Object.entries(agentMcpServers || {}).filter(([name]) => name !== 'harness' &&
        !excludedBySession(name) && !hardDeny.includes(name) && !inherited.has(name))),
      harness: { ...harness, timeout: harnessTimeoutMs }, // worker_run waits for a whole sub-agent run
    },
    ...exclusion, // last: rest may already carry that top-level key (e.g. mcp.excluded) and must not win
  };
}

export function shimIdentity(text) {
  // gigacode.cmd: set "GIGACODE_PACKAGE_IDENTITY=..."; an sh shim: export GIGACODE_PACKAGE_IDENTITY=...
  return text.match(/(?:set\s+"?|export\s+|^\s*)GIGACODE_PACKAGE_IDENTITY=["']?([0-9a-f]{64})/im)?.[1] || null;
}

/**
 * sh shim fallback (POSIX, when the shim cannot be executed itself): ROOT=... (literal, or relative to "$0"),
 * then a line with "$ROOT/runtime/node/bin/node" "$ROOT/lib/cli-entry.js". VERIFY the real Linux layout.
 */
export function parseShShim(shimPath, text) {
  const vars = {};
  const expand = (s) => s.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (m, name) => vars[name] ?? m);
  let node = null;
  let entry = null;
  for (const line of text.split(/\r?\n/)) {
    const set = line.match(/^\s*(?:export\s+)?([A-Za-z_]\w*)=(.*)$/);
    if (set) {
      const raw = set[2].trim().replace(/^["']|["']$/g, '');
      if (/\$0|\$\{0\}|BASH_SOURCE/.test(raw)) {
        // ROOT="$(cd "$(dirname "$0")/.." && pwd)" and friends: the shim's folder plus the ../ steps after it
        const ups = (raw.match(/\/\.\./g) || []).length;
        vars[set[1]] = path.resolve(path.dirname(shimPath), ...Array(ups).fill('..'));
      } else vars[set[1]] = expand(raw);
      continue;
    }
    const quoted = [...line.matchAll(/"([^"]+)"|'([^']+)'/g)].map((m) => expand(m[1] ?? m[2]));
    const n = quoted.find((q) => /\/node$/.test(q));
    const e = quoted.find((q) => /\.[cm]?js$/i.test(q));
    if (n && e) {
      node = path.resolve(n);
      entry = path.resolve(e);
    }
  }
  return { node, entry };
}

/** Keep an existing system install or PATH choice ahead of the per-user Windows fallback. */
export function gigacodeCommand(agentCfg, platform = process.platform, env = process.env) {
  if (agentCfg.command) return { command: agentCfg.command, reason: 'configured' };
  if (platform === 'win32') {
    const pf = 'C:/Program Files/.gigacode/bin/gigacode.cmd';
    if (fs.existsSync(pf)) return { command: pf, reason: 'auto: the default Windows install' };
    const found = locate('gigacode', env);
    if (found) return { command: found, reason: 'auto: gigacode on PATH' };
    // The installer updates the user PATH, but a running desktop still has the old environment.
    if (env.LOCALAPPDATA && path.isAbsolute(env.LOCALAPPDATA)) {
      const local = path.join(env.LOCALAPPDATA, 'Programs', 'gigacode-cli', 'bin', 'gigacode.cmd');
      if (fs.existsSync(local)) return { command: local, reason: 'auto: the per-user Windows install' };
    }
    return { command: pf, reason: 'auto: the default Windows install (not found)' };
  }
  const found = locate('gigacode', env);
  if (found) return { command: found, reason: 'auto: gigacode on PATH' };
  const home = path.join(os.homedir(), '.gigacode', 'bin', 'gigacode');
  return { command: home, reason: `auto: ~/.gigacode/bin/gigacode${fs.existsSync(home) ? '' : ' (not found)'}` };
}

const executable = (file) => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * Bundled node + cli-entry referenced by a gigacode.cmd shim: `set "ROOT=%~dp0.."` + the quoted call line.
 * Expands %~dp0, %~f0 and variables set earlier in the shim. Returns absolute paths (not checked for existence).
 */
export function parseShim(shimPath, text) {
  const vars = { '~dp0': path.dirname(shimPath) + path.sep, '~f0': shimPath };
  const expand = (s) => s.replace(/%(~dp0|~f0)|%([A-Za-z_][\w]*)%/gi, (m, special, name) => {
    if (special) return vars[special.toLowerCase()];
    const key = Object.keys(vars).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? vars[key] : m;
  });
  let node = null;
  let entry = null;
  for (const line of text.split(/\r?\n/)) {
    const set = line.match(/^\s*set\s+"?([A-Za-z_][\w]*)=([^"]*)"?\s*$/i);
    if (set) {
      vars[set[1]] = expand(set[2]);
      continue;
    }
    const quoted = [...line.matchAll(/"([^"]+)"/g)].map((m) => expand(m[1]));
    const n = quoted.find((q) => /[\\/]node(\.exe)?$/i.test(q));
    const e = quoted.find((q) => /\.[cm]?js$/i.test(q));
    if (n && e) {
      // .cmd text uses backslashes; '/' is a separator on every platform, '\' only on Windows
      node = path.resolve(n.replace(/\\/g, '/'));
      entry = path.resolve(e.replace(/\\/g, '/'));
    }
  }
  return { node, entry };
}

// The standalone Windows install has a stable forwarding shim. Never run or
// interpret batch code. Read only the installer's adjacent numeric pointer,
// resolving it anew for each launch and each command-index lookup.
function installedShim(file) {
  const root = path.dirname(path.dirname(file));
  if (path.basename(root).toLowerCase() !== 'gigacode-cli' ||
      !samePath(file, path.join(root, 'bin', 'gigacode.cmd'))) return file;
  const text = fs.readFileSync(file, 'utf8');
  if (shimIdentity(text) || !text.includes('current-version.txt') ||
      !text.includes('%GIGACODE_CLI_ROOT%\\%GIGACODE_CLI_VERSION%\\bin\\gigacode.cmd')) return file;
  const pointer = path.join(root, 'current-version.txt');
  let version;
  try {
    const stat = fs.lstatSync(pointer);
    if (stat.isFile() && stat.size <= 64) version = fs.readFileSync(pointer, 'utf8').trim();
  } catch { /* Missing or unreadable version pointer. */ }
  if (!version || !/^\d{2}\.\d{1,2}\.\d+$/.test(version)) {
    fail('Не удалось определить версию GigaCode. Проверьте файл ' + pointer, 'AGENT_EXECUTABLE_NOT_FOUND');
  }
  const active = path.join(root, version, 'bin', 'gigacode.cmd');
  if (!fs.statSync(active, { throwIfNoEntry: false })?.isFile() ||
      !samePath(fs.realpathSync.native(active), path.join(fs.realpathSync.native(root), version, 'bin', 'gigacode.cmd'))) {
    fail('Не найден лаунчер установленной версии GigaCode ' + version + ' в ' + root, 'AGENT_EXECUTABLE_NOT_FOUND');
  }
  return active;
}

/** gigacode.cmd shim -> bundled node + cli-entry.js + identity env (see header). Throws a 400 with a clear message. */
export function resolveGigacode(agentCfg) {
  const { command } = gigacodeCommand(agentCfg);
  const found = typeof command === 'string' ? locate(command, process.env, { forLaunch: true }) : null;
  if (!found) fail(`Лаунчер GigaCode не найден: ${JSON.stringify(command)}. Укажите agents.gigacode.command — путь к gigacode.cmd (Windows) или к исполняемому gigacode.`, 'AGENT_EXECUTABLE_NOT_FOUND');
  const shim = installedShim(found);
  const explicit = !!(agentCfg.node || agentCfg.cliEntry);
  if (process.platform !== 'win32' && !explicit && !/\.(cmd|bat)$/i.test(shim)) {
    // POSIX: the launcher sets its own identity env and exit codes are honest: run it as is, same argv
    if (executable(shim)) return { file: shim, args: [], env: {} };
    const text = fs.readFileSync(shim, 'utf8');
    const pair = parseShShim(shim, text);
    if (!exists(pair.node) || !exists(pair.entry)) fail(`${shim} не исполняемый, и его node + cli-entry.js не найдены; сделайте chmod +x или задайте agents.gigacode.node и cliEntry.`);
    const identity = shimIdentity(text);
    return { file: pair.node, args: [...(agentCfg.nodeArgs || []), pair.entry], env: identity ? { GIGACODE_PACKAGE_IDENTITY: identity, GIGACODE_PACKAGE_LAUNCHER: shim } : {} };
  }
  const text = fs.readFileSync(shim, 'utf8');
  const identity = shimIdentity(text);
  if (!identity) fail(`В ${shim} нет GIGACODE_PACKAGE_IDENTITY, без него CLI не запустится. Укажите в agents.gigacode.command путь к gigacode.cmd.`);
  let pair;
  if (agentCfg.node || agentCfg.cliEntry) {
    if (!agentCfg.node || !agentCfg.cliEntry) fail('agents.gigacode.node и agents.gigacode.cliEntry задаются вместе (или оба null).');
    for (const k of ['node', 'cliEntry']) if (!exists(agentCfg[k])) fail(`agents.gigacode.${k} не существует: ${agentCfg[k]}`);
    pair = { node: agentCfg.node, entry: agentCfg.cliEntry };
  } else {
    const dir = path.dirname(shim);
    const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
    const candidates = [
      parseShim(shim, text),
      { node: path.join(dir, '..', 'runtime', 'node', nodeName), entry: path.join(dir, '..', 'lib', 'cli-entry.js') },
      { node: path.join(dir, 'runtime', 'node', nodeName), entry: path.join(dir, 'lib', 'cli-entry.js') },
    ].map((c) => ({ node: c.node && path.resolve(c.node), entry: c.entry && path.resolve(c.entry) }));
    pair = candidates.find((c) => exists(c.node) && exists(c.entry));
    if (!pair) {
      fail(`Не найдены встроенные в GigaCode node и cli-entry.js для ${shim} (проверено: ${candidates.map((c) => c.node).filter(Boolean).join(', ')}). Задайте agents.gigacode.node и agents.gigacode.cliEntry.`);
    }
  }
  return {
    file: pair.node,
    args: [...(agentCfg.nodeArgs || []), pair.entry],
    env: { GIGACODE_PACKAGE_IDENTITY: identity, GIGACODE_PACKAGE_LAUNCHER: shim },
  };
}

/** Gemini-CLI argv family: gigacode, qwen, gemini, mock. They differ only by defaults (and gigacode's resolve). */
const INCLUDE_FLAG = '--include-directories'; // the headless form of the interactive /dir add

/**
 * The id the GigaCode CLI takes for `--model`: without the context suffix. The `/model` menu labels rows
 * `DeepSeek-V4.1-Flash-1017-262k`, the backend knows the model as `DeepSeek-V4.1-Flash-1017`, and an id with the suffix
 * kills the process at start ("not present in the current backend catalogue") — headless turns and ACP alike.
 */
const cliModel = (defaults, model) => (model && defaults.stripModelSuffix ? String(model).replace(/-\d+[km]$/i, '') : model);

/**
 * The folders a custom command may live in, in the CLI's own order: the project's `<cwd>/.gigacode/commands` (and those of
 * the folders above it, as GigaCode looks) first, then the user's `~/.gigacode/commands`; agents.<id>.commandsDir in between.
 * The walk above cwd stops at the repository root (the CLI's limit) and, outside a repository, at the user's home.
 */
export function commandDirs(cwd, home = null, commandsDir = null) {
  const explicit = commandsDir && (path.isAbsolute(expandHome(commandsDir)) ? expandHome(commandsDir)
    : cwd && path.resolve(cwd, commandsDir));
  if (!home) return explicit ? [explicit] : [];
  const nested = [];
  // the CLI looks for a project's commands by an absolute cwd; a relative one keeps its own folder only
  for (let d = path.resolve(cwd); d && path.isAbsolute(cwd); d = path.dirname(d) === d ? null : path.dirname(d)) {
    nested.push(path.join(d, home, 'commands'));
    if (isGitRoot(d) || samePath(d, os.homedir())) break;
  }
  return [...nested, explicit, path.join(os.homedir(), home, 'commands')].filter(Boolean);
}

const isGitRoot = (d) => { try { fs.statSync(path.join(d, '.git')); return true; } catch { return false; } };

function projectSettingRoots(cwd) {
  if (!cwd) return [];
  const project = [path.resolve(cwd)];
  for (let dir = project[0]; ; dir = path.dirname(dir)) {
    if (isGitRoot(dir)) return project;
    if (dir === path.dirname(dir)) return project.slice(0, 1);
    project.push(path.dirname(dir));
  }
}

function facilityDirs(agentCfg, cwd, kind, roots) {
  const giga = agentCfg?.launcher === 'gigacode';
  const project = giga ? roots ?? projectSettingRoots(cwd) : [];
  const custom = expandHome(agentCfg?.[kind + 'Dir']);
  const configured = !custom ? null : path.isAbsolute(custom) ? { dir: custom }
    : cwd && { dir: path.resolve(cwd, custom), scope: project.at(-1) ?? cwd };
  return [
    ...project.map(scope => ({ source: 'project', scope, dir: path.join(scope, '.gigacode', kind) })),
    ...(configured ? [{ source: 'configured', ...configured }] : []),
    ...(giga || !custom ? [{ source: 'user', dir: path.join(os.homedir(), '.gigacode', kind) }] : []),
  ];
}

function facilityDirectory({ dir, scope }) {
  const real = fs.realpathSync.native(dir);
  if (!scope) return real;
  return insidePath(fs.realpathSync.native(scope), real) ? real : null;
}

/** Lower-priority copies for the settings screen. Selection stays with taskSkillCatalog. */
export function describeSkillSources(skills, agentCfg, cwd, projectDirs) {
  const project = projectSettingRoots(cwd).filter(dir => projectDirs.some(root => insidePath(root, dir)));
  const locations = facilityDirs(agentCfg, cwd, 'skills', project).flatMap(location =>
    location.source === 'configured' ? [location] : [location,
      { ...location, dir: path.join(location.scope ?? os.homedir(), '.agents', 'skills') }]);
  const byName = new Map(skills.map(skill => [skill.name, skill]));
  const selected = new Set();
  for (const location of locations) {
    let dir, entries;
    try {
      dir = facilityDirectory(location);
      if (!dir) continue;
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch { continue; }
    for (const entry of entries) {
      const skill = byName.get(entry.name);
      if (!skill || !entry.isDirectory()) continue;
      const file = path.join(dir, entry.name, 'SKILL.md');
      if (samePath(skill.file, file)) {
        if (!selected.has(skill)) Object.assign(skill, { source: location.source, scope: location.scope });
        selected.add(skill);
      } else if (selected.has(skill) && !skill.shadowed?.some(item => samePath(item.file, file))) {
        try {
          if (fs.lstatSync(file).isFile()) (skill.shadowed ??= []).push({ source: location.source, file });
        } catch { /* not a skill */ }
      }
    }
  }
}

function facilityNames(locations, { nested = false, observed = [], includeObservedOnly = true, includePath = false, toml = false } = {}) {
  const found = new Map();
  const observedNames = new Set(observed);
  let budget = 1024;
  for (const location of locations) {
    let dir;
    try { dir = facilityDirectory(location); } catch { continue; }
    if (!dir) continue;
    const pending = [{ dir, prefix: '', depth: 0 }];
    while (pending.length && budget > 0 && found.size < 128) {
      const current = pending.pop();
      let entries;
      try { entries = fs.readdirSync(current.dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (--budget < 0 || found.size >= 128) break;
        if (nested && current.depth < 3 && entry.isDirectory() && /^[\w.-]{1,64}$/.test(entry.name)) {
          pending.push({ dir: path.join(current.dir, entry.name), prefix: current.prefix + entry.name + ':', depth: current.depth + 1 });
        }
        const match = (toml ? /^([\w.-]{1,64})\.(?:md|toml)$/i : /^([\w.-]{1,64})\.md$/i).exec(entry.name);
        if (!entry.isFile() || !match) continue;
        const name = current.prefix + match[1];
        const file = path.join(current.dir, entry.name);
        const previous = found.get(name);
        if (!previous) found.set(name, { name, source: location.source, observed: observedNames.has(name),
          ...(includePath ? { file, scope: location.scope } : {}) });
        else if (includePath && !samePath(previous.file, file) && !previous.shadowed?.some(item => samePath(item.file, file))) {
          (previous.shadowed ??= []).push({ source: location.source, file });
        }
      }
    }
  }
  for (const name of includeObservedOnly ? observedNames : []) {
    if (found.size >= 128) break;
    if (!found.has(name) && /^[\w.:-]{1,96}$/.test(name)) found.set(name, { name, source: 'provider', observed: true });
  }
  return [...found.values()];
}

// Some CLI versions advertise only top-level commands over ACP. Supplement
// those entries from the installed distribution, never from project scripts.
const commandIndexes = new Map();
export async function installedCommandPaths(agentCfg) {
  if (agentCfg?.launcher !== 'gigacode' || agentCfg.enabled === false) return [];
  try {
    const command = agentCfg.cliEntry || gigacodeCommand(agentCfg).command;
    const file = !agentCfg.cliEntry && typeof command === 'string' && !/[\\/]/.test(command)
      ? locate(command) : command;
    if (typeof file !== 'string' || !path.isAbsolute(file)) return [];
    const entry = agentCfg.cliEntry ? path.resolve(file) : path.resolve(path.dirname(installedShim(file)), '..', 'lib', 'cli-entry.js');
    if (!/^cli-entry\.[cm]?js$/i.test(path.basename(entry)) || path.basename(path.dirname(entry)) !== 'lib') return [];
    const info = fs.lstatSync(entry);
    if (!info.isFile() || !samePath(fs.realpathSync.native(entry), entry)) return [];
    const folder = path.join(path.dirname(entry), 'chunks');
    const revision = [info.size, info.mtimeMs, fs.lstatSync(folder, { throwIfNoEntry: false })?.mtimeMs].join(':');
    const cached = commandIndexes.get(entry);
    if (cached?.revision === revision && cached.until > Date.now() && cached.watched.every(row => {
      const current = fs.lstatSync(row.file, { throwIfNoEntry: false });
      return current?.isFile() && current.size === row.size && current.mtimeMs === row.mtimeMs;
    })) return cached.pending;
    const index = { revision, until: Date.now() + 300000, watched: [] };
    index.pending = new Promise(resolve => {
      const worker = new Worker(new URL('./command-index-worker.js', import.meta.url), {
        workerData: { entry, folder }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128 },
      });
      const timeout = setTimeout(() => { resolve([]); void worker.terminate(); }, 5000);
      worker.once('message', result => { index.watched = result.watched; resolve(result.names); });
      worker.once('error', () => resolve([]));
      worker.once('exit', () => { clearTimeout(timeout); resolve([]); });
    }).catch(() => []);
    if (commandIndexes.size >= 8) commandIndexes.delete(commandIndexes.keys().next().value);
    commandIndexes.set(entry, index);
    return index.pending;
  } catch { return []; }
}

/** The picker's local commands must use the same search roots as command expansion. */
export function composerCommands({ agentCfg, session, cwd, projectDirs, acpCommands, installed = [] }) {
  const defaults = launchers[agentCfg.launcher]?.defaults;
  const names = new Map();
  const add = (value, description) => {
    const name = typeof value === 'string' && value.replace(/^\//, '');
    if (name && name.length <= 160 && /^[\w-][\w.-]*(?:[: ][\w-][\w.-]*)*$/.test(name) && !names.has(name)) {
      names.set(name, { name, description, source: 'provider' });
    }
  };
  add(agentCfg.compressCommand ?? defaults?.compressCommand, 'Сжать контекст переписки');
  add(agentCfg.contextCommand ?? defaults?.contextCommand, 'Показать использование контекста');
  add(agentCfg.tasksCommand ?? defaults?.tasksCommand, 'Показать фоновые задачи GigaCode');
  if (acpCommands) for (const command of acpCommands) add(command.name, command.description);
  else for (const command of session?.providerCommands?.names ?? []) add(command);
  const observed = acpCommands ?? session?.providerCommands?.names;
  for (const path of installed) {
    const root = path.split(' ', 1)[0];
    if (observed && !names.has(root)) continue;
    add(root);
    add(path);
  }
  const local = defaults?.commandsHome;
  if (local || agentCfg.commandsDir) {
    const roots = local ? projectSettingRoots(cwd).filter(dir => !projectDirs?.length || projectDirs.some(root => insidePath(root, dir))) : [];
    const locations = facilityDirs(local ? { ...agentCfg, launcher: 'gigacode' } : agentCfg, cwd, 'commands', roots);
    for (const item of facilityNames(locations, { nested: true, includePath: true, toml: true })) {
      if (item.name.length <= 160 && !names.has(item.name)) names.set(item.name, item);
    }
  }
  return [...names.values()];
}

/** Harness profiles use project (inside the current repository), configured and user directories in that order. */
export function agentProfileText(agentCfg, cwd, name) {
  if (typeof name !== 'string' || !/^[\w.-]+$/.test(name)) return null;
  for (const location of facilityDirs(agentCfg, cwd, 'agents')) {
    try {
      const root = facilityDirectory(location);
      if (!root) continue;
      const file = path.join(root, `${name}.md`);
      if (fs.lstatSync(file).isFile()) return fs.readFileSync(file, 'utf8');
    } catch { /* try the next scope */ }
  }
  return null;
}

/**
 * The approval mode the CLI is given. GigaCode headless rejects `auto` without an action sandbox ("Auto approval is
 * allowed only under an active action sandbox"), so approvalModeMap (gigacode/qwen default { auto: 'auto-edit' })
 * maps it, unless agents.<id>.autoSandbox is set (then the run settings enable the sandbox and `auto` is kept).
 */
// routine commands never prompt (auto-edit/default turns; plan only reads) — users edit the list in Settings
export const DEFAULT_ALLOWED_TOOLS = ['git', 'mvn', 'mvnw', 'gradle', 'gradlew', 'npm', 'npx', 'node', 'java', 'python', 'py', 'pytest', 'dir', 'ls', 'type', 'cat', 'findstr', 'rg', 'where', 'echo']
  .map((c) => `run_shell_command(${c})`);

// Only known tool and program names leave the profile. Arguments, paths and custom names can contain secrets.
const visibleRules = new Set(['*', 'agent', 'fork', 'read_file', 'list_directory', 'write_file', 'replace', 'edit',
  'apply_patch', 'save_memory', 'run_shell_command', ...DEFAULT_ALLOWED_TOOLS]);

function accessList(value) {
  if (!Array.isArray(value)) return null;
  const entries = new Set();
  let hidden = 0;
  for (const rule of value) {
    if (typeof rule !== 'string' || rule.length > 4096) { hidden++; continue; }
    if (visibleRules.has(rule)) { entries.add(rule); continue; }
    const shell = /^run_shell_command\(([a-z]+)(?:\s|:)/.exec(rule);
    if (shell && visibleRules.has(`run_shell_command(${shell[1]})`)) entries.add(`run_shell_command(${shell[1]} …)`);
    else hidden++;
  }
  return { entries: [...entries], hidden };
}

/** Explicit user-file lists, not the effective policy of a run or a workspace. */
export function profileAccessRules(agentCfg) {
  if (agentCfg.launcher !== 'gigacode') return { state: 'unsupported' };
  const file = agentCfg.userSettingsPath || userSettingsFile();
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return { state: 'unreadable' };
  } catch (error) {
    return { state: error.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  const data = readSettings(file, null);
  if (!data) return { state: 'unreadable' };
  return {
    state: 'ok', allow: accessList(data.permissions?.allow), ask: accessList(data.permissions?.ask),
    deny: accessList(data.permissions?.deny), exclude: accessList(data.tools?.exclude),
  };
}

/** Restricted reads are authorized against exact paths or handled by workspace_ops. */
export const READ_ONLY_ALLOWED_TOOLS = Object.freeze([]);

export const FULL_ACCESS_MODES = ['auto', 'auto-full'];

/** Keep the original stderr in the run log. Deprecation notices do not describe startup progress. */
export function startupNote(stderr) {
  const lines = stripVTControlCharacters(stderr).split(/[\r\n]+/).map(line => line.trim());
  return lines.findLast(line => line && !/^(?:⚠\s*)?Warning:\s*--experimental-acp is deprecated\b/i.test(line))?.slice(0, 300) ?? null;
}

/** Only the nameless bridge call itself can report that it never reached a tool. */
export function gigaMissingToolName(tool, output) {
  return tool?.name === 'tool' && !tool.input &&
    String(output ?? '').trim() === "[tool_call bridge refused] params must have required property 'name'";
}

// A local schema error can be corrected in the same CLI session. Never
// interpret assistant prose or an arbitrary named tool's output as a receipt.
export function gigaBridgeArgumentsRejected(tool) {
  if (tool?.name !== 'tool' || tool.input || tool.status !== 'error' || tool.mcpCall || tool.mcpIdentityConflict ||
      tool.unconfirmed || tool.outputTruncated || tool.execution || tool.timedOut || tool.autoApproved) return false;
  return tool.output === "[tool_call bridge refused] params must have required property 'arguments'" ||
    tool.output === '[tool_call bridge refused] tool_call cannot invoke bridge tool "tool_call".';
}

export const GIGA_BRIDGE_USAGE = 'Для отложенного вызова используй tool_call с полями name (точное имя найденного инструмента) и arguments (объект, даже если он пуст). Не вкладывай tool_call в другой tool_call.';

const PLAN_TOOL = 'mcp__harness__plan_status';
export const GIGA_PLAN_SEARCH = `tool_search(query="select:${PLAN_TOOL}")`;
const PLAN_REFUSAL = `[tool_call bridge refused] Deferred tool "${PLAN_TOOL}" is not registered in this session. Run tool_search again to inspect the available tools.`;

export function gigaDeferredPlanError(output) {
  return typeof output === 'string' && output.trim() === PLAN_REFUSAL;
}

// A diagnostic can still be useful after a write. Only a separate, complete
// ACP trace of discovery followed by a local refusal permits a correction.
export function gigaDeferredPlanRefusal(tool, event, announcement) {
  const start = updateIdentity.get(announcement);
  const end = updateIdentity.get(event);
  return !tool.mcpCall && !tool.mcpIdentityConflict && !tool.execution && !event.resultBlocks &&
    ['tool', 'tool_call', 'ToolCall', PLAN_TOOL].includes(tool.name) &&
    (!start || start.toolName === 'tool_call' && start.provenance === 'builtin' && start.serverId === undefined) &&
    !end?.serverId && (!end?.toolName || end.toolName === 'tool_call') && (!end?.provenance || end.provenance === 'builtin') &&
    gigaDeferredPlanError(event.rawBridgeError ?? event.output);
}

// Keep only the active ID. Any other operation, permission, overlapping call,
// contradictory or late frame permanently disqualifies this prompt.
export function gigaPlanDiscovery() {
  let active, name, done = false;
  return update => {
    if (done) return null;
    done = true;
    const { toolCallId: id, sessionUpdate, status, _meta: meta, rawInput, rawOutput } = update ?? {};
    if (typeof id !== 'string' || !id || meta?.serverId !== undefined ||
        meta?.provenance !== undefined && meta.provenance !== 'builtin') return null;
    if (sessionUpdate === 'tool_call') {
      if (active || meta?.provenance !== 'builtin' || !['tool_call', 'tool_search'].includes(meta.toolName)) return null;
      active = id;
      name = meta.toolName;
    } else if (sessionUpdate !== 'tool_call_update' || active !== id ||
        meta?.toolName !== undefined && meta.toolName !== name) return null;
    if (name === 'tool_call') {
      if (!isEmptyInput(rawInput) && !(rawInput.name === PLAN_TOOL && isEmptyInput(rawInput.arguments) &&
          Object.keys(rawInput).every(key => key === 'name' || key === 'arguments'))) return null;
      if (status === 'failed') return rawOutput == null || gigaDeferredPlanError(rawOutput) ? id : null;
      if (rawOutput != null || update.content?.length) return null;
    }
    if (name === 'tool_search' && rawOutput != null && typeof rawOutput !== 'string') return null;
    if (name === 'tool_search' && status === 'completed') active = null;
    else if (status !== 'pending' && status !== 'in_progress') return null;
    done = false;
    return null;
  };
}

// GigaCode can reject the arguments locally, without including their names.
// Only the exact workspace tool error is eligible for a correction prompt.
export function gigaWorkspaceArgsRejected(tool, output) {
  return !tool?.mcpCall && ['mcp__harness__workspace_ops', 'harness.workspace_ops'].includes(tool?.name) &&
    String(output ?? '').trim() === 'params must NOT have additional properties';
}

// Exact CLI diagnostics only. A matching string in a successful response is data.
export function gigaRequiredFieldRejected(output, field, observation) {
  const reason = "params must have required property '" + field + "'";
  if (typeof output !== 'string') return false;
  if (observation == null) return output.trim() === reason;
  if (observation.code != null && observation.code !== -32602) return false;
  return (observation.error === reason || observation.error === 'missing ' + field) &&
    (output.trim() === reason || output === JSON.stringify(observation));
}

export function gigaFileArgumentsRejected(output) {
  if (typeof output !== 'string') return false;
  return gigaRequiredFieldRejected(output, 'path') || output.trim() === 'params must NOT have additional properties';
}

// Never parse a tool invocation from assistant prose.
export function gigaToolMarkup(text) {
  return /^<\s*[｜|]\s*DSML\s*[｜|]\s*tool_calls\s*>\s*<\s*[｜|]\s*DSML\s*[｜|]\s*invoke\s+name=["']tool_call["']\s*>/u.test(text.trimStart());
}

export function gigaNativeRefusal(tool, output) {
  if (!tool || tool.mcpCall || tool.mcpIdentityConflict || typeof output !== 'string') return null;
  if (tool.name === 'run_command' && /^Tool (?:run_command|"run_command") not found in registry\.?$/.test(output.trim())) return 'shell_alias';
  if (tool.name === 'run_shell_command' && output.trim() === 'Tool "run_shell_command" not found in registry.') return 'shell_missing';
  if (tool.name === 'exec' && output.trim() === 'Code Mode is no longer enabled.') return 'code_mode';
  if (ROOT_EDITORS.includes(tool.name) && output.trim() === `Filesystem Guard denied ${tool.name}: workspace_escape`) return 'editor';
  return null;
}

export function gigaMessageArgsRejected(tool, output) {
  return !tool?.mcpCall && ['mcp__harness__send_message', 'harness.send_message'].includes(tool?.name) &&
    /^params must have required property '(?:to|body)'$/.test(String(output ?? '').trim());
}

// Display only. The error can arrive after external actions and does not
// establish whether any particular operation has already completed.
export function gigaContextTooLarge(detail) {
  return /^(?:Internal error:\s*)?Context is too large to send safely after automatic compression\./i.test(detail ?? '');
}

// A failed automatic compaction is distinct from a generic quota or
// context error. A retry may only issue the built-in command, never the task.
const gigaCompression = {
  command: '/compress',
  failure(failure, manual, status) {
    const detail = [failure.message, failure.details].find(gigaContextTooLarge);
    const apiFailure = /(?:^|;\s*)compression status: COMPRESSION_FAILED_API_ERROR(?:\.|$)/i.test(detail ?? '');
    const transient = [408, 429, 500, 502, 503, 504].includes(status);
    if (!detail && !(manual && transient)) return null;
    return { retryable: (apiFailure || (manual && !detail)) && (status == null || transient) };
  },
  receipt(text) {
    const match = /^(?:Compressing context\.\.\.[ \t]*(?:\r?\n)?)?Context compressed \(~([1-9]\d*) -> ~([1-9]\d*)\)\.$/.exec(text.trim())
      ?? /^IMPORTANT: This conversation approached the input token limit for [\w][\w./:-]*\.\s+A compressed context will be sent for future messages \(compressed from: (\d+) to (\d+) tokens\)\.$/.exec(text.trim());
    if (!match) return null;
    const before = Number(match[1]);
    const after = Number(match[2]);
    return Number.isSafeInteger(before) && Number.isSafeInteger(after) && before > after && after > 0 ? { before, after } : null;
  },
};

/** Some GigaCode versions report a completed ACP call and put its process status in the text envelope. */
export function gigaShellExitCode(output, command) {
  return gigaShellFrame(output, command)?.exitCode ?? null;
}

export function gigaShellFrame(output, command) {
  if (typeof command !== 'string' || typeof output !== 'string' || !output.startsWith('Command: ')) return null;
  const frame = /^Command: ([^\r\n]+)\r?\nDirectory: ([^\r\n]+)\r?\nOutput: ([\s\S]*?)\r?\nError: ([\s\S]*?)\r?\nExit Code: (-?\d+)\r?\nSignal: ([^\r\n]+)\r?\nProcess Group PGID: [^\r\n]+\s*$/.exec(output);
  return frame && frame[1].trim() === command.trim()
    ? { exitCode: Number(frame[5]), output: frame[3], directory: frame[2],
      error: frame[4] === '(none)' ? null : frame[4], signal: frame[6] === '(none)' ? null : frame[6] }
    : null;
}

export function routedApprovalMode(mode) {
  return mode === 'plan' ? 'plan' : 'default';
}

/** The turn's allow-list: the agent's list (auto-edit/default turns) + the chat's + one-turn grants, deduplicated. */
function allowedList(defaults, { session, agentCfg, harnessMcp }) {
  if (session.readOnly) return READ_ONLY_ALLOWED_TOOLS;
  if (session.workspaceFence || session.investigationOnly || routedCoordinator(session) || session.sddParticipant || session.workflow?.intent === 'draft-sdd' || (session.workflow?.harness && (session.atRoot || session.role === 'coordinator'))) return [];
  const mode = cliApprovalMode(defaults, agentCfg, session.approvalMode || agentCfg.approvalMode);
  const agentList = agentCfg.allowedTools ?? defaults.allowedTools ?? [];
  // auto+sandbox needs none (the CLI asks nobody there), plan only reads. No `*` shorthand: whether GigaCode takes it is
  // unverified (docs/GIGACODE-FACTS.md, п. 13), and a list is what the CLI is known to accept.
  const base = ['auto-edit', 'default'].includes(mode) ? agentList : [];
  const allowed = new Set([...base, ...(session.allowedTools || []), ...(session.grantsOnce || [])]);
  // Headless GigaCode cannot ask mid-call. Only the default full-access profile
  // gets these read-only Harness tools when the CLI maps auto to auto-edit.
  if (harnessMcp?.command && agentCfg.launcher === 'gigacode' && agentCfg.transport !== 'acp' &&
      agentCfg.allowedTools == null && mode === 'auto-edit' && (session.approvalMode || agentCfg.approvalMode) === 'auto' &&
      session.kind === 'chat' && session.role === 'solo' && !session.parentId && !session.profile &&
      !session.workflowVerifier && !session.blindReview && !session.acpRecovery && !session.reconciliation) {
    const keys = new Set(['permissions.deny', 'permissions.ask', 'tools.exclude', 'excludeTools', agentCfg.toolsExcludeKey].filter(Boolean));
    const denied = [agentCfg.settings, ...inheritedMcpSettings({ agentCfg, cwd: session.cwd })]
      .flatMap(layer => [...keys].flatMap(key => listAt(layer, key))).map(rule => rule.trim().toLowerCase().split(/[\s(:]/, 1)[0]);
    for (const name of ['whoami', 'inspect_context', 'plan_status']) {
      const tool = 'mcp__harness__' + name;
      if (!denied.some(rule => rule.includes('*') || [name, tool, 'harness', 'mcp__harness', 'harness.' + name].includes(rule))) allowed.add(tool);
    }
  }
  return [...allowed];
}

export function cliApprovalMode(defaults, agentCfg, mode) {
  const sandbox = agentCfg.autoSandbox === undefined ? defaults.autoSandbox : agentCfg.autoSandbox;
  if (!mode || (sandbox && mode === 'auto')) return mode;
  return (agentCfg.approvalModeMap ?? defaults.approvalModeMap ?? {})[mode] ?? mode;
}

/** The ACP process gets no sandbox (`tools.sandbox` is a run-file key), so a sandboxed `auto` must not become `auto-edit`. */
function acpApprovalMode(defaults, agentCfg, mode) {
  const unsandboxed = { ...defaults, autoSandbox: null };
  const unsandboxedAgent = { ...agentCfg, autoSandbox: null };
  return mode === 'auto' && cliApprovalMode(defaults, agentCfg, mode) !== 'auto'
    ? cliApprovalMode(unsandboxed, unsandboxedAgent, mode)
    : cliApprovalMode(defaults, agentCfg, mode);
}

function geminiFamily(id, defaults, resolve) {
  function settingsToWrite(ctx) {
    const data = JSON.stringify(sessionSettings(ctx), null, 2);
    if (id !== 'gigacode') return atomicContentChanged(ctx.settingsPath, data) ? data : null;
    let raw;
    try { raw = fs.readFileSync(ctx.settingsPath, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return data;
      throw error;
    }
    if (raw === data) return null;
    // GigaCode stamps the generated settings after startup. Only its extra
    // top-level numeric marker is incidental. An explicit profile version
    // and every other field, including nested versions, must still match.
    let actual;
    try { actual = JSON.parse(raw); } catch { return data; }
    if (!Number.isSafeInteger(actual?.$version) || actual.$version < 0) return data;
    const expected = JSON.parse(data);
    if (Object.hasOwn(expected, '$version')) return data;
    delete actual.$version;
    return isDeepStrictEqual(actual, expected) ? null : data;
  }

  const base = {
    id,
    defaults,
    dirFlag: INCLUDE_FLAG,
    allowed: (ctx) => allowedList(defaults, ctx),
    /** what the CLI actually runs with this turn (session.effectiveApprovalMode) */
    effectiveMode: ({ session, agentCfg }) => cliApprovalMode(defaults, agentCfg, session.approvalMode || agentCfg.approvalMode) || null,
    expandCommand: (prompt, { cwd, agentCfg }) => expandCommand(prompt, { cwd, home: defaults.commandsHome ?? null,
      commandsDir: agentCfg.commandsDir ?? null, locations: id === 'gigacode' ? facilityDirs(agentCfg, cwd, 'commands') : undefined }),
    resolve: resolve || ((agentCfg) => ({ ...resolveCommand(agentCfg.command || defaults.command), env: {} })),
    buildArgs({ prompt, session, agentCfg, harnessMcp, extraArgs = [] }) {
      const args = [...extraArgs]; // a one-off helper run's quickArgs (e.g. --safe-mode)
      if (session.externalSessionId) args.push('--resume', session.externalSessionId);
      args.push('-p', argPrompt(prompt));
      const mode = cliApprovalMode(defaults, agentCfg, session.approvalMode || agentCfg.approvalMode);
      if (mode) args.push('--approval-mode', mode);
      args.push('--output-format', 'stream-json');
      // live thinking/text deltas (stream_event); off once the CLI rejected the flag (agentMeta.partialUnsupported)
      const partial = agentCfg.partialMessagesFlag === undefined ? defaults.partialMessagesFlag : agentCfg.partialMessagesFlag;
      if (partial) args.push(partial);
      const model = cliModel(defaults, session.model || agentCfg.model);
      if (model) args.push('--model', model);
      for (const dir of session.includeDirs || []) args.push(INCLUDE_FLAG, dir); // every turn: a new process
      // headless cannot ask: what the user allowed goes in as an allow-list (VERIFY flag/pattern syntax)
      const allowed = allowedList(defaults, { session, agentCfg, harnessMcp });
      const flag = agentCfg.allowedToolsFlag ?? defaults.allowedToolsFlag;
      if (allowed.length && flag) {
        if ((agentCfg.allowedToolsJoin ?? 'repeat') === 'comma') args.push(flag, allowed.join(','));
        else for (const t of allowed) args.push(flag, t);
      }
      return args;
    },
    /** transport "acp": one long-lived process per session; the prompt goes over JSON-RPC, not argv. VERIFY GigaCode --acp. */
    acpArgs(ctx) {
      const { session, agentCfg } = ctx;
      // GigaCode 26.11 treats a literal --acp as a Desktop launch (it waits for the client's credentials, which the
      // harness has none of); --experimental-acp is a plain ACP launch that signs in by itself, as in the console.
      // agents.<id>.acpFlag overrides; a CLI that no longer knows the default gets --acp once (acp.js)
      const args = [agentCfg.acpFlag || defaults.acpFlag || '--acp'];
      const mode = acpApprovalMode(defaults, agentCfg, session.approvalMode || agentCfg.approvalMode);
      if (mode) args.push('--approval-mode', mode);
      // the session's own catalogue decides, not the argv (sessions.js fittingModel); when a checked id does go in, it
      // goes in the CLI's spelling — the catalogue lists «…-262k», the CLI takes «…» only
      const model = cliModel(defaults, ctx.acpModel ?? null);
      if (model) args.push('--model', model);
      for (const dir of session.includeDirs || []) args.push(INCLUDE_FLAG, dir);
      return args;
    },
    env({ agentCfg, settingsPath }) {
      const name = agentCfg.settingsEnv || defaults.settingsEnv;
      return name ? { [name]: settingsPath } : {};
    },
    envKeys: (ctx) => [ctx.agentCfg.settingsEnv || defaults.settingsEnv].filter(Boolean),
    prepare(ctx) {
      const data = settingsToWrite(ctx);
      if (data !== null) writeAtomic(ctx.settingsPath, data);
    },
    settingsChanged: ctx => settingsToWrite(ctx) !== null,
    mcpRevision(ctx) {
      const { mcp, mcpServers: { harness, ...run } } = sessionSettings(ctx);
      const user = readSettings(ctx.agentCfg.userSettingsPath || userSettingsFile());
      const workspace = projectSettingRoots(ctx.session?.cwd).map(workspaceSettings);
      const inputs = [
        ctx.noBuiltinAgent, mcp, run, harness.timeout, ctx.mcpTimeoutMs,
        user.mcpServers, user.mcp, user.excludeMCPServers,
        workspace.map(settings => [settings.mcpServers, settings.mcp, settings.excludeMCPServers]),
      ];
      return createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
    },
    mcpNames: (ctx) => runMcpNames({ settingsPath: ctx.settingsPath, cwd: ctx.session?.cwd, userSettingsPath: ctx.agentCfg.userSettingsPath }),
    parse: normalize,
  };
  return base;
}

const claude = {
  id: 'claude',
  dirFlag: '--add-dir',
  defaults: { command: 'claude', firstEventTimeoutMs: 60000 },
  resolve: (agentCfg) => ({ ...resolveCommand(agentCfg.command || 'claude'), env: {} }),
  buildArgs({ prompt, session, agentCfg, mcpConfigPath, extraArgs = [] }) {
    const args = [...extraArgs, '-p', argPrompt(prompt), '--output-format', 'stream-json', '--verbose'];
    const mode = session.approvalMode || agentCfg.approvalMode;
    if (mode) args.push('--permission-mode', mode);
    const model = session.model || agentCfg.model;
    if (model) args.push('--model', model);
    if (session.externalSessionId) args.push('--resume', session.externalSessionId);
    for (const dir of session.includeDirs || []) args.push('--add-dir', dir);
    // Variadic flags go last so they cannot swallow other arguments. Harness tools are pre-allowed:
    // in -p mode a tool that needs permission is simply denied.
    args.push('--mcp-config', mcpConfigPath, '--allowedTools', 'mcp__harness', '--disallowedTools', 'Task', 'Agent');
    return args;
  },
  env: () => ({}),
  prepare({ mcpConfigPath, harnessMcp, agentMcpServers }) {
    writeAtomic(mcpConfigPath, JSON.stringify({ mcpServers: { ...agentMcpServers, harness: harnessMcp } }, null, 2));
  },
  parse: (o, state = {}) => normalize(o, Object.assign(state, { usageStyle: 'separate-cache' })),
};

/**
 * «/name args» the way the CLI's interactive mode sends it: the text of the command file — the project's
 * <cwd|ancestor>/.gigacode/commands/<name>.md first, then agents.<id>.commandsDir, then ~/.gigacode/commands — frontmatter
 * dropped, {{args}} / $ARGUMENTS replaced by the arguments; a command without them gets the arguments at its own
 * «Задача:» line, or after the text when it has no such line (VERIFY: GigaCode's own rule). «a:b» is <dir>/a/b.md. null =
 * the CLI handles it itself: no such file (a built-in command, a skill), a .toml one, or shell / file injections
 * (!{…}, @{…}) the harness does not run.
 * → { name, file, text }
 */
export function expandCommand(prompt, { cwd, home = null, commandsDir = null, locations }) {
  const m = /^\/([\w.:-]+)(?=\s|$)/.exec(prompt);
  if (!m) return null;
  const name = m[1];
  const args = prompt.slice(m[0].length).trim();
  const parts = name.split(':');
  if (parts.some(part => !part || part === '.' || part === '..')) return null;
  for (const location of locations ?? commandDirs(cwd, home, commandsDir).map(dir => ({ dir }))) {
    try {
      const root = facilityDirectory(location);
      if (!root) continue;
      const file = path.join(root, parts.join(path.sep) + '.md');
      if (!fs.lstatSync(file).isFile() || !samePath(file, fs.realpathSync.native(file))) continue;
      return expandCommandBody(name, file, fs.readFileSync(file, 'utf8'), args, prompt);
    } catch { /* try the next scope */ }
  }
  return null;
}

function expandCommandBody(name, file, contents, args, prompt) {
  const body = contents.replace(/^\uFEFF/, '').replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/, '');
  if (/!\{|@\{/.test(body)) return null;
  // {{args}} / $ARGUMENTS wherever they are; a command without them still has its own place for the task — the «Задача:»
  // line (full-task.md is 48 000 characters long: at the end the task would be the least visible part of it)
  const slot = /\{\{args\}\}|\$ARGUMENTS/g;
  const hasSlot = slot.test(body);
  const marked = !hasSlot && args ? body.replace(/^([ \t]*Задача:[ \t]*)(?:\r?\n|$)/m, (all, head) => `${head}\n${args}\n`) : null;
  const text = hasSlot ? body.replace(slot, () => args) : !args ? body
    : marked !== body ? marked : `${body.trimEnd()}\n\n${prompt}`;
  return { name, file, text: text.replace(/^\s+|\s+$/gu, '') };
}

export const SKILL_PROMPT_BYTES = 8192;
export function selectedSkillPrompt(selected, session, events) {
  if (!selected.length) return '';
  let room = SKILL_PROMPT_BYTES;
  const parts = ['[harness] Навыки выбраны пользователем. Применяй их к поручению в пределах прав, правил делегирования и проверок. Загрузка не подтверждает выполнение.'];
  for (const { name, native, procedure, material } of selected) {
    const trace = { name, source: 'selection', state: 'procedure' };
    events?.push(trace);
    if (procedure) {
      parts.push(`$${name}: используй inspect_context(include_procedures:true) и workflow_procedure. Соблюдай подтверждения для выбранного изменения.`);
      continue;
    }
    const bytes = Buffer.byteLength(material.text);
    if (native && session.providerTools?.skill) {
      trace.state = 'native';
      parts.push(`$${name}: вызови skill с аргументами ${JSON.stringify(material.invocation.args)}.`);
    } else if (bytes <= room) {
      trace.state = 'inline';
      room -= bytes;
      parts.push(`$${name} · инструкция\n${material.text}`);
    } else {
      trace.state = 'reference';
      parts.push(`$${name}: прочитай инструкцию по доступному пути ${JSON.stringify(material.file)}. Если доступ закрыт, сообщи об этом.`);
    }
  }
  return parts.join('\n\n');
}

/** Run the pinned procedure with the same argument rules as a manually selected command. */
export function documentProcedurePrompt(resource, original, context, expand = true) {
  if (!resource) return { prompt: [context, original].filter(Boolean).join('\n\n') };
  const { name, file, text } = resource;
  const command = '/' + name + ' ' + original;
  if (resource.kind === 'command') {
    const expanded = expand && path.extname(file).toLowerCase() === '.md' && expandCommandBody(name, file, text, original, command);
    if (expanded) {
      return { method: 'expanded-command', prompt: [context, expanded.text, !expanded.text.includes(original) && original].filter(Boolean).join('\n\n') };
    }
    if (/!\{|@\{/.test(text)) {
      return { prompt: [context, `Команда /${name} требует подстановок до проверки полномочий. Проверь доступность штатной операции OpenSpec через sdd_scope.`, original].filter(Boolean).join('\n\n') };
    }
    return { method: 'native-command', prompt: [command, context].filter(Boolean).join('\n\n') };
  }
  const invoke = 'Вызови установленный инструмент skill с аргументами ' + JSON.stringify({ skill: name }) +
    '. Если инструмент загрузки недоступен, используй приложенный текст этого же навыка из выбранной области.';
  return { method: 'skill-context', prompt: [context, invoke, text, original].filter(Boolean).join('\n\n') };
}

// A custom command reaches the model as text and the model loads it with the skill tool, first
// (test/fixtures/gigacode.slash.ndjson). The harness preamble behind it («find the harness tools first») once took that
// first step's place and the command never ran: this line goes between the command and the preamble.
const commandHint = (name) => `[harness] Это сообщение — команда /${name}. Если её инструкций ещё нет выше в твоём контексте, твой первый шаг — загрузить её инструментом skill ({"skill":"${name}"}) и дальше работать по ней. Справка харнеса ниже её не заменяет: инструменты harness ищи, когда они понадобятся.`;

function gigacodeFollowup(method, params) {
  if (method !== 'qwen/notify/session/prompt-suggestion') return;
  if (params?.v !== 1) return null;
  const { sessionId, promptId, suggestion } = params;
  if (typeof sessionId !== 'string' || !sessionId.trim() || typeof promptId !== 'string' || !promptId.trim()
    || typeof suggestion !== 'string' || !suggestion.trim() || suggestion.length > 500) return null;
  return { sessionId, promptId, text: suggestion };
}

const GIGA_SETTINGS_ENV = 'GIGACODE_SYSTEM_SETTINGS_PATH';

// Only the provider's specific "404 Model not found" reply, not arbitrary
// errors, tool results, echoed prompts or a generic HTTP 404.
/** Only explicit refusals observed before any work. Generic 5xx responses
 * do not establish whether the provider accepted a request. */
function gigaModelBusy(failure) {
  const { code, httpStatus, message, details } = failure ?? {};
  const status = httpStatus ?? (code === -32603 ? Number(/^(?:HTTP\s+)?(429|503)\b/i.exec(details)?.[1]) : code);
  if (![429, 503].includes(status) || ![-32603, status].includes(code)) return false;
  if (code === 429 && !details && message === 'Rate limit exceeded. Try again later.') return true;
  if (details && (code !== -32603 || message !== 'Internal error')) return false;
  const text = String(details || message || '').trim();
  const match = /^(?:(?:HTTP\s+)?(429|503)[ :]+)?(?:model is overloaded[.!]?(?: please retry later[.!]?)?|модель перегружена[.!]?(?: попробуйте позже[.!]?)?)$/iu.exec(text);
  return !!match && (!match[1] || Number(match[1]) === status);
}

function gigaModelNotFound(failure) {
  if (!failure || ![-32603, 404].includes(failure.code) ||
      failure.httpStatus != null && failure.httpStatus !== 404) return false;
  const message = String(failure.message ?? '').trim();
  const details = String(failure.details ?? '').trim();
  if (details && !/^Internal error:?$/i.test(message)) return false;
  const reason = details || message.replace(/^Internal error:\s*/i, '');
  return /^(?:HTTP\s+)?404[ :]+Model not found[.!]?$/i.test(reason) ||
    (failure.httpStatus === 404 || failure.code === 404) && /^Model not found[.!]?$/i.test(reason);
}

const gigacodeLauncher = () => {
  const base = geminiFamily('gigacode', {
    editorHint: 'Перед правкой существующего файла прочитай нужный участок через read_file в этой сессии. После отказа сверь путь и перечитай его перед повтором. Не заменяй файл целиком ради обхода отказа.',
    acpFlag: '--experimental-acp', quickArgs: ['--safe-mode'], compressCommand: '/compress', contextCommand: '/context',
    contextDetailCommand: '/context -d', command: 'gigacode', settingsEnv: GIGA_SETTINGS_ENV, firstEventTimeoutMs: 120000,
    tasksCommand: '/tasks',
    continueArgs: ['-c'], approvalModeMap: { auto: 'auto-edit' }, allowedToolsFlag: '--allowed-tools', allowedTools: DEFAULT_ALLOWED_TOOLS, autoSandbox: null,
    partialMessagesFlag: null /* opt-in: on the target 2 of 3 tool calls then came without arguments (VERIFY) */, stripModelSuffix: true,
    // The agent runs on the person's own ~/.gigacode: its protected storage holds the sign-in, and a data folder per run
    // (QWEN_HOME under the run folder) started every chat, sub-agent and model discovery signed out — each one opened a
    // browser login. Collisions of parallel starts on that store («store is busy») are kept off by the start slots
    // (agents.<id>.maxStarting) and retried. agents.<id>.isolatedHome: true brings the folder per run back.
    env: (ctx) => ({
      ...(ctx.agentCfg.settingsEnv ? { [ctx.agentCfg.settingsEnv]: ctx.settingsPath } : {}),
      // The launcher alias is available to wrappers. GigaCode itself always reads this key.
      [GIGA_SETTINGS_ENV]: ctx.settingsPath,
      ...(ctx.agentCfg.isolatedHome === true ? { QWEN_HOME: path.join(path.dirname(ctx.settingsPath), 'home') } : {}),
    }),
    envKeys: (ctx) => [GIGA_SETTINGS_ENV, ...(ctx?.agentCfg?.isolatedHome === true ? ['QWEN_HOME'] : [])],
    // an outside env may carry the agent's store of the harness itself (a test run, an agent terminal): the launcher's
    // own choice has to win over that leftover
    // its MCP tools are deferred: a call by a guessed name («harness_worker_done») is refused until tool_search registers them
    toolsHint: `Инструменты harness отложены. Перед первым вызовом найди нужную схему через tool_search. Для plan_status используй ${GIGA_PLAN_SEARCH}. Вызывай только найденные инструменты. Точные имена других инструментов: mcp__harness__worker_done, mcp__harness__ask, mcp__harness__agent, mcp__harness__send_message.`, commandHint,
    peerReplyTool: 'mcp__harness__send_message',
    commandsHome: '.gigacode',
  }, (cfg) => resolveGigacode(cfg));
  // a family launcher already has env/envKeys of its own: these replace them
  const own = { env: base.defaults.env, envKeys: base.defaults.envKeys, acpFollowup: gigacodeFollowup, acpCompression: gigaCompression,
    parse: (o, state = {}) => normalize(o, Object.assign(state, { usageStyle: 'gigacode' })),
    acpModelNotFound: gigaModelNotFound,
    acpModelBusy: gigaModelBusy,
    acpFollowupPromptId: (result) => typeof result?.promptId === 'string' && result.promptId.trim() ? result.promptId : null };
  return Object.assign(base, own, { facilities: gigacodeFacilities, hookSnapshot: gigacodeHookSnapshot });
};

export const launchers = {
  // cold start (hundreds of tools, ~9 MCP servers) can take 30-60 s before system/init
  // quickArgs: one-off helper runs (commit/PR messages) start without MCP/skills/hooks (VERIFY --safe-mode on the target)
  gigacode: gigacodeLauncher(),
  qwen: geminiFamily('qwen', { command: 'qwen', settingsEnv: 'QWEN_CODE_SYSTEM_SETTINGS_PATH', firstEventTimeoutMs: 30000, approvalModeMap: { auto: 'auto-edit' }, allowedToolsFlag: '--allowed-tools', allowedTools: DEFAULT_ALLOWED_TOOLS }),
  gemini: geminiFamily('gemini', { command: 'gemini', settingsEnv: 'GEMINI_CLI_SYSTEM_SETTINGS_PATH', firstEventTimeoutMs: 30000 }),
  claude,
  mock: geminiFamily('mock', {
    command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-agent.js')],
    settingsEnv: 'MOCK_AGENT_SETTINGS_PATH',
    firstEventTimeoutMs: 15000,
    contextCommand: '/context', // answers with a fixed breakdown, like GigaCode
    allowedToolsFlag: '--allowed-tools', // the mock behaves like GigaCode
    commandHint,
    commandsHome: '.gigacode',
  }),
};
