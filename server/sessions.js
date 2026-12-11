import { retainedWorkSessions, settledWorkSession, workParents } from './session-retention.js';
import { createExecutionAdmission, createMemoryPressure, executionLimits } from './execution-admission.js';
import { pendingWorktreeCreation } from './worktree-creation.js';
// Session manager: chat sessions (one CLI process per turn, queue of deliveries that wakes the session),
// terminal sessions (PTY), statuses, transcripts. Orchestration plugs in through hooks (preamble, turnEnded).
import { samePath, insidePath } from './workspace-paths.js';
import fs from 'node:fs';
import { structuredObservation } from './orchestration-evidence.js';
import os from 'node:os';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import path from 'node:path';
import { clipboardLabelText } from './clipboard-attachments.js';
import { nativeLead, nativeWork } from './native-workflow.js';
import { discoverSddWorkflows, readSddWorkflow } from './sdd-workflows.js';
import { authorizesInvestigationEdit, documentationOnly, investigationRequest, investigationTaskContext, executionChoice, simpleWorkQuestion, workControlIntent, workflowContext } from './workflow-intent.js';
import { turnWorkBrief } from './work-brief.js';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { ACP_POOL_DEFAULTS, CODE_ROOT, effectiveTransport } from './config.js';
import { agentMcpServersFor, agentProfileText, documentProcedurePrompt, gigaShellExitCode, resolveMcpAccess, cliReadsMcpFile, FULL_ACCESS_MODES, launchers, routedApprovalMode, routedCoordinator, startupNote } from './launchers.js';
import { runTurn, isAlive, processIdentity, processStartTime, spawnOptions, endChild, exitCodeText, readTail } from './runner.js';
import { connectionKey, connectionView } from './agent-connection.js';
import { catalogueHit, constrainedModels, gradeChoices, isModelGrade } from './models.js';
import { mcpChildEnv } from './mcp-client.js';
import { mcpResultReceipt } from './required-mcp.js';
import { makeMcpLease, validMcpLease } from './mcp-lease.js';
import { readRegistry } from './registry.js';
import { delegatedSessionId, delegationSource } from './delegation.js';
import { acpProviderId, createAcp } from './acp.js';
import { pendingMutations } from './integrations/mutations.js';
import { continuationCheckpoint, continuationEvidence, inspectContinuationTree } from './chat-continuation.js';
import { deliveryHash, deliveryKey, deliveryReceipt } from './delivery.js';
import { acpFailureDisposition, acpRecoveryContext, acpRecoveryReason, RECOVERY_PROMPT, recoveryDiagnostic, redactHistory } from './acp-recovery.js';
import { parseContextUsage, contextBreakdown, contextGauge } from './context-usage.js';
import { canCarryAdvice, splitAdviceEcho, steerInput, steerNotice, steerReply } from './steer.js';
import { autonomyDirective, autonomyModes, autonomyProposal, workspaceAreas, workspaceFenced } from './workspace-operations.js';
import { nextMcpAssignment } from './mcp-assignment.js';
import * as git from './git.js';
import { recordGitWrite } from './commit-scope.js';
import { backgroundLaunch, backgroundResult, backgroundShell, backgroundSteps, outputFileIn, shellStatus } from './background-agents.js';

import { behaviorRevision, confirmAdvice, observeBehavior, reserveAdvice, resetBehavior, successfulQuery, verifyBuildAdvice } from './behavior-guard.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const artifactMcpCall = (s, call) => call && (s.plan?.requiredMcp ?? s.requiredMcp)?.some(req =>
  req.artifactPath && call === `mcp__${req.server}__${req.tool}`);
// Windows caps a whole command line at 32767 UTF-16 units (Linux one argument at 128 KiB): a longer prompt goes in a file
const ARGV_PROMPT_MAX = 24000;
export const newId = (prefix, bytes = 4) => `${prefix}_${randomBytes(bytes).toString('hex')}`;
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };



/**
 * session.includeDirs: absolute existing folders, de-duplicated, without cwd and its ancestors (the CLI sees those
 * anyway). `strict` (API input) rejects a bad entry; auto-filled lists just drop it.
 */
export function normalizeIncludeDirs(dirs, cwd, strict = true) {
  if (dirs == null) return [];
  if (!Array.isArray(dirs) || dirs.some((d) => typeof d !== 'string')) fail(400, 'includeDirs: нужен массив путей к папкам');
  const out = [];
  for (const d of dirs) {
    const ok = path.isAbsolute(d) && isDir(d);
    if (!ok) {
      if (strict) fail(400, `includeDirs: не существующая абсолютная папка: ${d}`);
      continue;
    }
    const p = path.resolve(d);
    if (cwd && insidePath(p, cwd)) continue;
    if (!out.some((x) => samePath(x, p))) out.push(p);
  }
  return out;
}
const tail = (text) => (text ? `\n\nstderr:\n${text.slice(-2000).trim()}` : '');
const fence = (lines) => `\`\`\`text\n${lines.join('\n')}\n\`\`\``;
const REGISTRY_POLL_MS = 2000;
const QUESTION_TOOLS = ['ask_user_question', 'ask_user', 'AskUserQuestion']; // VERIFY the real GigaCode name
export { FULL_ACCESS_MODES }; // upstream's place; the list itself stays in launchers.js (one source for both modules)
// confirmed: `GigaCode requires permission to use "run_shell_command", but that permission was declined (...)`
// What a CLI writes when it refused a call for lack of permission (GigaCode: «requires permission to use "X", but that
// permission was declined (non-interactive mode cannot prompt for confirmation)»). Never bare words such as «permission»
// or «запрещён»: an ordinary tool error that quotes its arguments (a sub-agent's prompt) is not a denial.
const DENIAL_RE = /(requires permission to use|permission (was|has been) (declined|denied)|cannot prompt for confirmation|haven't granted it yet)/i;
const EDIT_TOOLS = /^(write_file|replace|edit|edit_file|write|apply_patch|create_file)$/i;

/** The allow-list entry for a denied call: run_shell_command(<first non-cd command word>), else the tool name. */
export function permissionPattern(tool, input) {
  if (!/shell|bash|command/i.test(tool) || typeof input?.command !== 'string') return tool;
  const first = input.command.split(/&&|\|\||;|\|/).map((x) => x.trim()).find((x) => x && !/^cd(\s|$)/i.test(x));
  const word = first?.match(/^"([^"]+)"|^'([^']+)'|^(\S+)/);
  const name = word ? (word[1] ?? word[2] ?? word[3]).split(/[\\/]/).pop().replace(/\.(exe|cmd|bat)$/i, '') : null;
  return name ? `${tool}(${name})` : tool;
}

/** A denied tool_result -> { tool, reason } or null (agents.<id>.denialPattern overrides the default). */
function denialOf(agentCfg, ev, fallbackTool) {
  const text = String(ev.output ?? '');
  if (!ev.isError || !(agentCfg?.denialPattern ? new RegExp(agentCfg.denialPattern, 'i') : DENIAL_RE).test(text)) return null;
  return { tool: text.match(/requires permission to use "(.+?)"/i)?.[1] || fallbackTool || 'tool', reason: text.slice(0, 2000) };
}
export const PERMISSION_OPTIONS = [
  { id: 'allow_once', label: 'Разрешить один раз' },
  { id: 'allow_session', label: 'Разрешать в этой сессии' },
  { id: 'allow_project', label: 'Разрешать всегда в этом проекте' }, // only for a session in a project (workspaceId)
  { id: 'reject', label: 'Запретить' },
];
/** First line of the first message as a chat title: ≤ 60 chars, a leading slash dropped («/full-task PROJ-1» → «full-task PROJ-1»). */
export const titleFrom = (text) => String(text).split('\n').map((l) => l.trim()).find(Boolean)?.replace(/^\//, '').replace(/\s+/g, ' ').slice(0, 60) || null;
/** «<profile> · <first line of the assignment, ≤ 50>» for a sub-agent's chat. */
export const subagentTitle = (profile, spec) => [profile, titleFrom(spec || '')?.slice(0, 50)].filter(Boolean).join(' · ');
/** "262k" → 262000, "1M" → 1000000, "128000" → 128000; null when not a size. */
export const contextSize = (v) => {
  const m = String(v ?? '').trim().match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/);
  return m ? Math.round(Number(m[1]) * ({ k: 1e3, m: 1e6 }[m[2]?.toLowerCase()] ?? 1)) : null;
};
/** Exit codes as signed numbers: Windows reports a forced end as 4294967295 (= -1). */
/** A tool call whose turn ended without its result (stopped, crashed, the harness restarted): never «running» again. */
export const UNFINISHED_TOOL = 'Ход закончился без результата этого вызова.';
const MCP_GRACE_MS = 60000; // GigaCode connects its MCP servers at start: a minute with no word from them is none
export const MCP_MISSING = 'Связь с MCP харнесса не подтверждена: процесс ещё не обращался к инструментам harness. Существующие исполнители сохраняются. Продолжайте делегирование через system MCP после восстановления связи.';

/**
 * The queued messages as one prompt. A slash command («/full-task …») works only as the prompt's first word: queued
 * behind a helper's report it went in as plain text and the command never ran. It goes first, the rest after it.
 */
export function promptOf(items) {
  const at = items.findIndex((i) => i.text.trimStart().startsWith('/'));
  const ordered = at > 0 ? [items[at], ...items.filter((_, n) => n !== at)] : items;
  return ordered.map((i, n) => (n === 0 && at >= 0 ? i.text.trimStart() : i.text)).join('\n\n');
}

const EDIT_TOOL = /^(edit|replace|write_file|writefile|write|multiedit|apply_patch|create_file|str_replace\w*)$/i;
/**
 * What this chat was about, from the harness's own transcript, for an agent whose CLI session could not be loaded (a new
 * one has none of it): the task, the person's messages, the agent's latest answers, the files it changed. Turns before
 * `beforeTurn` only (the current turn's message goes as itself). '' when there is nothing before.
 */
export function recapText(messages, beforeTurn, max = 9000, intro = '[harness] Твоя прежняя сессия не загрузилась (ошибка CLI), это новая — без прежнего контекста. Ниже — запись этого чата в харнессе:') {
  const past = messages.filter((m) => (m.turn ?? 0) < beforeTurn);
  if (!past.some((m) => m.kind === 'user' || m.kind === 'assistant')) return '';
  const cut = (t, n) => (t.length > n ? `${t.slice(0, n)}…` : t);
  const first = past.find((m) => m.kind === 'user');
  const edited = [...new Set(past.filter((m) => m.kind === 'tool' && m.tool && EDIT_TOOL.test(m.tool.name) && m.tool.status !== 'error')
    .map((m) => m.tool.input?.file_path ?? m.tool.input?.absolute_path ?? m.tool.input?.path).filter((p) => typeof p === 'string'))];
  const lines = past.filter((m) => m !== first && (m.kind === 'user' || m.kind === 'assistant') && m.text?.trim())
    .map((m) => `${m.kind === 'user' ? 'Человек' : 'Ты'}: ${cut(m.text.trim(), m.kind === 'user' ? 800 : 600)}`);
  const head = [
    intro,
    'продолжай с того места, где остановился; не начинай заново и не переделывай сделанное (проверь по файлам и git).',
    first ? `\nПервое сообщение (задача):\n${cut(first.text.trim(), 1500)}` : '',
    edited.length ? `\nФайлы, которые ты уже менял: ${edited.slice(0, 40).join(', ')}` : '',
  ].filter(Boolean).join('\n');
  // the latest exchanges matter most: keep from the end while it fits
  const tail = [];
  let size = head.length;
  for (const l of lines.reverse()) {
    if (size + l.length > max) break;
    tail.unshift(l);
    size += l.length + 1;
  }
  return [head, tail.length ? `\nПоследнее в чате:\n${tail.join('\n')}` : ''].filter(Boolean).join('\n');
}
export const settledTool = (tool) => ({ ...tool, status: 'error', output: tool.output ?? UNFINISHED_TOOL });

export const signedCode = (code) => (Number.isInteger(code) && code > 0x7fffffff ? code - 0x100000000 : code);

/** A structured question tool call -> { text, options: [{label, description?}], multiSelect } (tolerant of shapes). */
export function parseQuestion(input = {}) {
  const one = (q, outer = {}) => {
    const opts = Array.isArray(q.options) ? q.options : Array.isArray(outer.options) ? outer.options : [];
    return {
      text: String(q.question ?? q.text ?? q.prompt ?? outer.question ?? ''),
      options: opts.map((o) => (typeof o === 'string' ? { label: o } : { label: String(o?.label ?? o?.text ?? o?.value ?? ''), ...(o?.description ? { description: String(o.description) } : {}), ...(outer.source === 'routing' && o?.value ? { value: String(o.value) } : {}) })).filter((o) => o.label),
      multiSelect: !!(q.multiSelect ?? outer.multiSelect),
    };
  };
  const list = Array.isArray(input?.questions) ? input.questions.filter((q) => q && typeof q === 'object') : [];
  if (list.length < 2) return one(list[0] || input || {}, input || {});
  // several questions in one call: all of them in one card (the text lists them for the inbox), answered together
  const parts = list.map((q) => ({ ...one(q), ...(q.header ? { header: String(q.header) } : {}) }));
  return { text: parts.map((p, i) => `${i + 1}. ${p.text}`).join('\n'), options: [], multiSelect: false, parts };
}

/**
 * Working folder of a session created without cwd/workspace: a chat gets its own folder (survives restarts), an agent
 * terminal (the interactive CLI, e.g. the one-time GigaCode login) starts in <dataDir>/chats/login, a shell in the root.
 */
export function defaultCwd({ kind, agentTerminal, dataDir, id, root }) {
  if (kind === 'chat') return path.join(dataDir, 'chats', id);
  return agentTerminal ? path.join(dataDir, 'chats', 'login') : root;
}

let ptyModule; // undefined = not tried, null = failed
let ptyError = '';
async function loadPty() {
  if (ptyModule === undefined) {
    try {
      const m = await import('@lydell/node-pty');
      ptyModule = m.default ?? m;
    } catch (e) {
      ptyModule = null;
      ptyError = e.message;
    }
  }
  if (!ptyModule) fail(501, `Терминалы недоступны: не загружается @lydell/node-pty (${ptyError})`);
  return ptyModule;
}

/** Why a running turn could not be continued: the machine rebooted after it started, the harness crashed, or a restart. */
export function interruptReason({ startedAt, bootTime, crashed }) {
  if (startedAt && bootTime > startedAt) return 'reboot';
  return crashed ? 'crash' : 'harness_restart';
}

/** POSIX terminals: a UTF-8 locale when the harness itself runs without one (Cyrillic output). */
const utf8Locale = () => (process.platform !== 'win32' && !process.env.LANG && !process.env.LC_ALL ? { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } : {});

/**
 * What a CLI turn gets beyond the harness's own env: the launcher's choice (settings file, the agent's data folder) wins
 * over an outside QWEN_HOME / GIGACODE_HOME — a harness started from a test run or an agent terminal would otherwise put
 * every agent on one store, where they lock each other out («store is busy»).
 */
export function sessionEnv(ctx, launcher = launchers[ctx.agentCfg.launcher] || {}) {
  const own = { ...launcher.env?.(ctx), ...(ctx.workspaceRuntime ? {
    TEMP: ctx.workspaceRuntime, TMP: ctx.workspaceRuntime, TMPDIR: ctx.workspaceRuntime,
  } : {}) };
  const drop = new Set(launcher.envKeys?.(ctx) || []);
  const env = mcpChildEnv(ctx.config, { ...process.env, ...ctx.agentCfg.env, ...ctx.exe?.env }, ctx.agentMcpServers || {});
  for (const k of drop) if (!(k in own)) delete env[k];
  if (process.platform === 'win32') {
    const managedKeys = new Set([...drop, ...Object.keys(own)].map((key) => key.toUpperCase()));
    for (const key of Object.keys(env)) {
      if (managedKeys.has(key.toUpperCase()) && !Object.hasOwn(own, key)) delete env[key];
    }
  }
  return { ...env, ...(ctx.harnessMcp?.env || {}), ...own };
}

/**
 * node-pty's Windows kill() asks a forked helper for the console's processes and, when that fails because the shell is
 * already gone, process.kill()s the shell's pid ~5 s later - a pid Windows may have given to another process by then
 * (it killed agents and git runs of other sessions). Closing the pseudoconsole ends the attached processes anyway.
 */
function killPty(p) {
  if (!p) return;
  // shortcut: patches a private node-pty field (WindowsPtyAgent._getConsoleProcessList); re-check on a node-pty upgrade
  if (process.platform === 'win32' && p._agent) p._agent._getConsoleProcessList = () => Promise.resolve([]);
  try { p.kill(); } catch {}
}

const brief = (input) => {
  if (input == null) return '';
  const text = String(typeof input === 'string' ? input : input.command ?? input.file_path ?? input.path ?? JSON.stringify(input));
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
};

export function createSessions({ config, store, bus, getUrl, catalog = null, crashed = false, issueAgentToken }) {
  const db = store.db;
  const rt = new Map(); // sid -> runtime state (not persisted)
  const contextReports = new Map();
  const contextProbes = new Map();
  const contextReportMaxAge = 5 * 60000;
  store.keepLoaded = (sid) => !!rt.get(sid)?.running; // a streaming turn keeps its transcript in memory
  // agents.<id>.transport "acp": long-lived agent processes; session.warm = its process is loaded
  const memoryPressure = createMemoryPressure(() => config.orchestration?.minFreeMemoryMiB);
  const acp = createAcp({
    settings: agent => config.agents[agent] ?? {},
    memoryPressure,
    onCapacity: () => admission.wake(),
    hasWaiters: () => [...rt].some(([sid, r]) => r.waitingForConnection && admission.waiting(sid)),
    heldBySession(sid, externalId, agent) {
      const s = find(sid);
      const r = rt.get(sid);
      if (!s || s.agent !== agent || s.externalSessionId !== externalId || s.launcherId !== config.agents[agent]?.launcher ||
          externalCli(s) || providerReserved(s)) return 'provider_identity';
      if (s.waitingFor || s.openQuestionCount) return 'waiting_' + (s.waitingFor || 'answer');
      if (r?.running || r?.selfTurn || s.turnClosing || s.stopping || db.acpInFlight?.[sid]) return 'turn';
      if (s.bgShells?.length || r?.bgHosts?.size || s.shellWakes?.some(w => w.deferUntil > Date.now())) return 'background';
      if ([...(r?.cur?.tools?.values() ?? [])].some(m => m.tool.status === 'running')) return 'tool_call';
      if (s.acpRecovery || s.interrupted || s.startBlocked || db.steerInFlight?.[sid] ||
          Object.values(db.deliveryBySession?.[sid] ?? {}).some(record => record.state === 'unknown_delivery')) return 'unknown_result';
      return null;
    },
    beforeEvict(sid, record) {
      // External receipts have no reliable session owner; an unresolved receipt protects all candidates.
      if (pendingMutations(config).length) throw new Error('external_operation');
      const s = find(sid);
      const { agentCfg, exe } = resolveAgent(s.agent, s.launcherId);
      if (acpProviderId(s.agent, s.cwd, connectionKey(exe, agentCfg), agentCfg.isolatedHome) !== record.provider)
        throw new Error('provider_changed');
      const previous = s.acpEvicted;
      s.acpEvicted = record;
      try { store.commitDb(); } catch (error) { s.acpEvicted = previous; throw error; }
    },
    onFileWritten: (sid, file, text) => recordGitWrite(store, file, createHash('sha256').update(text).digest('hex'), sid),
    blocksNative: () => managedDelegation(),
    onIdleEvents(sid, evs, invalidatesFollowup) {
      const current = rt.get(sid);
      if (current?.followup && invalidatesFollowup) {
        current.followup = null;
        const s = find(sid);
        if (s) emit(s);
      }
      selfTurn(sid, evs);
    },
    idleFullAccess: (sid) => { const s = find(sid); return !!s && fullAccess(s); },
    onWarm(sid, warm) {
      const s = find(sid);
      if (s && !!s.warm !== warm) {
        s.warm = warm;
        emit(s);
      }
      // the ACP process is gone (unloaded, restarted, crashed): the background sub-agents inside it went with it
      if (s && !warm) {
        for (const v of liveBackgrounds(sid)) pollBackground(s, v.id);
        endBackgrounds(s, 'Оборвался: процесс CLI, внутри которого работал этот фоновый субагент, завершился, а его ответа в файле нет.', 'failed');
      }
    },
  });
  const hooks = { preamble: () => '', turnEnded: () => {}, turnClosed: () => {}, midTurn: () => {} };

  const find = (sid) => db.sessions.find((s) => s.id === sid);
  const get = (sid) => find(sid) || fail(404, `сессия ${sid} не найдена`);
  function userInputRestriction(s) {
    if (s.virtual) return 'Внутренний субагент GigaCode: писать можно в родительский чат.';
    if (s.blindReview) return 'Слепое ревью получает только постановку, критерии и снимок.';
    if (s.workflowVerifier || s.sddParticipant) return 'Независимая проверка принимает только назначенную постановку.';
    return null;
  }
  const autonomy = (s) => leadOf(s, { includeArchived: true }).autonomy ?? 'independent';
  const continuityId = (sid) => {
    const seen = new Set([sid]);
    let root = find(sid)?.continuityRootId;
    while (root && !seen.has(root) && find(root)) {
      seen.add(root);
      sid = root;
      root = find(root)?.continuityRootId;
    }
    return sid;
  };
  const runDir = (sid) => path.join(store.dataDir, 'runs', sid);
  const registryDir = (sid) => path.join(runDir(sid), 'registry');
  const attachmentsDir = (sid) => path.join(runDir(sid), 'attachments'); // pasted screenshots (POST /api/sessions/:id/attachments)

  function runtime(sid) {
    if (!rt.has(sid)) {
      const s = find(sid);
      // s.turnCount: no transcript load just for the number (sessions from before it: once, then kept)
      const turn = s?.turnCount ?? store.messages(sid).reduce((m, x) => Math.max(m, x.turn || 0), 0);
      if (s) s.turnCount = turn;
      rt.set(sid, { queue: [], running: false, handle: null, turn, flags: {}, cur: null, pty: null, previewAt: 0, registrySig: '' });
    }
    return rt.get(sid);
  }

  function followupScope(s) {
    const settings = config.agents[s.agent];
    return JSON.stringify([s.agent, s.externalSessionId, s.cwd, s.branch, s.model, s.cliModel,
      s.approvalMode, config.orchestration?.strategy, settings?.model, settings?.approvalMode, sessionTransport(s)]);
  }

  const sessionTransport = (s) => s.transport ?? effectiveTransport(config.agents[s.agent]);

  function observeConnection(s, patch) {
    const active = rt.get(s.id)?.connection;
    if (!active || s.virtual) return;
    const meta = db.agentMeta[s.agent] ?? {};
    const view = connectionView(meta, active.key);
    const previous = view.transports[active.transport];
    db.agentMeta[s.agent] = { ...meta, connection: { key: active.key, ...view,
      transports: { ...view.transports, [active.transport]: { ...previous, ...patch, at: Date.now() } } } };
    store.save();
  }

  function publishSession(s) {
    const r = rt.get(s.id);
    let followup = r?.followup;
    if (followup && (followup.turn !== r.turn || followup.scope !== followupScope(s) || !s.warm || s.archived
      || s.acpRecovery || s.interrupted || s.queue?.length || s.waitingFor || s.openQuestionCount
      || ['error', 'stopped', 'failed'].includes(s.status))) {
      followup = r.followup = null;
    }
    const session = followup && !r.running && ['idle', 'done'].includes(s.status)
      ? { ...s, promptSuggestion: { turn: followup.turn, promptId: followup.promptId, text: followup.text,
        model: s.model || config.agents[s.agent]?.model || null } }
      : s;
    bus.send({ t: 'session', session: sessionView(session) });
  }

  function executionTask(s) {
    if (s.kind !== 'chat' || s.virtual || !(s.parentId || s.role === 'worker' && !s.atRoot ||
        s.workflow?.harness && !nativeLead(s) || documentationOnly(s))) return null;
    let root = s;
    const seen = new Set([s.id]);
    while (root.parentId && !seen.has(root.parentId)) {
      const parent = find(root.parentId);
      if (!parent) break;
      seen.add(parent.id);
      root = parent;
    }
    if (root.workRoute?.targets?.length) return 'chat:' + root.id;
    let taskId = root.taskId ?? s.taskId;
    const tasks = new Set();
    while (taskId && !tasks.has(taskId)) {
      tasks.add(taskId);
      const parent = db.tasks.find((task) => task.id === taskId)?.parentId;
      if (!parent) break;
      taskId = parent;
    }
    return taskId ? `task:${taskId}` : `chat:${root.id}`;
  }
  const admission = createExecutionAdmission({ canStart: s => {
    if (sessionTransport(s) !== 'acp') return true;
    const allowed = acp.canStart(s.id, s.agent);
    runtime(s.id).waitingForConnection = !allowed;
    if (!allowed && acp.waitingReason(s.id) === 'memory') return 'memory';
    return allowed;
  }, memoryPressure, config, taskKey: executionTask, running: () => db.sessions.flatMap((s) => {
    const r = rt.get(s.id);
    if (!r?.running || r.closedEarly || r.executionSuspended) return [];
    const scope = executionTask(s);
    return scope ? [scope] : [];
  }), onChange: budget => bus.send({ t: 'execution.budget', budget }) });
  admission.setPaused(db.runtimePaused === true);

  function emit(s) {
    if (s.warm && !rt.get(s.id)?.running) acp.changed();
    const r = rt.get(s.id);
    const active = !!(r?.running && !r.closedEarly && !r.executionSuspended);
    if (admission.hasPending() || active !== !!r?.lastAdmissionActive) admission.wake();
    if (r) r.lastAdmissionActive = active;
    store.save();
    publishSession(s);
    try {
      hooks.sessionChanged?.(s); // e.g. the agent badge of the session's task
    } catch (e) {
      console.error('[sessions] sessionChanged hook failed:', e);
    }
    return s;
  }

  /** The UI hint for unanswered questions, held permissions and authentication. */
  function setWaiting(s, what) {
    if (s.waitingFor === what) return;
    s.waitingFor = what;
    emit(s);
  }

  function questionRefs(open) {
    return open.map(m => ({
      sessionId: m.question.originSessionId ?? m.sessionId,
      questionId: m.question.originQuestionId ?? m.id,
      turn: m.question.originTurn ?? m.turn,
    }));
  }

  function refreshWaiting(s) {
    const list = store.messages(s.id);
    const open = list.filter((m) => m.kind === 'question' && m.question && !m.question.answered && !m.question.answer);
    const blocking = open.filter((m) => !m.question.originSessionId && !m.question.optional && !m.question.deferredUser);
    if (s.plan) s.pendingPlanQuestions = blocking.map((m) => m.id);
    const waiting = s.waitingFor === 'auth' ? 'auth'
      : list.some((m) => m.kind === 'permission' && m.permission && !m.permission.resolved) ? 'permission'
        : blocking.length ? 'answer' : null;
    const refs = questionRefs(open);
    const previous = s.openQuestionRefs ?? [];
    if (s.waitingFor === waiting && (s.openQuestionCount || 0) === refs.length &&
        previous.length === refs.length && previous.every((ref, i) => ref.sessionId === refs[i].sessionId &&
          ref.questionId === refs[i].questionId && ref.turn === refs[i].turn)) return;
    s.waitingFor = waiting;
    s.openQuestionCount = open.length;
    s.openQuestionRefs = refs;
    emit(s);
  }

  function questionDeadline(msg) {
    const configured = Number(config.orchestration?.askWaitMin);
    const minutes = Number.isFinite(configured) && configured > 0 ? Math.min(configured, 24 * 60) : 30;
    return msg.questionDeadlineAt ?? msg.at + minutes * 60000;
  }

  function endHeldQuestion(s, questionId) {
    const r = runtime(s.id);
    const held = r.cur?.heldQuestions?.get(questionId);
    if (!held || !r.running || r.stopRequested) return;
    r.cur.heldQuestions.delete(questionId);
    r.pausedForAnswer = true;
    if (held.reject) acp.answer(s.id, held.id, held.reject);
    r.handle?.stop();
  }

  function addMessage(s, fields) {
    const msg = { id: newId('m', 5), sessionId: s.id, at: Date.now(), kind: 'system', text: '', from: null, tool: null, turn: runtime(s.id).turn, ...fields };
    if (msg.kind === 'question' && msg.question && !msg.question.originSessionId) {
      if (!msg.question.optional && !msg.question.deferredUser) msg.questionDeadlineAt = questionDeadline(msg);
      if (s.plan) msg.question = { authority: { kind: 'user' }, ...msg.question, attemptId: s.plan.attemptId, revision: s.plan.revision };
    }
    store.putMessage(s.id, msg);
    bus.send({ t: 'msg', sessionId: s.id, msg, position: store.messageIndex(s.id, msg.id) });
    return msg;
  }

  function teamMessageFields(s, item, turn) {
    if (item.from === 'harness' && item.planTasks) return { planTasks: item.planTasks };
    if (!item.from || item.from === 'user' || item.from === 'harness') return {};
    const teamIntent = item.report ? 'report' : item.intent === 'question' ? 'question' :
      item.from === s.parentId && turn === 1 ? 'assignment' : 'message';
    return { teamIntent, ...(item.agentMessage ? { agentMessage: item.agentMessage } : {}) };
  }

  function trustedAgentMessage(from, message) {
    if (!message) return undefined;
    const sender = find(from);
    const { kind, priority, senderSessionId, senderRole, taskId, revision = null, subtype, originSessionId, questionId,
      expectedTurn, planRevision, options, deadlineAt, status } = message;
    if (!sender || sender.kind !== 'chat' || sender.virtual || sender.id !== senderSessionId ||
        sender.role !== senderRole || (sender.taskId ?? null) !== (taskId ?? null) ||
        !['message', 'question', 'answer', 'report', 'escalation'].includes(kind) || !['normal', 'important'].includes(priority)) {
      fail(400, 'Не удалось подтвердить автора межагентного сообщения');
    }
    return { kind, priority, senderSessionId, senderRole, taskId: taskId ?? null, revision,
      ...(subtype != null ? { subtype } : {}), ...(originSessionId != null ? { originSessionId } : {}),
      ...(questionId != null ? { questionId } : {}), ...(expectedTurn != null ? { expectedTurn } : {}),
      ...(planRevision != null ? { planRevision } : {}), ...(Array.isArray(options) ? { options } : {}),
      ...(deadlineAt != null ? { deadlineAt } : {}), ...(status != null ? { status } : {}) };
  }

  function updateMessage(s, msg) {
    store.putMessage(s.id, msg);
    bus.send({ t: 'msg', sessionId: s.id, msg, position: store.messageIndex(s.id, msg.id) });
  }

  // HARNESS_SERVER_JSON: harness-mcp finds a restarted harness there (its URL may change) and retries meanwhile
  function beginMcpAttempt(s, transport) {
    const r = runtime(s.id);
    s.mcpLease = makeMcpLease();
    r.mcpProcess = transport === 'acp' ? (s.warm && r.mcpProcess ? r.mcpProcess : makeMcpLease().id) : null;
    r.mcpActive = true;
    r.mcpLegacy = false;
  }

  function revokeMcpAttempt(s, r = runtime(s.id)) {
    r.mcpActive = false;
    r.mcpLegacy = false;
    s.mcpLease = null;
  }

  function harnessEnv(s) {
    const live = find(s.id);
    const processId = live && runtime(s.id).mcpProcess;
    const token = processId ? issueAgentToken(s.id, processId, 'bridge')
      : live?.mcpLease ? issueAgentToken(s.id, live.mcpLease.id) : '';
    return {
      HARNESS_URL: getUrl(), HARNESS_TOKEN: token, HARNESS_SESSION_ID: s.id,
      HARNESS_SERVER_JSON: path.join(store.dataDir, 'server.json'),
      ...(processId ? { HARNESS_CREDENTIAL_EXCHANGE: '1' } : {}),
      ...subagentEnv(s),
    };
  }
  /**
   * A harness sub-agent is a CLI process of its own: GigaCode fires no SubagentStart/SubagentStop for it (those are for its
   * built-in `agent`). Its hooks (metrics…) tell it by these: its type (the profile, like the built-in's agent_type), the
   * parent chat and the parent's CLI session id (the session_id the parent's own hooks report).
   */
  const subagentEnv = (s) => {
    if (!s.parentId) return {};
    const p = find(s.parentId);
    return {
      HARNESS_AGENT_TYPE: s.profile || 'agent',
      HARNESS_PARENT_SESSION_ID: s.parentId,
      ...(p?.externalSessionId ? { HARNESS_PARENT_CLI_SESSION_ID: p.externalSessionId } : {}),
    };
  };

  function agentConfiguration(agent, launcherId) {
    const agentCfg = config.agents[agent] || fail(400, `неизвестный агент «${agent}»`);
    if (agentCfg.enabled === false) fail(400, `агент «${agent}» выключен в настройках`);
    if (launcherId && agentCfg.launcher !== launcherId) {
      fail(409, `агент «${agent}» теперь использует лаунчер «${agentCfg.launcher}», а сессия начата с «${launcherId}»; сессия не меняет CLI — начните новый чат`);
    }
    const launcher = launchers[agentCfg.launcher] || fail(400, `у агента «${agent}» неизвестный лаунчер «${agentCfg.launcher}»`);
    return { agentCfg, launcher };
  }

  function resolveAgent(agent, launcherId) {
    const { agentCfg, launcher } = agentConfiguration(agent, launcherId);
    let exe;
    try {
      exe = launcher.resolve(agentCfg);
    } catch (e) {
      fail(400, e.message);
    }
    return { agentCfg, launcher, exe };
  }

  function checkMode(agentCfg, mode) {
    if (mode && agentCfg.approvalModes?.length && !agentCfg.approvalModes.includes(mode)) {
      fail(400, `режим подтверждений «${mode}» не из списка: ${agentCfg.approvalModes.join(', ')}`);
    }
  }

  const planning = () => config.orchestration?.strategy === 'plan';
  const teamLead = s => !s.parentId && s.role === 'coordinator' && s.workRoute?.executionMode === 'team';
  const approvalRestricted = (s) => !!(planning() || teamLead(s) || s.investigationOnly || documentationOnly(s) || nativeLead(s) ||
    s.readOnly || s.role === 'reviewer' || s.plan?.access === 'read');

  const restrictedApprovalMode = (s, requested) => planning() || s.investigationOnly ? 'plan' :
    routedApprovalMode(s.workflow?.approvalMode || requested);

  function approvalPolicy(s) {
    const cfg = config.agents[s.agent] ?? {};
    const requested = s.approvalMode || cfg.approvalMode || null;
    const supported = cfg.approvalModes || [];
    if (routedCoordinator(s)) {
      return { scope: 'delegated', requested: s.delegatedApprovalMode ?? s.approvalMode ?? cfg.approvalMode ?? null,
        mode: restrictedApprovalMode(s, requested),
        options: supported.filter((m) => supported.includes(routedApprovalMode(m))) };
    }
    if (approvalRestricted(s)) {
      return { scope: 'restricted', requested, mode: restrictedApprovalMode(s, requested),
        options: s.investigationOnly || s.workflow?.approvalMode ? [] : supported.filter((m) => m === 'plan' || m === 'default') };
    }
    return { scope: 'session', requested, mode: requested, options: supported };
  }

  function reconciliationRevision(s) {
    return createHash('sha256').update(JSON.stringify([s.id, s.reconciliation?.id, s.turnCount, s.interrupted?.at,
      s.cwd, s.worktreePath, s.branch, s.plan?.attemptId, s.externalSessionId, s.queue.map(item => [item.id, item.text, item.cut, item.deliveryMode])])).digest('hex');
  }

  function sessionView(s) {
    if (s.kind !== 'chat' || s.virtual) return s;
    const openQuestionRefs = s.openQuestionRefs ?? (s.openQuestionCount
      ? questionRefs(store.messages(s.id).filter(m => m.kind === 'question' && m.question && !m.question.answered && !m.question.answer)) : []);
    const window = contextWindow(s);
    const snapshot = cachedContextReport(s);
    const policy = contextPolicy(s, snapshot);
    const { profile: _profile, ...usage } = s.context ?? {};
    const ownership = { state: rt.get(s.id)?.cliHandoff ? 'handoff' : s.origin === 'cli' ? 'unknown' : 'harness',
      provider: s.launcherId ?? s.agent, externalSessionId: s.externalSessionId ?? null,
      workspaceId: s.workspaceId ?? null, cwd: s.cwd, lastSyncAt: s.cliSyncedAt ?? null };
    const wait = admission.waitReason(s.id);
    return { ...s, ownership, ...(s.startBlocked === 'reconciliation' && { reconciliationRevision: reconciliationRevision(s) }), contextWindow: window && { ...window, nominal: window.limit, ...policy }, contextLimit: compatibleContextLimit(window),
      ...(s.context ? { context: usage } : {}), contextMatchesWindow: matchingContextUsage(s),
      contextGauge: sessionContextGauge(s, policy, snapshot),
      openQuestionRefs, autonomy: autonomy(s), approvalPolicy: approvalPolicy(s), executionQueued: admission.waiting(s.id),
      ...(s.kind === 'chat' && !s.virtual && sessionTransport(s) === 'acp' ? { acpConnection: {
        ...acp.state(s.id), waiting: wait === 'memory' || wait === 'provider',
        waitReason: wait === 'memory' ? 'memory' : wait === 'provider' ? 'capacity' : null,
        lastEviction: s.acpEvicted?.reason ?? null,
      } } : {}),
      userInputRestriction: userInputRestriction(s),
      ...(rt.get(s.id)?.cutAt ? { stopping: true } : {}) };
  }

  /** Grades whose model a fresh discovery no longer lists (reported once per session on the first turn). */
  function droppedGrades(s) {
    const gone = catalog?.unavailable(s.agent) ?? { has: () => false };
    const grades = config.agents[s.agent]?.settings?.agents?.modelGrades || {};
    return Object.entries(grades).filter(([, id]) => gone.has(id));
  }

  /** Resolve the configured sandbox. Failure diagnostics never change the launch policy. */
  function sandboxed(s, cfg) {
    const defaults = launchers[cfg.launcher]?.defaults || {};
    let agentCfg = db.agentMeta[s.agent]?.partialUnsupported ? { ...cfg, partialMessagesFlag: null } : cfg; // the CLI rejected it once
    // only when the person says so: the user's own GigaCode hooks stay on in the harness's runs by default
    if (agentCfg.userHooks === false) agentCfg = { ...agentCfg, settings: { ...agentCfg.settings, disableAllHooks: true } };
    const sandbox = agentCfg.autoSandbox === undefined ? defaults.autoSandbox ?? null : agentCfg.autoSandbox;
    return sandbox === agentCfg.autoSandbox ? agentCfg : { ...agentCfg, autoSandbox: sandbox };
  }

  function runConfig(s, cfg) {
    return sandboxed(s, cfg);
  }

  function modelSelection(s, cfg, tried = []) {
    const grades = cfg.settings?.agents?.modelGrades || {};
    const grade = isModelGrade(cfg, s.model);
    const required = !!s.model && !grade && !s.adaptiveModel;
    const wanted = (grade ? grades[s.model] : s.model || cfg.model || grades.default) || null;
    const known = catalog?.known(s.agent) ?? new Set();
    const managed = !!(s.parentId || s.plan || s.workflowVerifier || s.targetRepair || s.routingId ||
      s.role === 'reviewer' || s.role === 'worker' || s.role === 'coordinator');
    const explicit = s.userModelOverride && s.userModelOverride === s.model && !grade && s.model.toLowerCase() !== 'inherit';
    const excluded = (id) => !id || !!s.modelExcludedIds?.some(model => catalogueHit([id], model)) ||
      s.modelExcludedFamilies?.includes(id.split('/').at(-1).match(/^[a-z]+/i)?.[0].toLowerCase());
    if (explicit && excluded(s.model)) {
      return { wanted: s.model, model: null, required: true, missing: true, candidates: [], grade: 'review' };
    }
    const hasAssignments = Object.values(grades).some(Boolean) || Object.values(cfg.settings?.agents?.modelGradeFallbacks ?? {}).some(list => list?.length);
    if (!explicit && constrainedModels(cfg) && (managed || grade || cfg.launcher === 'gigacode' && hasAssignments ||
        !s.model && cfg.settings?.agents?.modelGradeFallbacks?.default?.length)) {
      const byGrade = gradeChoices(cfg);
      const key = s.modelGrade || (grade ? s.model : [...byGrade].find(([, list]) => catalogueHit(list, s.model))?.[0])
        || (s.role === 'reviewer' ? 'review' : 'default');
      const configured = byGrade.get(key) ?? [];
      const selected = s.model && !grade && catalogueHit(configured, s.model);
      const eligible = (id) => !excluded(id) && !tried.some(previous => catalogueHit([id], previous));
      const choices = [...new Set([selected, ...configured].filter(eligible))];
      const allowed = known.size ? [...new Set(choices.map(id => catalogueHit(known, id)).filter(eligible))] : choices;
      return { wanted: s.model && !grade ? s.model : grades[key] ?? wanted, grade: key, required: true,
        missing: !allowed.length, model: allowed[0] ?? null, candidates: allowed, choices };
    }
    const rejected = s.rejectedLaunchModel;
    const hit = catalogueHit(known, wanted);
    const omitted = wanted && !required && (rejected === (hit || wanted).toLowerCase() || known.size && !hit);
    const alternative = omitted ? [cfg.model, grades.default].map(id => catalogueHit(known, id))
      .find(id => id && id.toLowerCase() !== rejected && id !== hit) : null;
    return { wanted, required, missing: !!wanted && !!known.size && !hit, model: omitted ? alternative || null : hit || wanted };
  }

  function modelUnavailable(s, model) {
    const available = [...(catalog?.known(s.agent) ?? [])].slice(0, 5);
    const replacements = available.length ? ` Доступные модели: ${available.join(', ')}.` : '';
    return `Модели «${model}» нет в актуальном каталоге. Выберите другую модель.${replacements}`;
  }

  const modelRejectedAtLaunch = (cfg, stderr = '') => /not present in the current backend catalogue/i.test(stderr) ||
    (!!cfg.modelsDiscovery?.missingPattern && new RegExp(cfg.modelsDiscovery.missingPattern, 'i').test(stderr));

  /** «Полный доступ»: permission requests are not put to the person (headless: the pre-allowed list is `*`; ACP: the
   * requests are answered as they come). A question is still the agent's own card: it waits for the answer in any mode.
   * `effectiveApprovalMode` is what the CLI of the LAST turn ran with — after a mode change it describes a different
   * mode, so it counts only while the chat has no mode of its own. */
  function fullAccess(s) {
    if (approvalRestricted(s)) return false;
    const requested = s.approvalMode || config.agents[s.agent]?.approvalMode;
    if (requested) return FULL_ACCESS_MODES.includes(requested);
    return FULL_ACCESS_MODES.includes(s.effectiveApprovalMode);
  }

  function nativeHookScope(session) {
    const seen = new Set();
    for (let s = session; s && !seen.has(s.id); s = s.parentId ? find(s.parentId) : null) {
      if (nativeWork(s) || documentationOnly(s) || s.workflowVerifier || s.sddParticipant) return true;
      seen.add(s.id);
    }
    return false;
  }

  function turnCtx(s, agentCfg, prompt, selection = modelSelection(s, agentCfg)) {
    const baseConfig = sandboxed(s, agentCfg);
    const cfg = documentationOnly(s) || s.readOnly ? { ...baseConfig, approvalModeMap: {} } : baseConfig;
    const { model, required, candidates, choices } = selection ?? modelSelection(s, cfg);
    const fence = workspaceFenced(s);
    const parent = s.parentId && find(s.parentId);
    const ownerApproval = parent && (parent.delegatedApprovalMode ?? parent.approvalMode) || s.approvalMode;
    const ownApproval = s.approvalMode;
    const auto = ['auto', 'auto-full', 'auto-edit'];
    const workspaceAuto = auto.includes(ownApproval) ||
      (s.plan?.access === 'read' && auto.includes(ownerApproval) && ownApproval === 'default' && !s.profile);
    const access = resolveMcpAccess(config, { cliReadsFile: cliReadsMcpFile(config, cfg), agentCfg: cfg, cwd: s.cwd, session: s });
    const r = runtime(s.id);
    if (r.cur) r.cur.nativeMcpRoutes = hooks.nativeMcpRoutes?.(s, access);
    return {
      prompt,
      session: { ...s, model, ...(fence ? { workspaceFence: true, workspaceAuto, approvalMode: ownApproval === 'plan' ? 'plan' : 'default' } : {}) },
      autonomy: () => autonomy(find(s.id) ?? s),
      workspaceToolAllowed: (name) => hooks.workspaceToolAllowed?.(find(s.id), name) === true,
      nativeHookScope: cfg.launcher === 'gigacode' && nativeHookScope(s),
      agentCfg: { ...cfg, model: null },
      acpModel: cfg.launcher === 'gigacode' ? null : model,
      acpWantedModel: model,
      acpModelChoices: choices ?? candidates,
      requireModel: cfg.launcher === 'gigacode' && required,
      settingsPath: s.settingsPath,
      mcpConfigPath: path.join(runDir(s.id), 'mcp.json'),
      harnessMcp: { command: process.execPath, args: [path.join(CODE_ROOT, 'mcp', 'harness-mcp.js')], env: harnessEnv(s) },
      // ACP gives the agent the harness server only (a chat's own MCP list comes from the CLI's settings.json), and the
      // one field that keeps a slow start from eating the whole init timeout
      mcpTimeoutMs: config.mcp?.acpStartTimeoutMs,
      harnessTimeoutMs: config.mcp?.harnessTimeoutMs,
      managedMcpDeny: access.excludedNames,
      agentMcpServers: access.runServers,
      // sub-agents through the harness: the CLI's own `agent` tool is off in its runs (launchers.js sessionSettings)
      noBuiltinAgent: managedDelegation(),
    };
  }

  function pollRegistry(s) {
    const r = runtime(s.id);
    const dir = registryDir(s.id);
    if (!fs.existsSync(dir)) return;
    const { items } = readRegistry(dir, { idleWindowSec: config.session.idleWindowSec });
    const sig = JSON.stringify(items);
    if (sig === r.registrySig) return;
    r.registrySig = sig;
    bus.send({ t: 'subagents', sessionId: s.id, items });
  }

  /** Output file of the newest turn of a session (runs/<sid>/turn-<n>.out.ndjson), or null. */
  function latestTurnFile(sid) {
    let best = null;
    try {
      for (const name of fs.readdirSync(runDir(sid))) {
        const m = name.match(/^turn-(\d+)\.out\.ndjson$/);
        if (m && (!best || Number(m[1]) > best.n)) best = { n: Number(m[1]), file: path.join(runDir(sid), name) };
      }
    } catch {}
    return best?.file ?? null;
  }

  // ---- startup recovery ----
  const toReattach = []; // turns that kept running (or finished) while the harness was down
  const toRespawn = []; // terminals that were alive: PTYs cannot outlive the server
  const startupAt = Date.now();
  function mutationTool(tool) {
    if (!tool) return false;
    const name = String(tool.name ?? '').split(/__|[.:]/u).at(-1).replace(/([a-z])([A-Z])/g, '$1_$2');
    if (/(?:^|_)(?:commit|push|(?:create|merge|close|decline|update)_pull_request|transition|set_status|change_status)(?:_|$)/i.test(name)) return true;
    return /^(?:run_shell_command|shell|exec)$/i.test(name) &&
      /\bgit\s+(?:[^\n;&|]*?\s)?(?:commit|push)\b/i.test(tool.input?.command ?? tool.input?.cmd ?? '');
  }

  function failedMutation(r) {
    return [...(r.cur?.tools?.values() ?? [])].some(({ tool }) => tool?.status === 'error' && mutationTool(tool));
  }
  const recoveringPlanChats = new Set(db.sessions.filter((s) => s.plan ||
    (s.workflowVerifier || s.role === 'reviewer') && find(s.workflowVerifier?.owner ?? s.parentId)?.plan).map((s) => s.id));
  /** session.interrupted { at, reason, lastActivity }: listed by GET /api/recovery until resumed or dismissed. */
  function markInterrupted(s, reason) {
    const msgs = store.messages(s.id);
    const tool = msgs.findLast((m) => m.kind === 'tool' && m.tool);
    const said = msgs.findLast((m) => m.kind === 'assistant' && m.text);
    const lastActivity = tool ? `${tool.tool.name} ${brief(tool.tool.input)}`.trim() : said ? brief(said.text) : null;
    const turn = msgs.filter((m) => m.turn === s.turnCount);
    const tools = turn.flatMap((m) => m.tool ? [m.tool] : []);
    const readOnly = tools.length > 0 && tools.every(({ name, status }) => status === 'ok' &&
      /^(?:read_file|read_text_file|list_directory|glob|grep_search)$/i.test(name));
    const unknownResult = s.lastEventKind === 'tool_running' ||
      tools.some((tool) => tool.status === 'running' || mutationTool(tool)) ||
      (!readOnly && turn.some((m) => m.deliveryState === 'unknown_delivery'));
    s.interrupted = { at: Date.now(), reason: reason ?? (unknownResult ? 'unknown_result' : interruptReason({ startedAt: s.pidStartedAt || s.lastActivityAt, bootTime: Date.now() - os.uptime() * 1000, crashed })), lastActivity };
    addMessage(s, { kind: 'system', text: s.interrupted.reason === 'unknown_result' ? 'Ход прервался во время работы инструмента. Сверьте результат перед продолжением.' : INTERRUPTED });
  }
  const INTERRUPTED = 'Harness перезапущен, ход прерван — отправьте сообщение, чтобы продолжить (контекст сохраняется через --resume)';
  for (const s of db.sessions) {
    if (s.contextLimit != null) s.contextLimit = contextLimit(s);
    // «прервана» left from an earlier restart (offered then, neither continued nor dismissed): not offered again — the
    // recovery dialog lists only what this restart cut; the chat keeps its «ход прерван» line and goes on with a message
    if (!recoveringPlanChats.has(s.id) && s.interrupted && s.interrupted.reason !== 'unknown_result' && !(s.interrupted.at >= startupAt)) s.interrupted = null;
    if (s.kind === 'chat') {
      s.queue = Array.isArray(s.queue) ? s.queue : []; // persisted deliveries survive a restart
      if (s.mcpRestart) {
        const server = s.mcpRestart;
        s.mcpInclude = (s.mcpInclude ?? []).filter(name => name !== server);
        delete s.mcpRestart;
        s.workerMcpResult = { server, state: 'limited', reason: 'Не подтверждена попытка прежнего запроса после перезапуска.' };
        addMessage(s, { kind: 'system', text: `MCP «${server}»: ${s.workerMcpResult.reason}` });
      }
      if (!s.transport && (s.warm || s.externalSessionId || s.everStarted || s.turnCount > 0 ||
          s.status === 'running' || s.acpRecovery || db.acpInFlight?.[s.id])) {
        const observed = store.messages(s.id).findLast((m) => ['headless', 'acp'].includes(m.runInfo?.transport))?.runInfo.transport;
        s.transport = s.warm || s.acpRecovery || db.acpInFlight?.[s.id] ? 'acp' :
          observed ?? config.agents[s.agent]?.legacyTransport ?? 'headless';
      }
      if ('runResult' in s) { // db from before `report`
        s.report ??= s.runResult && { ...s.runResult, at: s.lastActivityAt };
        delete s.runResult;
      }
    }
    s.queued = s.queue?.length ?? 0;
    if (s.warm) s.warm = false; // ACP processes do not survive a restart (reloaded on the next message)
    s.tokensIn ??= 0;
    s.tokensOut ??= 0;
    s.phase = null;
    if (s.kind === 'chat' && s.everStarted === undefined && (s.externalSessionId || s.tokensIn)) s.everStarted = true; // db from before the flag
    const stopping = s.stopping || recoveringPlanChats.has(s.id) && s.status === 'stopped';
    s.stopping = false;
    const closing = s.turnClosing; // the turn's result was in, only its process was still closing
    s.turnClosing = false; // a lingering process is not followed across a restart (re-attach sets it again at result)
    const acpFlight = db.acpInFlight?.[s.id];
    const headlessFlight = db.headlessInFlight?.[s.id];
    const inFlight = acpFlight ?? headlessFlight;
    const steerFlight = db.steerInFlight?.[s.id];
    if (steerFlight) settleSteerReply(s, steerFlight.outcome ?? 'unknown_delivery');
    if (s.compression?.state === 'running') {
      if (inFlight?.stage === 'preparing' && !stopping) s.compression = null;
      else if (inFlight || !s.pid || stopping) {
        s.compression.state = stopping ? 'stopped' : 'failed';
        if (!stopping) addMessage(s, { kind: 'error', text: 'Сжатие прервалось. Исход команды неизвестен, очередь сохранена.' });
        if (!inFlight) s.status = stopping ? 'stopped' : 'error';
      }
    }
    if (inFlight?.stage === 'preparing' && !s.acpRecovery) {
      // The persisted dispatch checkpoint is written before the first prompt byte.
      const ids = new Set(s.queue.map((item) => item.id));
      const cancelledCompression = stopping && s.compression?.state === 'stopped';
      const waiting = cancelledCompression ? [] : inFlight.items.filter((item) => !ids.has(item.id) && !deliveryCancelled(s.id, item));
      const recorded = new Map(store.messages(s.id).filter((m) => m.queueId).map((m) => [m.queueId, m]));
      s.queue.unshift(...waiting.map((item) => recorded.has(item.id) ? { ...item, recorded: true } : item));
      for (const item of inFlight.items) {
        const msg = recorded.get(item.id);
        if (!msg?.deliveryState) continue;
        msg.deliveryState = cancelledCompression || deliveryCancelled(s.id, item) ? 'cancelled' : 'queued';
        updateMessage(s, msg);
      }
      settleDeliveryItems(s.id, inFlight.items, cancelledCompression ? 'cancelled' : 'queued');
      Object.assign(s, { status: stopping || s.status === 'stopped' ? 'stopped' : 'idle', pid: null, queued: s.queue.length });
      if (acpFlight) delete db.acpInFlight[s.id];
      else delete db.headlessInFlight[s.id];
    } else if (acpFlight) {
      settleDeliveryItems(s.id, inFlight.items, 'unknown_delivery');
      const recovery = s.acpRecovery;
      const rearm = !stopping && recovery?.state === 'running' && recovery.stage === 'preparing' && !recovery.cancelled;
      retireProvider(s);
      Object.assign(s, { status: stopping ? 'stopped' : 'error', pid: null, interrupted: null, revive: null, startRetryAt: null });
      s.acpRecovery = rearm ? { ...recovery, state: 'required', resumePreparing: true } : {
        ...recovery, state: recovery?.state === 'running' ? 'exhausted' : 'required',
        reason: 'unknown_delivery', at: startupAt, turn: recovery?.turn ?? inFlight.turn, detail: null, ...(stopping ? { cancelled: true } : {}),
      };
      // Keep the accepted input even when the process stopped before a transcript was flushed.
      const existing = new Map(store.messages(s.id).filter((m) => m.queueId).map((m) => [m.queueId, m]));
      for (const item of inFlight.items) {
        if (deliveryCancelled(s.id, item)) continue;
        const msg = existing.get(item.id);
        if (msg) {
          if (msg.deliveryState !== 'completed' && (item.clientMessageId || item.deliveryMode === 'steer')) {
            msg.deliveryState = 'unknown_delivery';
            updateMessage(s, msg);
          }
        } else {
          addMessage(s, { kind: 'user', text: item.text, from: item.from, ...teamMessageFields(s, item, s.turnCount), queueId: item.id, clientMessageId: item.clientMessageId,
            ...(item.requestText ? { requestText: item.requestText } : {}),
            ...((item.clientMessageId || item.deliveryMode === 'steer') ? { deliveryState: 'unknown_delivery' } : {}) });
        }
      }
      delete db.acpInFlight[s.id];
      continue;
    }
    if (stopping && s.kind === 'chat') {
      s.status = 'stopped';
      if (s.interrupted?.reason !== 'unknown_result') s.interrupted = null;
    }
    if (s.virtual || s.continuityRootId) continue; // settled below, once we know which parents are re-attached
    if (s.kind === 'chat' && s.status === 'running' && s.pid && latestTurnFile(s.id)) {
      toReattach.push(s);
      runtime(s.id).running = true; // no new turn until resumeRuns() has decided about this one
      runtime(s.id).compressing = s.compression?.state === 'running';
      continue;
    }
    if (headlessFlight?.stage === 'dispatching') {
      finishDeliveryTranscript(s, headlessFlight, 'unknown_delivery');
      if (!stopping && !closing) {
        s.status = 'error';
        markInterrupted(s, 'unknown_result');
      } else if (stopping && !closing && store.messages(s.id).some((m) =>
        m.turn === headlessFlight.turn && mutationTool(m.tool))) {
        markInterrupted(s, 'unknown_result');
      }
    }
    s.pid = null;
    if (s.kind === 'chat' && s.status === 'running') {
      s.status = 'idle';
      if (!closing) markInterrupted(s); // an answered turn was not cut: no «прервана», nothing to resume
    } else if (s.kind === 'terminal' && s.status !== 'exited') {
      if (config.terminal?.autoRespawn !== false) toRespawn.push(s);
      else {
        s.status = 'exited';
        store.appendTermLog(s.id, '\r\n[harness restarted]\r\n');
      }
    }
  }
  // a built-in sub-agent chat whose parent turn did not survive the restart will never get its result: cut with it, so
  // the recovery row of its lead says «+N прерванных субагентов» (and the lead decides about each one)
  for (const v of db.sessions.filter((x) => x.virtual && x.status === 'running')) {
    if (!toReattach.some((p) => p.id === v.parentId)) {
      v.status = 'failed';
      v.interrupted = { at: Date.now(), reason: 'crash', lastActivity: null };
    }
  }
  store.save();

  // ---- chat turns ----

  /** Built-in sub-agent activity (parent_tool_use_id) -> compact lines on the parent tool call, not the main chat. */
  const SUBAGENT_TOOLS = /^(agent|fork|mcp__\w*__agent)$/i; // the built-in agent/fork and the harness's own `agent` tool
  const virtualId = (sid, toolId) => sid + '~' + toolId;

  const managedDelegation = () => config.orchestration?.subagents !== 'builtin';

  function stopNativeDelegation(s, c, reason, stopTurn = false) {
    if (!c.delegationBlocked) {
      c.delegationBlocked = reason;
      s.delegationBlocked = { reason, at: Date.now(), turn: runtime(s.id).turn };
      const text = reason === 'unverified_permission' ? 'Разрешение agent отклонено: источник вызова не подтверждён.'
        : reason === 'builtin_permission' ? 'Разрешение для встроенного делегирования GigaCode отклонено.'
          : 'Ход остановлен после сигнала о встроенном делегировании GigaCode.';
      addMessage(s, { kind: 'system', text: text + ' Продолжайте через system MCP. Запущенные исполнители сохраняются.' });
      emit(s);
    }
    const r = runtime(s.id);
    // This handle is the current parent attempt, never a PID inferred from a tool result or registry.
    if (stopTurn && !r.closedEarly && !r.stopRequested) {
      r.stopRequested = true;
      r.handle?.stop();
    }
  }

  function delegationProjection(s, ev, c) {
    const source = delegationSource(ev.name, ev.provenance);
    if (managedDelegation()) {
      if (source === 'native') stopNativeDelegation(s, c, 'builtin_tool', true);
      return null;
    }
    return source === 'native' || source === 'ambiguous' ? openVirtual(s, ev, c) : null;
  }

  /** Title, model and first message of a sub-agent chat, from the agent/fork call's input. */
  function virtualInfo(name, raw, agent, cwd, parentModel = null) {
    const input = raw && typeof raw === 'object' ? raw : {};
    const kind = input.subagent_type || (name.toLowerCase() === 'fork' ? 'fork' : 'agent');
    return {
      title: subagentTitle(kind, input.description || input.prompt),
      // the call names no model: the agent file's own `model:` is what the CLI runs it with (the card shows it)
      model: typeof input.model === 'string' ? input.model : profileModel(agent, cwd, input.subagent_type) ?? parentModel,
      prompt: typeof input.prompt === 'string' ? input.prompt : JSON.stringify(input),
    };
  }

  function profileModel(agent, cwd, type) {
    const text = agentProfileText(config.agents[agent], cwd, type);
    const head = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text ?? '')?.[1] ?? '';
    const model = /^model:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(head)?.[1] ?? null;
    return model && model.toLowerCase() !== 'inherit' ? model : null;
  }

  function openVirtual(s, ev, c) {
    const id = virtualId(s.id, ev.id);
    const existing = find(id);
    if (existing) return existing.id;
    const now = Date.now();
    const info = virtualInfo(ev.name, ev.input, s.agent, s.cwd);
    const v = find(id) || {
      id, kind: 'chat', virtual: true, nativeSource: 'gigacode', title: info.title, agent: s.agent, launcherId: null,
      cwd: s.cwd, workspaceId: s.workspaceId, worktreePath: s.worktreePath ?? null, worktreeKind: s.worktreeKind ?? null, system: !!s.system, branch: s.branch, role: 'subagent', parentId: s.id, taskId: s.taskId, status: 'running',
      externalSessionId: null, settingsPath: null, model: info.model, approvalMode: null,
      autoReport: false, queued: 0, preview: '', command: null, pid: null, tokensIn: 0, tokensOut: 0, phase: null, turnOffset: null,
      createdAt: now, lastActivityAt: now,
    };
    if (!find(id)) db.sessions.push(v);
    Object.assign(v, { status: 'running', lastActivityAt: now });
    emit(v);
    (c.virtualPrompts ||= new Map()).set(id, addMessage(v, { kind: 'user', text: info.prompt, from: s.id }));
    return id;
  }

  /** The real input arrived after the call (ACP): redo the chat's title, model and task message. */
  function fillVirtual(c, id, name, input) {
    const v = find(id);
    if (!v?.virtual) return;
    const info = virtualInfo(name, input, v.agent, v.cwd, v.model);
    Object.assign(v, { title: info.title, model: info.model ?? v.model });
    emit(v);
    const first = c.virtualPrompts?.get(id);
    if (first) {
      first.text = info.prompt;
      updateMessage(v, first);
    }
  }

  /** Events of a built-in sub-agent (parentToolId) go into its virtual chat with the usual message shapes. */
  function applyVirtual(s, c, ev) {
    const v = find(virtualId(s.id, ev.parentToolId));
    if (!v) return;
    const vc = (c.virtual ||= new Map()).get(v.id) || { assistant: null, thought: null, tools: new Map() };
    c.virtual.set(v.id, vc);
    v.lastActivityAt = Date.now();
    if (ev.type === 'init' && ev.model) {
      v.cliModel = ev.model;
      emit(v);
    } else if (ev.type === 'text' || ev.type === 'thought') {
      const kind = ev.type === 'text' ? 'assistant' : 'thought';
      vc[kind === 'assistant' ? 'thought' : 'assistant'] = null;
      if (ev.delta && vc[kind]) {
        vc[kind].text += ev.text;
        updateMessage(v, vc[kind]);
      } else {
        const m = addMessage(v, { kind, text: ev.text });
        vc[kind] = ev.delta ? m : null;
      }
      if (kind === 'assistant') v.preview = (vc.assistant?.text ?? ev.text).slice(-200);
    } else if (ev.type === 'tool_call') {
      vc.assistant = vc.thought = null;
      vc.tools.set(ev.id, addMessage(v, { kind: 'tool', text: ev.name, tool: { id: ev.id, name: ev.name, input: ev.input, output: null, status: 'running' } }));
    } else if (ev.type === 'tool_result') {
      vc.assistant = vc.thought = null;
      const m = vc.tools.get(ev.id);
      if (m) {
        m.tool = { ...m.tool, ...shellResultMetrics(m, ev), output: ev.output, status: ev.isError ? 'error' : 'ok' };
        updateMessage(v, m);
      }
    } else if (ev.type === 'error') addMessage(v, { kind: 'error', text: ev.text });
  }

  /** The parent's tool_result of the sub-agent call: its final answer and status. */
  function closeVirtual(s, ev) {
    const v = find(virtualId(s.id, ev.id));
    if (!v?.virtual) return;
    // a background one only answered «launched»: that is not its result
    const bg = backgroundLaunch(ev.output);
    addMessage(v, { kind: ev.isError ? 'error' : bg ? 'system' : 'assistant', text: ev.output || '(no output)' });
    Object.assign(v, { status: ev.isError ? 'failed' : 'done', preview: (ev.output || '').slice(-200), lastActivityAt: Date.now() });
    // a call the CLI refused before it ran (a deferred harness tool called without tool_search: «not found in registry»)
    // was no sub-agent: no row of its own beside the parent; the parent's step says it
    if (ev.isError && /not found in registry/i.test(ev.output || '')) v.archived = true;
    // a background sub-agent works on outside this stream, and its own output file settles it (pollBackground)
    if (bg) Object.assign(v, { background: true, backgroundFile: bg.outputFile, status: 'running', preview: '', backgroundLaunch: ev.output });
    emit(v); // stays beside its parent until the parent's turn ends (settleVirtuals), like Orca
    if (bg) watchBackground(s);
  }

  /** A headless permission card (in the PARENT for a sub-agent's denial: it is the parent's next turn that retries). */
  function permissionCard(s, { toolId, tool, input, reason, sub = null }) {
    addMessage(s, {
      kind: 'permission', text: sub ? `субагент ${sub.type}: ${tool}` : '', ...(sub ? { from: sub.id } : {}),
      permission: { id: newId('p'), toolId, tool, input, reason, pattern: permissionPattern(tool, input), transport: 'headless', options: PERMISSION_OPTIONS.filter((o) => o.id !== 'allow_project' || s.workspaceId), resolved: null, answered: false, ...(sub ? { fromSubSessionId: sub.id } : {}) },
    });
    setWaiting(s, 'permission');
  }

  const SANDBOX_START_FAILURE = /(?:^|\n)(?:Error:\s*)?Failed to start the action sandbox\b[^\r\n]*/i;
  const SANDBOX_OPERATION_FAILURE = /^[ \t]*(?:(?:Error|Output):[ \t]*)?(GigaCode sandbox:[^\r\n]*)/im;
  const SANDBOX_HARDLINK_FAILURE = /^GigaCode sandbox:[ \t]*acl-object-hardlink[ \t]*\(Win32 50\)(?:[ \t]*[:.;].*)?[ \t]*$/i;

  function recordSandboxFailure(s, phase, why) {
    const error = why.trim().slice(0, 300);
    const previous = db.agentMeta[s.agent]?.sandboxBroken;
    if (previous?.phase === phase && previous?.error === error) return false;
    db.agentMeta[s.agent] = { ...db.agentMeta[s.agent], sandboxBroken: { at: Date.now(), phase, error } };
    store.save();
    return true;
  }

  function sandboxToolFailure(s, ev, name, input) {
    if (ev.type !== 'tool_result' || !/^(?:run_shell_command|shell|exec)$/i.test(name ?? '')) return;
    const r = runtime(s.id);
    const output = String(ev.output ?? '');
    const command = typeof input === 'string' ? input : input?.command ?? input?.cmd;
    const shell = ev.observation?.type === 'shell_result' ? ev.observation : null;
    const code = shell?.exitCode ?? gigaShellExitCode(output, command);
    if (!ev.isError && code !== 125) return;
    const diagnostic = [shell?.error, shell?.output, output].find(value =>
      typeof value === 'string' && SANDBOX_OPERATION_FAILURE.test(value));
    const why = diagnostic?.match(SANDBOX_OPERATION_FAILURE)?.[1];
    const sandbox = r.turnSandbox === undefined ? sandboxed(s, config.agents[s.agent] || {}).autoSandbox : r.turnSandbox;
    if (!why || !sandbox || /GigaCode sandbox:/i.test(command ?? '')) return;
    r.sandboxOperationFailure = why;
    if (recordSandboxFailure(s, 'operation', why)) {
      addMessage(s, { kind: 'system', text: `Операция в песочнице GigaCode завершилась ошибкой: ${why}. Выбранные режим подтверждения и песочница сохранены.` });
    }
    const rejected = code === 125 || (code == null && ev.isError && output.trim().replace(/\r\n/g, '\n') === why + '\nExit Code: 125');
    const infrastructureFailure = rejected && SANDBOX_HARDLINK_FAILURE.test(why);
    if (infrastructureFailure && r.running && !r.closedEarly && !r.stopRequested && !r.sandboxAbort && r.handle) {
      r.sandboxAbort = true;
      s.sandboxBlocked = true;
      r.handle.stop();
    }
    return infrastructureFailure;
  }

  function subagentProgress(s, c, ev) {
    const parent = c.tools.get(ev.parentToolId);
    const source = delegationSource(parent?.tool.name);
    if (managedDelegation() && !parent?.tool.subSessionId && (source === 'native' || source === 'ambiguous')) {
      stopNativeDelegation(s, c, 'builtin_child_stream', true);
      return;
    }
    if (sandboxToolFailure(s, ev, c.subTools.get(ev.id), c.subInputs?.get(ev.id))) ev = { ...ev, isError: true };
    applyVirtual(s, c, ev);
    if (ev.type === 'tool_call') (c.subInputs ||= new Map()).set(ev.id, ev.input);
    if (ev.type === 'tool_result') {
      const denied = denialOf(config.agents[s.agent], ev, c.subTools.get(ev.id));
      const v = find(virtualId(s.id, ev.parentToolId));
      if (denied) permissionCard(s, { toolId: ev.id, tool: denied.tool, input: c.subInputs?.get(ev.id) ?? null, reason: denied.reason, sub: { id: v?.id ?? null, type: v?.title?.split(' · ')[0] || 'agent' } });
    }
    if (!parent) return;
    const short = (v, n = 160) => {
      const t = (typeof v === 'string' ? v : JSON.stringify(v) ?? '').replace(/\s+/g, ' ').trim();
      return t.length > n ? `${t.slice(0, n)}…` : t;
    };
    let line = null;
    if (ev.type === 'text') line = short(ev.text, 200);
    else if (ev.type === 'tool_call') {
      c.subTools.set(ev.id, ev.name);
      line = `→ ${ev.name} ${short(ev.input, 120)}`;
    } else if (ev.type === 'tool_result') line = `${ev.isError ? '✗' : '✓'} ${c.subTools.get(ev.id) || 'tool'} ${short(ev.output, 120)}`;
    else if (ev.type === 'error') line = `✗ ${short(ev.text)}`;
    if (!line) return;
    parent.tool = { ...parent.tool, progress: [...(parent.tool.progress || []), line].slice(-50) };
    updateMessage(s, parent);
  }

  function applyEvent(s, ev) {
    if (!find(s.id)) return; // deleted while running
    const r = runtime(s.id);
    // A process of a turn that is already over (it lingers after its result) can still emit: its output belongs to its
    // own turn, and applying it here would close the turn that is running now (its `result` would take the queue).
    if (ev.turn != null && ev.turn !== r.turn) return;
    if (r.closedEarly) return;
    const c = r.cur;
    s.lastActivityAt = Date.now();
    r.releaseSlot?.(); // it started (or waits for a login): the next process of this agent may start
    if (ev.type !== 'auth') {
      s.lastEventAt = s.lastActivityAt;
      s.everStarted ||= true; // some turn of this session produced output: an error later is not «не запустился»
    }
    const kind = { text: ev.delta ? 'text_delta' : 'assistant_final', thought: 'thought', tool_call: 'tool_running', tool_result: 'tool_done', result: 'result' }[ev.type];
    if (kind && s.lastEventKind !== kind) {
      s.lastEventKind = kind; // «Пишет ответ» vs «Завершает ход…» in the UI
      emit(s);
    }
    if (s.stalled) {
      s.stalled = false;
      emit(s);
    }
    if (ev.type === 'auth') {
      s.waitingFor = 'auth';
      // the CLI waits for a browser login (first run on this machine); it continues by itself afterwards
      const label = config.agents[s.agent]?.label || s.agent;
      const text = `🔑 ${label} ждёт авторизацию…${ev.code ? ` Код: ${ev.code}` : ''}`;
      s.phase = 'auth';
      emit(s);
      addMessage(s, { kind: 'system', text, link: ev.url });
      hooks.notify?.({ kind: 'info', sessionId: s.id, taskId: s.taskId, text: `${s.title}: ${text}`, link: ev.url });
      observeConnection(s, { state: 'observed', auth: 'required', reason: null });
      catalog?.refreshLoadIdentity?.(s.agent, true);
      return;
    }
    if (s.phase !== 'streaming' && !(s.phase === 'auth' && ev.type === 'raw')) {
      s.phase = 'streaming';
      if (s.waitingFor === 'auth') s.waitingFor = null;
      emit(s);
      if (s.parentId && !s.virtual && r.handle?.pid) void reconcileWorker(s).catch(() => {});
    }
    if (ev.parentToolId) return subagentProgress(s, c, ev);
    if (ev.type !== 'raw') c.raw = null;
    switch (ev.type) {
      case 'init': {
        observeConnection(s, { state: 'observed', reason: null, ...(ev.version && { version: ev.version }) });
        if (ev.nativeSkill) s.providerTools = { turn: r.turn, skill: true };
        // ACP can announce the model by itself before reporting any MCP status.
        const mcpServers = ev.mcpServers ?? [];
        if (Array.isArray(ev.slashCommands)) {
          s.providerCommands = { turn: r.turn, names: [...new Set(ev.slashCommands)].filter(
            name => typeof name === 'string' && name.length <= 160).slice(0, 256) };
        }
        if (Array.isArray(ev.agents)) {
          s.providerProfiles = [...new Set(ev.agents)].filter(name => typeof name === 'string' && /^[\w.:-]{1,96}$/.test(name)).slice(0, 128);
        }
        if (ev.mcpServers || ev.directTools?.length) {
          const observedAt = Date.now();
          const rows = new Map(mcpServers.map(m => [m.name, { name: m.name, status: m.status, observedAt }]));
          for (const qualified of ev.directTools ?? []) {
            const match = /^mcp__([\w.-]{1,96}?)__([\w.-]{1,128})$/.exec(qualified);
            if (!match) continue;
            const reported = mcpServers.filter(m => qualified.startsWith('mcp__' + m.name + '__'));
            if (reported.length > 1 || !reported.length && match[2].includes('__')) continue;
            const name = reported[0]?.name ?? match[1];
            const tool = qualified.slice(('mcp__' + name + '__').length);
            if (!/^[\w.-]{1,128}$/.test(tool)) continue;
            const row = rows.get(name) ?? { name, status: 'unknown', observedAt };
            (row.listed ??= []).push(tool);
            rows.set(name, row);
          }
          s.mcpStatus = [...rows.values()];
        }
        const modelChanged = ev.model && ev.model !== s.cliModel;
        if (ev.model) {
          s.cliModel = ev.model; // what the CLI really runs (for the context limit)
          s.cliModelTurn = r.turn;
        }
        if (modelChanged) {
          s.compressedAtHighUsage = false;
          s.contextLimit = contextLimit(s);
        }
        const mcp = mcpServers.map((m) => `${m.name} ${/^connected$/i.test(m.status) ? '✓' : '✗'}`).join(', ');
        const note = [ev.model && `Модель: ${ev.model}`, mcp && `MCP: ${mcp}`].filter(Boolean).join(' · ');
        // once per session (again only when it changes, e.g. an MCP server went down)
        if (note && !store.messages(s.id).some((m) => m.kind === 'system' && m.text === note)) addMessage(s, { kind: 'system', text: note, systemInfo: 'provider' });
        // the harness's own server missing or down: the agent cannot start harness sub-agents or ask — say it plainly
        const hm = mcpServers.find((m) => m.name === 'harness');
        if (mcpServers.length && (!hm || !/^connected$/i.test(hm.status))) harnessLink(s, 'unavailable', 'provider_reported_disconnected');
        if (mcpServers.length && !s.virtual && (!hm || !/^connected$/i.test(hm.status))) {
          const warn = `⚠ MCP-сервер harness ${hm ? `не подключился (${hm.status})` : 'агент не загрузил'}: субагенты отдельными чатами и вопросы через harness в этом чате не работают. Проверьте Настройки → GigaCode → MCP-серверы.`;
          if (!store.messages(s.id).some((m) => m.text === warn)) addMessage(s, { kind: 'system', text: warn });
        }
        // what the CLI reported about itself, for GET /api/agents/:id/info (models seen accumulate, newest first)
        const prev = db.agentMeta[s.agent];
        db.agentMeta[s.agent] = {
          ...prev,
          models: [...new Set([ev.model, ...(prev?.models || [])].filter(Boolean))].slice(0, 50),
          slashCommands: ev.slashCommands ?? prev?.slashCommands ?? [],
          mcpServers: ev.mcpServers ?? prev?.mcpServers ?? [],
          agents: ev.agents ?? prev?.agents ?? [],
          version: ev.version ?? prev?.version ?? null,
          at: Date.now(),
        };
        if (ev.version && ev.version !== prev?.version) catalog?.refreshLoadIdentity?.(s.agent);
        if (modelChanged) emit(s);
        else store.save();
        break;
      }
      case 'usage': {
        // the context after the latest step (overwritten per step); the session frame is throttled to 1/s
        s.context = { tokens: ev.contextTokens, at: Date.now(), turn: r.turn, model: s.cliModel ?? null, profile: catalog?.windowProfile(s.agent),
          lastTurn: { input: ev.input, output: ev.output, cacheRead: ev.cacheRead } };
        s.contextLimit = contextLimit(s);
        if (s.context.tokens < 0.85 * s.contextLimit) s.compressedAtHighUsage = false;
        if (Date.now() - (r.contextAt || 0) >= 1000) {
          r.contextAt = Date.now();
          emit(s);
        } else store.save();
        break;
      }
      case 'note': // ACP: e.g. the agent's previous session could not be loaded
        addMessage(s, { kind: 'system', text: ev.text });
        break;
      case 'plan': { // ACP plan updates: one message per turn, kept current
        notePlan(s, ev.entries);
        const systemInfo = s.planOpen?.length ? undefined : 'closed-plan';
        if (c.plan) {
          c.plan.text = ev.text;
          c.plan.systemInfo = systemInfo;
          updateMessage(s, c.plan);
        } else c.plan = addMessage(s, { kind: 'system', text: ev.text, systemInfo });
        break;
      }
      case 'permission': { // ACP session/request_permission: the agent waits for this answer
        const asked = c.questions?.get(ev.toolId);
        if (asked || Array.isArray(ev.input?.questions)) {
          // the CLI's own question waits on this request: ONE card (the question). The request stays held — the agent
          // really waits — and the answer pauses the turn and goes as the next message (deliver).
          if (!asked) (c.questions ||= new Map()).set(ev.toolId ?? ev.id, addMessage(s, { kind: 'question', text: '', question: { id: ev.toolId ?? ev.id, ...parseQuestion(ev.input) } }));
          const question = asked ?? c.questions.get(ev.toolId ?? ev.id);
          (c.heldQuestions ||= new Map()).set(question.id, { id: ev.id, reject: ev.options.find((o) => /reject|deny|cancel/i.test(`${o.id} ${o.kind ?? ''}`))?.id ?? null });
          hooks.forwardQuestion?.(s, question);
          refreshWaiting(s);
          break;
        }
        const permission = { id: ev.id, toolId: ev.toolId, tool: ev.tool, name: ev.permissionName, input: ev.input, reason: '', transport: 'acp', options: ev.options, resolved: null };
        if (hooks.managedApproval?.(s, permission)) {
          permission.delegated = true;
          s.delegatedPermissionId = permission.id;
        }
        addMessage(s, { kind: 'permission', text: '', permission });
        setWaiting(s, 'permission');
        break;
      }
      case 'model_fallback':
        s.modelSelection = { ...s.modelSelection, chosen: ev.model, reason: ev.reason };
        emit(s);
        break;
      case 'model_unconfirmed':
        s.cliModel = null;
        s.contextLimit = null;
        emit(s);
        break;
      case 'permission_auto': {
        if (ev.toolId) {
          const entry = c.tools.get(ev.toolId);
          if (entry?.tool) {
            entry.tool.autoApproved = true;
            updateMessage(s, entry);
          } else (c.autoApproved ||= new Set()).add(ev.toolId);
        }
        addMessage(s, { kind: 'system', systemInfo: 'auto-permission', text: `Разрешено автоматически: ${ev.tool}${ev.input != null ? ` ${inputSummary(ev.input)}` : ''}` });
        break;
      }
      case 'permission_cancelled': // Stop: held requests were answered "cancelled"
        for (const m of store.messages(s.id)) {
          if (m.kind === 'permission' && m.permission.transport === 'acp' && !m.permission.resolved) {
            hooks.permissionSettled?.(s, m.permission.id, 'cancelled');
            m.permission = { ...m.permission, resolved: 'cancelled', resolvedAt: Date.now(), answered: true };
            updateMessage(s, m);
          }
        }
        s.delegatedPermissionId = null;
        if (s.waitingFor === 'permission') setWaiting(s, null);
        break;
      case 'session':
        if (s.externalSessionId !== ev.id) {
          // a new CLI session in place of one that would not load: the old one's record is still this chat, never a «CLI
          // chat» of its own (one came back as a duplicate that ended at its first tool call)
          if (s.externalSessionId) retireProvider(s);
          s.externalSessionId = ev.id;
          emit(s);
        }
        break;
      case 'raw': // consecutive non-JSON stdout lines -> one system message
        if (c.raw) {
          c.raw.lines.push(ev.text);
          c.raw.msg.text = fence(c.raw.lines);
          updateMessage(s, c.raw.msg);
        } else {
          c.assistant = c.thought = null;
          c.raw = { lines: [ev.text], msg: addMessage(s, { kind: 'system', text: fence([ev.text]) }) };
        }
        break;
      case 'text':
      case 'thought': {
        const kind = ev.type === 'text' ? 'assistant' : 'thought';
        c[kind === 'assistant' ? 'thought' : 'assistant'] = null;
        let m = c[kind];
        if (ev.delta && m) {
          m.text += ev.text;
          updateMessage(s, m);
        } else {
          m = addMessage(s, { kind, text: ev.text });
          c[kind] = ev.delta ? m : null;
        }
        if (kind === 'assistant') {
          c.gotText = true;
          s.preview = m.text.slice(-200);
          if (Date.now() - r.previewAt > 500) {
            r.previewAt = Date.now();
            emit(s);
          }
        }
        break;
      }
      case 'tool_call': {
        if (c.guard?.collecting) resetBehavior(c.guard);
        c.assistant = c.thought = null;
        const creation = pendingWorktreeCreation(s, ev, db.workspaces);
        if (creation) (c.worktreeCreations ??= new Map()).set(ev.id, creation);
        const qTools = config.agents[s.agent]?.questionTools ?? QUESTION_TOOLS;
        if (qTools.includes(String(ev.name).replace(/^.*[.:]/, ''))) {
          // the CLI's own question: a card the user answers; whatever headless returns for the call stays hidden
          const pendingAcp = sessionTransport(s) === 'acp' && !ev.input?.question && !ev.input?.questions?.length;
          const question = pendingAcp ? null : addMessage(s, { kind: 'question', text: '', question: { id: ev.id, ...parseQuestion(ev.input) } });
          (c.questions ||= new Map()).set(ev.id, question);
          if (question) {
            refreshWaiting(s);
            if (sessionTransport(s) !== 'acp') hooks.forwardQuestion?.(s, question);
          }
          break;
        }
        if (TODO_TOOL.test(ev.name)) notePlan(s, ev.input?.todos);
        const sub = delegationProjection(s, ev, c);
        const planMcp = (s.plan?.requiredMcp || s.requiredMcp) && s.mcpLease?.id;
        const evidenceLease = (nativeWork(s) || s.workflowVerifier || planMcp) && s.mcpLease?.id;
        const protectedCall = planMcp && artifactMcpCall(s, ev.mcpCall);
        const duplicate = c.tools.has(ev.id);
        const input = sessionTransport(s) !== 'acp' || ev.mcpRawInput ? ev.input : null;
        if (protectedCall && input != null && !duplicate) (c.mcpBindings ??= new Map()).set(ev.id, {
          bindings: hooks.nativeMcpBindings?.(s, ev.mcpCall, input, c.nativeMcpRoutes) ?? [],
          empty: Object.keys(input).length === 0,
        });
        c.tools.set(ev.id, addMessage(s, { kind: 'tool', text: ev.name, tool: { id: ev.id, name: ev.name, input: protectedCall ? null : ev.input, output: null, status: 'running',
          ...(planMcp && { mcpAttempt: s.plan?.attemptId ?? s.mcpAttemptId, ...(ev.mcpCall && { mcpCall: ev.mcpCall }),
            ...(duplicate && { mcpIdentityConflict: true }) }),
          ...(c.autoApproved?.delete(ev.id) ? { autoApproved: true } : {}),
          ...(evidenceLease ? { evidenceLease } : {}), ...(sub ? { subSessionId: sub } : {}) } }));
        break;
      }
      case 'tool_input': {
        // ACP announces a call with an empty rawInput and sends the real one in a later tool_call_update
        const q = c.questions?.get(ev.id);
        if (q) {
          const p = parseQuestion(ev.input);
          // an empty (or partial) input never wipes what an earlier one already said
          if (p.text) q.question = { ...q.question, ...p, options: p.options.length || p.parts ? p.options : q.question.options };
          updateMessage(s, q);
          break;
        }
        const m = c.tools.get(ev.id);
        if (!m) break;
        const name = ev.name || m.tool.name;
        const runningCall = m.tool.status === 'running' && m.tool.evidenceLease && m.tool.evidenceLease === s.mcpLease?.id;
        if ((s.plan?.requiredMcp || s.requiredMcp) && ev.mcpCall && runningCall) {
          if (m.tool.mcpCall && m.tool.mcpCall !== ev.mcpCall) {
            m.tool.mcpIdentityConflict = true;
          } else m.tool.mcpCall = ev.mcpCall;
        }
        const protectedCall = artifactMcpCall(s, m.tool.mcpCall) || artifactMcpCall(s, ev.mcpCall);
        if (protectedCall) m.tool.mcpArtifact = true;
        if (protectedCall && runningCall && ev.input != null && !m.tool.mcpIdentityConflict &&
            (sessionTransport(s) !== 'acp' || ev.mcpRawInput)) {
          const records = c.mcpBindings ??= new Map();
          const old = records.get(ev.id);
          const bindings = hooks.nativeMcpBindings?.(s, m.tool.mcpCall, ev.input, c.nativeMcpRoutes) ?? [];
          if (!old || old.empty) {
            records.set(ev.id, { empty: Object.keys(ev.input).length === 0, bindings });
          } else old.bindings = old.bindings.filter(row => bindings.some(next => next.key === row.key && next.proof === row.proof));
        }
        const input = protectedCall ? null : ev.input ?? m.tool.input;
        if (name === m.tool.name && input === m.tool.input && ev.provenance !== 'builtin' && !ev.mcpCall) break;
        if (TODO_TOOL.test(name)) notePlan(s, input?.todos);
        const sub = m.tool.subSessionId ?? delegationProjection(s, { ...ev, name, input }, c);
        m.text = m.text === m.tool.name ? name : m.text; // the card shows the tool it really was (not the wrapper)
        m.tool = { ...m.tool, input, name, ...(sub && !m.tool.subSessionId ? { subSessionId: sub } : {}) };
        updateMessage(s, m);
        if (sub) fillVirtual(c, sub, m.tool.name, input);
        break;
      }
      case 'delegation_blocked':
        stopNativeDelegation(s, c, ev.reason);
        break;
      case 'tool_result': {
        c.assistant = c.thought = null;
        if (c.questions?.has(ev.id)) break;
        const m = c.tools.get(ev.id);
        const wasRunning = m?.tool.status === 'running';
        if (wasRunning && c.guard?.flight) ev = observeAdviceReply(s, r, c, ev, m.tool);
        const reply = observeSteerReply(s, r, ev, m);
        if (reply !== null) {
          resetBehavior(c.guard); // The agent received new input in this turn.
          ev = { ...ev, output: reply };
        }
        if (sandboxToolFailure(s, ev, m?.tool?.name, m?.tool?.input)) ev = { ...ev, isError: true };
        const mutationExit = mutationTool(m?.tool) && (ev.observation?.type === 'shell_result'
          ? ev.observation.exitCode : gigaShellExitCode(String(ev.output ?? ''), m.tool.input?.command ?? m.tool.input?.cmd));
        const status = ev.isError || (Number.isInteger(mutationExit) && mutationExit !== 0) ? 'error' : 'ok';
        const observation = (nativeWork(s) || s.workflowVerifier) && structuredObservation(ev.observation);
        const protectedCall = m?.tool?.mcpArtifact || artifactMcpCall(s, m?.tool?.mcpCall);
        const denied = denialOf(config.agents[s.agent], ev, m?.tool?.name);
        // headless -p cannot wait for a confirmation, so the CLI denied: ask the user instead
        if (denied) permissionCard(s, { toolId: ev.id, tool: denied.tool, input: m?.tool?.input ?? null,
          reason: protectedCall ? 'Вызов инструмента проверки отклонён' : denied.reason });
        // a harness sub-agent call that the CLI cut (its MCP timeout, «Request timed out»): the sub-agent goes on, and its
        // result must reach this agent as a message — the call that would have returned it is gone
        // (GigaCode reports the harness's agent tool under the bare name «agent», like its built-in one)
        if (ev.isError && /^(?:worker_run|(?:mcp__)?harness(?:\.|__)(?:agent|worker_run))$/i.test(m?.tool?.name ?? '')) hooks.waitAbandoned?.(s);
        if (ev.isError && /^(?:mcp__harness__|harness[.__]+)/i.test(m?.tool?.name || '')) {
          if (/harness is not running|ECONNREFUSED/i.test(ev.output || '')) harnessLink(s, 'unavailable', 'transport_error');
          else if (/timed? out|timeout|not found in registry/i.test(ev.output || '')) harnessLink(s, 'unverifiable', 'tool_answer_unconfirmed');
        }
        // a tool of an MCP server answered: that server works (ACP lists them without a status, acpMcpList)
        if (status === 'ok' && !denied) mcpUsed(s, m?.tool?.name);
        const sh = !ev.isError && /^(run_shell_command|bash|shell|exec_command|exec)$/i.test(m?.tool?.name ?? '') && backgroundShell(ev.output);
        if (m) {
          const bindings = c.mcpBindings?.get(ev.id)?.bindings;
          c.mcpBindings?.delete(ev.id);
          if (m.tool.mcpCall && !m.tool.mcpIdentityConflict && m.tool.status === 'running' && m.tool.evidenceLease && m.tool.evidenceLease === s.mcpLease?.id &&
            m.turn === r.turn && m.tool.mcpAttempt === (s.plan?.attemptId ?? s.mcpAttemptId) && ev.id) {
            const receipt = mcpResultReceipt(s.plan?.requiredMcp ?? s.requiredMcp, m.tool.mcpCall, ev,
              status === 'error' || denied ? 'failed' : ev.unconfirmed ? 'unknown' : 'passed', bindings);
            if (receipt) m.tool.mcpReceipt = { ...receipt, attemptId: m.tool.mcpAttempt, revision: s.plan?.revision ?? 1 };
          }
          const source = delegationSource(m.tool.name);
          const id = !ev.isError && source !== 'native' && source && delegatedSessionId(ev.output);
          const worker = id && find(id);
          const owned = worker && worker.kind === 'chat' && !worker.virtual && worker.parentId === s.id;
          if (managedDelegation() && source === 'ambiguous' && !owned && !m.tool.subSessionId && !ev.isError && backgroundLaunch(ev.output)) {
            stopNativeDelegation(s, c, 'builtin_background_result', true);
          }
          m.tool = { ...m.tool, ...(protectedCall ? {} : shellResultMetrics(m, ev)), output: protectedCall ? null : ev.output, status,
            ...(observation && !protectedCall ? { observation } : {}), ...(owned ? { subSessionId: worker.id } : {}) };
          const creation = c.worktreeCreations?.get(ev.id);
          c.worktreeCreations?.delete(ev.id);
          if (creation && m.tool.name === 'run_shell_command' && m.tool.input?.command === creation.command &&
              status === 'ok' && m.tool.exitCode === 0) {
            hooks.confirmWorktreeCreation?.(s, creation)?.catch(() => {});
          }
          updateMessage(s, m);
          if (wasRunning && r.running && !r.handle?.reattached && !r.stopRequested && !s.waitingFor && !r.compressing && !r.recoveringAcp && (c.guard || m.tool.status === 'error' || m.tool.exitCode || successfulQuery(m.tool))) {
            const state = c.guard ??= {};
            const revision = behaviorRevision(s, db);
            void observeBehavior(state, m.tool, revision, { cwd: s.cwd, observation: ev.observation }).then(suggestion => {
              if (suggestion && state.pending === suggestion && r.cur === c && r.running && !r.closedEarly && !r.stopRequested &&
                  !s.waitingFor && find(s.id) === s && behaviorRevision(s, db) === revision) {
                suggestion.note = addMessage(s, { kind: 'system', systemInfo: 'behavior-guard',
                  text: suggestion.text + '\nДоставка не подтверждена.' });
              }
            }).catch(() => resetBehavior(state)); // An unavailable diagnostic cannot fail the agent turn.
          }
          if (m.tool.mcpReceipt) hooks.requiredMcpObserved?.(s);
          if (m.tool.name === 'skill' && status === 'ok') hooks.nativeMethodObserved?.(s, m.tool);
          if (m.tool.subSessionId && !owned) closeVirtual(s, ev);
          if (sh) trackShell(s, m, sh);
        } else {
          addMessage(s, { kind: 'tool', text: 'tool', tool: { id: ev.id, name: 'tool', input: null, output: ev.output, status } });
        }
        break;
      }
      case 'error':
        c.assistant = c.thought = null;
        addMessage(s, { kind: 'error', text: ev.text });
        break;
      case 'result':
        if (r.sandboxAbort) break;
        if (ev.isError || ev.deliveryCompleted === false) observeConnection(s, { state: 'error', reason: 'turn' });
        else observeConnection(s, { state: 'working', reason: null, ...(ev.tokensOut > 0 && { auth: 'ok' }) });
        s.tokensIn += ev.tokensIn || 0;
        s.tokensOut += ev.tokensOut || 0;
        if (ev.isError) addMessage(s, { kind: 'error', text: ev.text || 'Агент сообщил об ошибке' });
        else if (ev.text && !c.gotText) {
          addMessage(s, { kind: 'assistant', text: ev.text });
          s.preview = ev.text.slice(-200);
        }
        emit(s);
        if (ev.isError && (r.compressing || CONTEXT_OVERFLOW.test(ev.text || ''))) r.compressionError = ev.text || 'Команда сжатия завершилась с ошибкой';
        else if (!r.recoveringAcp && !r.compressing) closeAtResult(s, ev.deliveryCompleted ?? !ev.isError);
        break;
    }
  }

  /** A stderr warning once per session: a repeat (same text, numbers ignored) only increments `count` on it. */
  function warnOnce(s, raw) {
    const warning = stripVTControlCharacters(raw).split(/\r?\n/).filter(line =>
      !/^(?:⚠\s*)?Warning:\s*--experimental-acp is deprecated\b|^(?:\[perf\]\s*)?(?:acp agent\s+)?event loop stall\b/i.test(line.trim())).join('\n').trim();
    if (!warning) return;
    const text = `⚠ ${warning.slice(-2000)}`;
    const key = text.replace(/\d+/g, '#').replace(/\s+/g, ' ');
    const prev = store.messages(s.id).find((m) => m.kind === 'system' && m.warnKey === key);
    if (!prev) return addMessage(s, { kind: 'system', text, warnKey: key, count: 1 });
    prev.count = (prev.count || 1) + 1;
    prev.at = Date.now();
    updateMessage(s, prev);
  }

  /**
   * A turn killed for silence: the usual cause is a start that loads its MCP servers. Say where that time is configured
   * and what shortens it, instead of leaving «Нет вывода за N с» as the whole explanation.
   */
  function firstEventHint(s, ms) {
    const a = config.agents[s.agent] || {};
    const servers = Object.keys(a.mcpExclude?.length ? agentMcpServersFor({ ...config, mcpDisabled: [...(config.mcpDisabled || []), ...a.mcpExclude] }) : agentMcpServersFor(config));
    const lines = [
      `Пока агент запускался, он подключал MCP-серверы — это же время считается ожиданием первого ответа (agents.${s.agent}.firstEventTimeoutMs, сейчас ${Math.round(ms / 1000)} с).`,
    ];
    if (servers.length) lines.push(`Подключены: ${servers.join(', ')}. Медленный или недоступный сервер задерживает старт: уберите его из agents.${s.agent}.mcpExclude или mcpDisabled — тогда старт станет быстрее.`);
    if (s.origin === 'cli') lines.push('Этот чат продолжает сессию самого CLI (общие MCP-серверы пользователя и хранилище расширений): закрытый терминал с GigaCode на той же машине держит это хранилище — тогда старт ждёт его освобождения.');
    lines.push('Если старт действительно долгий, поднимите agents.' + s.agent + '.firstEventTimeoutMs в Настройках и отправьте сообщение снова.');
    return `\n${lines.join('\n')}`;
  }

  function runTurnEnded(s, r, stopped, reviving = false) {
    if (s.origin === 'cli') s.cliSyncAfter = Date.now() + 15000; // the CLI records this turn too: not «CLI-side activity»
    try {
      // the user's own follow-up (not the first turn, every message from the user): no escalation to the user
      const userFollowUp = r.turn > 1 && !!r.lastItems?.length && r.lastItems.every((it) => it.from === 'user');
      hooks.turnEnded(s, { ...r.flags, turn: r.turn, stopped, reviving, queueEmpty: !s.queue.length, userFollowUp });
    } catch (e) {
      console.error('[sessions] turnEnded hook failed:', e);
    }
  }

  /** The turn is over: its calls still «running» (no result came) end too — their cards stop spinning. */
  function settleTools(s) {
    for (const m of runtime(s.id).cur?.tools?.values() ?? []) {
      if (m.tool?.status !== 'running') continue;
      m.tool = settledTool(m.tool);
      updateMessage(s, m);
    }
  }

  /**
   * A built-in `agent` call with run_in_background answers at once and the sub-agent works outside this stream: the call
   * is not «running» any more, while the work (and its chat) is. The CLI writes that sub-agent's own steps and its final
   * result into a file of its own, so its chat ends when the result is there — not when the turn that started it ends.
   */
  const backgroundTool = (tool) => !!tool && !!backgroundLaunch(tool.output);

  /** One look at a background sub-agent's output file: a result there settles its chat. */
  function pollBackground(s, id) {
    const v = find(id);
    if (!v?.background || v.status !== 'running') return false;
    const m = [...(runtime(s.id).cur?.tools?.values() ?? []), ...store.messages(s.id)].find((x) => x.tool?.subSessionId === v.id);
    // the file comes with the call's answer: a chat stored before this was known takes it from the card
    const file = v.backgroundFile || outputFileIn(m?.tool?.output);
    if (!file) return false;
    // its steps as they are written (the CLI puts them only in this file): the chat shows the work, not only the end
    const steps = backgroundSteps(file, v.bgOffset || 0);
    if (steps.offset !== (v.bgOffset || 0)) {
      v.bgOffset = steps.offset;
      for (const st of steps.items) {
        if (st.kind === 'text') addMessage(v, { kind: 'assistant', text: st.text });
        else addMessage(v, { kind: 'tool', text: st.name, tool: { id: st.id, name: st.name, input: st.input, output: null, status: 'ok' } });
      }
      if (steps.items.length) Object.assign(v, { lastActivityAt: Date.now(), preview: steps.items.at(-1).text?.slice(-200) ?? `${steps.items.at(-1).name}` });
      emit(v);
    }
    const res = backgroundResult(file);
    // no answer yet: it works on (a process that really ended settles it in finishLingered / when ACP unloads)
    if (!res) return false;
    // its chat keeps the launch note (a system line) and gets the result: the chat is the report
    addMessage(v, { kind: res.isError ? 'error' : 'assistant', text: res.output });
    Object.assign(v, { backgroundFile: file, status: res.isError ? 'failed' : 'done', preview: res.output.slice(-200), lastActivityAt: Date.now() });
    emit(v);
    if (m) {
      m.tool = { ...m.tool, output: res.output, status: res.isError ? 'error' : 'ok', stillRunning: false };
      updateMessage(s, m);
    }
    // done with it, and the parent's turn is over: the chat goes to the archive as any settled one — the parent's card
    // keeps the answer and still opens it
    wakeParent(s, v, res.output, res.isError);
    hooks.claimBackgroundSettled?.(s);
    releaseHeld(s);
    return true;
  }

  /**
   * The lingering process of a finished turn hosts the CLI's background sub-agents: it is set apart (kept alive, no longer
   * the chat's turn) so a new turn can start at once. It ends when they all settle; if it dies first, those still
   * without an answer are marked broken — never silently.
   */
  function keepBackgroundHost(s, r) {
    const host = r.handle;
    if (!host || !r.closedEarly) return;
    clearTimeout(r.lingerTimer);
    clearTimeout(r.steerTimer);
    Object.assign(r, { lingerTimer: null, steerTimer: null, closedEarly: false, running: false, handle: null, stopRequested: false, cutAt: null });
    (r.bgHosts ||= new Set()).add(host);
    Object.assign(s, { turnClosing: false });
    const ids = liveBackgrounds(s.id).map((v) => v.id);
    // looked at every 30 s: settled → the host ends; at most BG_KEEP_MS
    const since = Date.now();
    const tick = setInterval(() => {
      const left = ids.filter((id) => find(id)?.status === 'running');
      if (!left.length || Date.now() - since > BG_KEEP_MS) {
        clearInterval(tick);
        host.terminate?.('post_result_linger');
      }
    }, 30000);
    tick.unref?.();
    Promise.resolve(host.done).then(() => {
      clearInterval(tick);
      r.bgHosts?.delete(host);
      const p = find(s.id);
      if (!p) return;
      for (const id of ids) {
        const v = find(id);
        if (v?.status !== 'running') continue;
        pollBackground(p, id); // a last look at its file
        if (find(id)?.status === 'running') {
          addMessage(v, { kind: 'error', text: 'Оборвался: процесс CLI, внутри которого работал этот фоновый субагент, завершился, а результата в его файле нет.' });
          Object.assign(v, { status: 'failed', lastActivityAt: Date.now() });
          emit(v);
          wakeParent(p, v, 'Оборвался: процесс CLI, внутри которого он работал, завершился без результата.', true);
        }
      }
      hooks.claimBackgroundSettled?.(p);
    }, () => {});
    addMessage(s, { kind: 'system', text: `Фоновый субагент ${liveBackgrounds(s.id).map((v) => `«${v.title}»`).join(', ')} продолжает работу в прежнем процессе агента; новое сообщение идёт сразу, его ответ придёт агенту сообщением.` });
  }

  /**
   * A turn the agent takes by itself (ACP: GigaCode wakes it when its background sub-agent or command ends): shown in the
   * chat like any turn — its text, tools, sub-agents — while it runs; a message from the person waits for its end (it is
   * the running turn). It ends after SELF_IDLE_MS without output.
   */
  const SELF_IDLE_MS = 20000;
  function selfTurn(sid, evs) {
    const s = find(sid);
    if (!s || !evs.length) return;
    const r = runtime(sid);
    if (r.running && !r.selfTurn) return; // a turn of ours is running: its own handler takes the output
    if (!r.selfTurn) {
      Object.assign(r, { selfTurn: true, running: true, closedEarly: false, lastSelfAt: Date.now() });
      beginMcpAttempt(s, 'acp');
      r.cur = { assistant: null, thought: null, raw: null, tools: new Map(), subTools: new Map(), gotText: false };
      addMessage(s, { kind: 'system', text: 'Агент продолжил сам: GigaCode разбудил его, когда закончилась его фоновая задача.' });
      Object.assign(s, { status: 'running', phase: 'streaming' });
      emit(s);
    }
    r.lastSelfAt = Date.now();
    if (s.shellWakes?.some((w) => w.deferUntil && w.at <= r.lastSelfAt)) {
      s.shellWakes = s.shellWakes.filter((w) => !w.deferUntil || w.at > r.lastSelfAt);
      store.save();
    }
    for (const ev of evs) applyEvent(s, ev);
    clearTimeout(r.selfTimer);
    r.selfTimer = setTimeout(() => endSelfTurn(sid), SELF_IDLE_MS);
    r.selfTimer.unref?.();
  }
  function endSelfTurn(sid) {
    const s = find(sid);
    const r = runtime(sid);
    if (!r.selfTurn) return;
    clearTimeout(r.selfTimer);
    Object.assign(r, { selfTurn: false, running: false, selfTimer: null });
    if (!s) return;
    revokeMcpAttempt(s, r);
    settleVirtuals(s);
    Object.assign(s, { status: s.status === 'stopped' ? 'stopped' : 'idle', phase: null, finishedAt: Date.now(), lastActivityAt: Date.now() });
    emit(s);
    store.flush();
    flushWakes(s);
    armWaitNudge(s);
    if (s.queue?.length && s.status !== 'stopped') startTurn(s);
  }

  /**
   * The safety net under everything that works outside the harness's sight (a background command, a built-in sub-agent
   * the CLI did not report): a turn that ended «жду …» with nothing of its own at work in the harness gets a nudge after
   * chat.waitNudgeMin (default 10; 0 = off), at most WAIT_NUDGES times in a row — an agent never sits forever on a promise.
   */
  // the agent SAYS it waits (not a mention of something that ran in the background, nor «ничего не жду»), at the end
  const WAIT_RE = /(?<!не )(?<!\p{L})(жду|подожду|ожидаю|дождусь|ждём|ждем|waiting for|will wait)(?!\p{L})/iu;
  const waitsAtEnd = (text) => {
    const end = String(text || '').slice(-300);
    return WAIT_RE.test(end) && !/(ничего|никого|больше) не жду|не жду ничего|задача (завершена|выполнена)|всё готово/i.test(end);
  };
  const WAIT_NUDGES = 3;
  function armWaitNudge(s) {
    const r = runtime(s.id);
    clearTimeout(r.waitNudge);
    r.waitNudge = null;
    const min = config.chat?.waitNudgeMin ?? 10;
    if (!(min > 0) || s.virtual || s.kind !== 'chat') return;
    const last = store.messages(s.id).findLast((m) => m.kind === 'assistant');
    if (!last || !waitsAtEnd(last.text)) { r.waitNudges = 0; return; }
    if ((r.waitNudges || 0) >= WAIT_NUDGES) return;
    const at = s.lastActivityAt;
    r.waitNudge = setTimeout(() => {
      r.waitNudge = null;
      const x = find(s.id);
      if (!x || x.archived || x.status === 'stopped' || runtime(s.id).running || x.queue?.length || x.waitingFor) return;
      if (x.lastActivityAt !== at) return; // something happened since: not the same wait
      // its own harness work (sub-agents, workers) still running: that wait is real, the harness wakes it itself
      if (db.sessions.some((k) => k.parentId === s.id && !k.archived && k.status === 'running')) return;
      if (x.bgShells?.length) return; // a background command the harness watches: its end wakes the agent
      r.waitNudges = (r.waitNudges || 0) + 1;
      api.deliver(s.id, { from: 'harness', text: `[harness] Ты закончил ход тем, что ждёшь (${min} мин назад), но у тебя в харнессе сейчас ничего не работает. Если ждёшь фоновую команду — прочитай её status-файл (running / completed / failed) и вывод; встроенного субагента GigaCode — проверь list_agents. Готово — продолжай задачу; ещё работает — коротко скажи, что ждёшь и сколько. Нужен человек — спроси через mcp__harness__ask.` });
    }, min * 60000);
    r.waitNudge.unref?.();
  }

  /**
   * A shell command the agent started in the background (mvn, tests…): its card says «работает» with the last lines of
   * its output, and when its status file says it ended (or its process is gone) the agent hears it — the CLI's own
   * «you will be notified» reached only a process still in its turn, so an agent that ended «жду тесты» sat idle.
   * s.bgShells holds the ids of the cards still at work (it survives a restart).
   */
  function trackShell(s, m, sh) {
    if (m.tool.bgShell) return;
    const cmd = m.tool.input && typeof m.tool.input === 'object' ? m.tool.input.command ?? m.tool.input.cmd : null;
    m.tool = { ...m.tool, bgShell: { ...sh, command: typeof cmd === 'string' ? cmd : null, state: 'running', startedAt: Date.now(), tail: '' } };
    updateMessage(s, m);
    s.bgShells = [...(s.bgShells || []), m.id];
    emit(s);
    watchShells(s);
  }
  const SHELL_POLL_MS = 5000;
  function watchShells(s) {
    const r = runtime(s.id);
    if (r.shellTimer) return;
    r.shellTimer = setInterval(() => {
      const x = find(s.id);
      if (x && !r.pollingShells) {
        r.pollingShells = pollShells(x).catch((e) => console.error('[sessions] background status:', e.message)).finally(() => { r.pollingShells = null; });
      }
      if (!x?.bgShells?.length) {
        clearInterval(r.shellTimer);
        r.shellTimer = null;
      }
    }, SHELL_POLL_MS);
    r.shellTimer.unref?.();
  }
  const pidAlive = (pid) => !pid || isAlive(pid); // no pid: only its status file tells
  async function pollShells(s) {
    const settled = new Set();
    for (const id of [...(s.bgShells || [])]) {
      const m = store.messages(s.id).find((x) => x.id === id);
      const sh = m?.tool?.bgShell;
      if (!sh || sh.state !== 'running') {
        if (!sh && db.writeClaims?.[s.id] && s.interrupted?.reason !== 'unknown_result') markInterrupted(s, 'unknown_result');
        settled.add(id);
        continue;
      }
      const st = shellStatus(readTail(sh.statusFile, 4096));
      let state = ['completed', 'exited', 'failed', 'cancelled', 'canceled', 'killed'].includes(st?.status) ? st.status : null;
      // its process is gone and the status file still says «running»: one more look (the file may be written just after)
      const birth = !state && st?.status === 'running' && sh.pid && isAlive(sh.pid)
        ? await processStartTime(sh.pid, { fresh: true }) : null;
      if (closed || find(s.id) !== s) return;
      // A replacement process born after the launch receipt cannot be the original command.
      const reused = birth != null && (sh.pidStartedAt != null ? sh.pidStartedAt !== birth : birth > sh.startedAt);
      const alive = !reused && pidAlive(sh.pid);
      if (!state && !alive) state = sh.goneAt ? 'lost' : null;
      const tail = sh.outputFile ? readTail(sh.outputFile, 4000).trimEnd().split(/\r?\n/).slice(-15).join('\n') : '';
      const goneAt = alive ? null : sh.goneAt ?? Date.now();
      const verifiedAt = alive && birth != null && st?.status === 'running' ? Date.now() : null;
      if (!state) {
        if (tail !== sh.tail || goneAt !== sh.goneAt || verifiedAt !== (sh.verifiedAt ?? null)) {
          m.tool = { ...m.tool, bgShell: { ...sh, tail, goneAt, verifiedAt, pidStartedAt: sh.pidStartedAt ?? (verifiedAt ? birth : null) } };
          updateMessage(s, m);
        }
        continue;
      }
      m.tool = { ...m.tool, bgShell: { ...sh, state, exitCode: st?.exitCode ?? null, endedAt: Date.now(), tail, verifiedAt: null } };
      updateMessage(s, m);
      settled.add(id);
      shellDone(s, m.tool.bgShell);
    }
    if (settled.size) {
      s.bgShells = (s.bgShells || []).filter((id) => !settled.has(id));
      hooks.claimBackgroundSettled?.(s);
      emit(s);
    }
  }
  /**
   * The command ended: the agent gets a message with how and the end of its output. Idle — at once (ACP: unless GigaCode
   * woke it itself, see selfTurn); in its turn — at the turn's end, and only if that turn ended waiting («жду …»):
   * a turn that went on has seen it already.
   */
  function shellDone(s, sh) {
    const how = { completed: 'закончилась', failed: 'завершилась с ошибкой', cancelled: 'отменена', canceled: 'отменена', killed: 'убита', lost: 'оборвалась: её процесса больше нет, а status-файл так и не сказал, чем она кончилась' }[sh.state] ?? `завершилась (${sh.state})`;
    const text = `[harness] Фоновая команда${sh.command ? ` \`${sh.command.slice(0, 200)}\`` : sh.id ? ` ${sh.id}` : ''} ${how}${sh.exitCode != null ? `, код выхода ${sh.exitCode}` : ''}.${sh.tail ? `\nПоследние строки вывода${sh.outputFile ? ` (весь вывод — ${sh.outputFile})` : ''}:\n\n\`\`\`\n${sh.tail}\n\`\`\`` : ''}\n\nПродолжай задачу с этим результатом.`;
    const r = runtime(s.id);
    const during = !!(r.running && !r.closedEarly);
    const at = Date.now();
    const deferUntil = !during && sessionTransport(s) === 'acp' && acp.warm(s.id) ? at + 30000 : null;
    (s.shellWakes ||= []).push({ text, during, at, deferUntil });
    store.save();
    flushShellWakes(s);
  }
  function flushShellWakes(s) {
    const p = find(s.id);
    const r = runtime(s.id);
    if (closed || !p?.shellWakes?.length || (r.running && !r.closedEarly)) return;
    const pending = p.shellWakes.splice(0);
    store.save();
    if (p.archived || p.status === 'stopped') return;
    const last = store.messages(p.id).findLast((x) => x.kind === 'assistant');
    const now = Date.now();
    const send = [];
    for (const w of pending) {
      if (w.deferUntil && r.lastSelfAt >= w.at) continue;
      if (w.deferUntil > now) p.shellWakes.push(w);
      else if (!w.during || (last && waitsAtEnd(last.text))) send.push(w);
    }
    clearTimeout(r.shellWakeTimer);
    if (p.shellWakes.length) {
      const due = Math.min(...p.shellWakes.map((w) => w.deferUntil));
      r.shellWakeTimer = setTimeout(() => flushShellWakes(p), Math.max(0, due - now));
      r.shellWakeTimer.unref?.();
    }
    if (!send.length) return;
    try {
      api.deliver(p.id, { from: 'harness', text: send.map((w) => w.text).join('\n\n---\n\n') });
    } catch (e) {
      console.error('[sessions] background command result delivery failed:', e);
    }
  }

  /** The last background sub-agent of a lingering process settled: the messages that waited for it start their turn. */
  function releaseHeld(s) {
    const r = runtime(s.id);
    if (!r.closedEarly || liveBackgrounds(s.id).length || !s.queue?.length) return;
    if (r.running) r.handle?.terminate?.('post_result_linger'); // its result is in: the process ends, the queue starts
    else setTimeout(() => { const x = find(s.id); if (x && !x.archived && x.status !== 'stopped') startTurn(x); }, 0);
  }

  /**
   * A background sub-agent finished: its parent hears it. GigaCode promises «notified automatically when it completes»,
   * but that note reaches only a CLI process that is still in a turn — a parent whose turn ended («жду вердикт ревьюера»)
   * sat idle forever. An idle parent gets the answer as a message (a new turn); a busy one gets it when its turn ends.
   */
  function wakeParent(s, v, output, isError) {
    v.wakeParent = { output, isError };
    // ACP: the same process gets GigaCode's own «done» and the agent goes on by itself (selfTurn); the harness's message
    // comes only if that did not happen within a while — not a second turn about the same answer
    if (sessionTransport(s) === 'acp' && acp.warm(s.id) && !v.wakeWaited) {
      v.wakeWaited = true;
      const at = Date.now();
      const t = setTimeout(() => {
        if ((runtime(s.id).lastSelfAt || 0) >= at) { v.wakeParent = null; return; }
        wakeParent(s, v, output, isError);
      }, 30000);
      t.unref?.();
      return;
    }
    const parent = find(s.id);
    const r = runtime(s.id);
    // still in its turn: the turn's end delivers it (closeAtResult / finishTurn); a turn closed at its result is over
    if (!parent || parent.archived || parent.status === 'stopped' || (r.running && !r.closedEarly)) return;
    deliverWake(parent, v);
  }
  /** The parent's turn is over: the answers of background sub-agents that finished during it, as its next message. */
  function flushWakes(s) {
    if (s.shellWakes?.length) setTimeout(() => flushShellWakes(s), 0);
    if (!db.sessions.some((v) => v.parentId === s.id && v.wakeParent)) return;
    setTimeout(() => {
      const p = find(s.id);
      if (!p || p.archived || p.status === 'stopped') return;
      for (const v of db.sessions.filter((x) => x.parentId === s.id && x.wakeParent)) deliverWake(p, v);
    }, 0);
  }
  function deliverWake(parent, v) {
    const w = v.wakeParent;
    if (!w) return;
    v.wakeParent = null;
    const body = String(w.output || '').trim();
    const cut = body.length > 6000 ? `${body.slice(0, 6000)}\n…(полностью — в чате субагента)` : body;
    try {
      api.deliver(parent.id, { from: 'harness', text: `[harness] Фоновый субагент «${v.title}» ${w.isError ? 'завершился с ошибкой' : 'закончил'}. Его ответ:\n\n${cut}\n\nПродолжай задачу с этим результатом.` });
    } catch (e) {
      console.error('[sessions] background result delivery failed:', e);
    }
  }

  /**
   * A background sub-agent works while its parent's turn may end at any time: a result that comes later settles its
   * chat (and the parent's card) from the CLI's own file. The first look is taken at once, the rest every few seconds.
   */
  function watchBackground(s) {
    const r = runtime(s.id);
    const live = () => db.sessions.filter((v) => v.virtual && v.parentId === s.id && v.background && v.status === 'running' && !v.archived);
    if (r.bgTimer) return; // one poll per chat: it watches every background sub-agent of this parent
    const look = () => {
      for (const v of live()) pollBackground(s, v.id);
      if (!live().length) {
        clearInterval(r.bgTimer);
        r.bgTimer = null;
      }
    };
    r.bgTimer = setInterval(look, 3000);
    r.bgTimer.unref?.();
    setTimeout(look, 0).unref?.(); // its result may already be in the file
  }

  /**
   * The parent's turn is over: a sub-agent still running failed with it; all of them are archived now. A background one
   * works on — its card says so, and its chat stays until its own output file settles it.
   */
  function settleVirtuals(s) {
    settleTools(s);
    for (const m of [...(runtime(s.id).cur?.tools?.values() ?? []), ...store.messages(s.id)]) {
      if (!m.tool?.subSessionId || !backgroundTool(m.tool)) continue;
      const v = find(m.tool.subSessionId);
      const live = v?.status === 'running';
      // the call answered — the turn's end is not its end; the chat (and its answer) stays
      updateMessage(s, { ...m, tool: { ...m.tool, ...(live ? { status: 'ok', stillRunning: true } : { stillRunning: false }) } });
    }
    for (const v of db.sessions.filter((x) => x.virtual && x.parentId === s.id && !x.archived)) {
      if (v.background) continue;
      if (v.status === 'running') {
        Object.assign(v, { status: 'failed', lastActivityAt: Date.now() });
        emit(v);
      }
    }
    // a background sub-agent's result may already be in its file: watchBackground takes that look at once
    if (db.sessions.some((v) => v.virtual && v.parentId === s.id && v.background && v.status === 'running' && !v.archived)) watchBackground(s);
  }

  /** Questions / permission requests of a session that is archived never stay open (its cards in the parent do). */
  function cancelPending(x, { keepOptional = false } = {}) {
    // only cards inside x: a sub-agent's card re-emitted in the parent stays open (granted there, it applies to the
    // parent's next turn)
    for (const m of store.messages(x.id)) {
      const open = (m.kind === 'permission' && !m.permission?.resolved) || (m.kind === 'question' && !m.question?.answered);
      if (!open) continue;
      if (m.question?.originSessionId || (keepOptional && m.question?.optional)) continue;
      if (m.kind === 'question') { api.expireQuestion(x.id, m.id, 'cancelled'); continue; }
      m.permission = { ...m.permission, resolved: 'cancelled', resolvedAt: Date.now(), answered: true };
      updateMessage(x, m);
    }
    if (x.waitingFor) x.waitingFor = null;
    refreshWaiting(x);
  }

  /**
   * A chat archived or deleted is never adopted (again) from the CLI history (db.cliIgnored): an adopted one, and a harness
   * chat too — its CLI session is recorded like any, and once the chat is deleted nothing owns that record any more.
   */
  function ignoreCli(s) {
    if (!s.externalSessionId) return;
    db.cliIgnored = [...new Set([...(db.cliIgnored || []), s.externalSessionId])];
    store.save();
  }

  /**
   * `result` arrived: the turn is over for the user now, although the CLI may linger for many seconds (MCP servers
   * shutting down, chat recording, telemetry). The process stays tracked (turnClosing) and the next turn waits for it.
   */
  function closeAtResult(s, deliveryCompleted) {
    const r = runtime(s.id);
    if (!r.running || r.closedEarly || r.stopRequested) return;
    if (failedMutation(r)) return;
    if (deliveryCompleted === false && db.acpInFlight?.[s.id]) return; // settle the ambiguous ACP result before opening another prompt
    if (deliveryCompleted) {
      if (r.lastItems) finishDeliveryTranscript(s, { items: r.lastItems, turn: r.turn }, 'completed');
    }
    settleSteerReply(s, 'unknown_delivery');
    r.closedEarly = true;
    revokeMcpAttempt(s, r);
    r.resultAt = Date.now();
    const status = r.flags.reported && (s.status === 'done' || s.status === 'failed') ? s.status : 'idle';
    // finishedAt: the turn is over; the person has not looked while finishedAt > dismissedAt («Ждут вас»: готово)
    Object.assign(s, { status, phase: null, lastActivityAt: Date.now(), finishedAt: Date.now(), stalled: false, turnClosing: true });
    if (!r.compressing) s.overflowCompacted = false;
    if (s.revive) s.revive = null; // a turn that reached its result went well: the automatic attempts start over
    if (s.waitingFor === 'auth') s.waitingFor = null;
    // its own plan left open: asked once (the queued message starts when the lingering process is gone)
    if (s.startBlocked !== 'reconciliation') planCheck(s, { res: { sawResult: true }, status, stopped: false, reviving: false });
    settleVirtuals(s);
    mcpCheck(s, r);
    if (deliveryCompleted) captureNativeContext(s, r, { sawResult: true });
    emit(s);
    flushWakes(s); // background sub-agents that finished during this turn
    armWaitNudge(s);
    // A legacy helper is waiting for its own MCP continuation. Decide whether to settle it after the process exits.
    r.mcpSettlementPending = !!s.workerMcpRequest?.legacyResume;
    if (!r.mcpSettlementPending) runTurnEnded(s, r, false);
    store.flush();
    armLinger(s);
  }

  /**
   * A person's message to a working agent does not wait for the step to end by itself (chat.steerAfterMs). What holds the
   * step is a call waiting for sub-agents — the message goes next turn, the sub-agents go on in the background. When the
   * step merely works by itself, its own commands are never cut: the message comes right after it. 0 = never.
   */
  function armSteer(s, itemId) {
    const r = runtime(s.id);
    const ms = config.chat?.steerAfterMs ?? 0;
    if (!r.running || r.compressing || !(ms > 0)) return;
    if (r.steerTimer && s.queue.some((item) => item.id === r.steerWake?.itemId)) return;
    clearTimeout(r.steerTimer);
    r.steerWake = { itemId, turn: r.turn, due: Date.now() + ms };
    r.steerTimer = setTimeout(() => releaseDueSteer(s), ms);
    r.steerTimer.unref?.();
  }

  function releaseDueSteer(s, scopedWait = false) {
    const r = runtime(s.id);
    const wake = r.steerWake;
    if (!r.running || r.closedEarly || r.stopRequested || r.compressing || s.waitingFor || s.acpRecovery) return false;
    const observedWait = scopedWait && [...(r.cur?.tools?.values() ?? [])].some(({ tool }) =>
      tool.status === 'running' && /^(?:mcp__harness__|harness\.)(?:agent|worker_run)$/.test(tool.name));
    const ready = observedWait && s.queue.some(item => item.inBandTurn === r.turn);
    if (!ready && !(wake?.turn === r.turn && Date.now() >= wake.due && s.queue.some(item => item.id === wake.itemId))) return false;
    return hooks.personWrote?.(s) ?? false;
  }

  /**
   * The step ends now, its own message first in the queue: the person's message starts the next turn on the same context.
   * `soft` (the person's «Сразу агенту»): not in the middle of a sentence or of a command — at the nearest boundary (the
   * text paused CUT_QUIET_MS, the running tool answered). A pending question or permission retains its own flow.
   */
  const CUT_QUIET_MS = 2500;
  function cutStep(sid, itemId) {
    const s = find(sid);
    const r = runtime(sid);
    const item = s?.queue?.find((q) => q.id === itemId);
    if (!item || !r.running || r.closedEarly || r.selfTurn || r.stopRequested || r.compressing || s.acpRecovery || s.waitingFor) return false;
    if (sessionTransport(s) === 'headless' && liveBackgrounds(sid).length) return false;
    if (r.cutTimer && r.cutTarget !== itemId && s.queue.some(q => q.id === r.cutTarget)) return false;
    const midway = () => !r.handle || s.lastEventKind === 'tool_running' ||
      [...(r.cur?.tools?.values() || [])].some((m) => m.tool?.status === 'running') ||
      (s.lastEventKind === 'text_delta' && Date.now() - (s.lastEventAt || 0) < CUT_QUIET_MS);
    if (midway()) {
      if (r.cutTimer && r.cutTarget === itemId) return true;
      clearInterval(r.cutTimer);
      r.cutTarget = itemId;
      const turn = r.turn;
      r.cutTimer = setInterval(() => {
        const done = !find(sid) || !r.running || r.closedEarly || r.turn !== turn || !s.queue.includes(item);
        if (done || !midway() || s.waitingFor) {
          clearInterval(r.cutTimer);
          r.cutTimer = null;
          if (!done) cutStep(sid, itemId);
        }
      }, 300);
      r.cutTimer.unref?.();
      return true;
    }
    const previous = item.steer;
    const previousQueue = s.queue;
    s.queue = [item, ...previousQueue.filter(q => q !== item)];
    item.steer = { cut: true, at: r.turn, person: true, by: item.report ? 'report' : 'person',
      tail: stoppedAt(s, r.turn), checkpoint: true };
    try {
      store.commitTranscript(s.id);
      store.commitDb();
    } catch (error) {
      item.steer = previous;
      s.queue = previousQueue;
      addMessage(s, { kind: 'error', text: 'Не удалось сохранить контекст прерывания. Текущий ход продолжается.' });
      emit(s);
      return false;
    }
    clearInterval(r.cutTimer);
    r.cutTimer = null;
    r.cutAt = r.turn;
    r.stopRequested = true;
    r.handle.stop();
    emit(s);
    return true;
  }

  /** Last visible response and tool outcome of the interrupted turn. Full details stay in the transcript. */
  function stoppedAt(s, turn) {
    const messages = store.messages(s.id).filter(m => m.turn === turn);
    const last = messages.findLast(m => m.kind === 'assistant');
    const said = last?.text.trim().replace(/\s+/g, ' ');
    const tool = messages.findLast(m => m.kind === 'tool' && m.tool)?.tool;
    return redactHistory([
      said ? `«…${said.slice(-300)}»` : '',
      tool ? `вызов ${tool.name} (${tool.status ?? 'исход неизвестен'}), вход: ${brief(tool.input)}, результат: ${brief(tool.output)}` : '',
    ].filter(Boolean).join('. '));
  }

  /** The process may linger after result (a queued message waits for it) at most agents.<id>.exitGraceMs. */
  function armLinger(s) {
    const r = runtime(s.id);
    if (!r.closedEarly || r.lingerTimer) return;
    const grace = config.agents[s.agent]?.exitGraceMs ?? 8000;
    const end = () => {
      r.lingerTimer = null;
      if (!r.closedEarly) return;
      // a background sub-agent of the CLI lives inside this very process: ending it killed the sub-agent, whose result
      // then never came. It goes on (looked at again every 30 s) until they settle, at most BG_KEEP_MS after the result.
      if (liveBackgrounds(s.id).length && Date.now() - r.resultAt < BG_KEEP_MS) {
        r.lingerTimer = setTimeout(end, 30000);
        r.lingerTimer.unref?.();
        return;
      }
      r.handle?.terminate?.('post_result_linger');
    };
    r.lingerTimer = setTimeout(end, Math.max(0, grace - (Date.now() - r.resultAt)));
  }
  const BG_KEEP_MS = 2 * 3600000;
  const liveBackgrounds = (sid) => db.sessions.filter((v) => v.virtual && v.parentId === sid && v.background && v.status === 'running' && !v.archived);
  /** Background sub-agents of the CLI that will not come back (stopped, or their process is gone): said so, settled. */
  function endBackgrounds(s, why, status) {
    for (const v of liveBackgrounds(s.id)) {
      addMessage(v, { kind: status === 'failed' ? 'error' : 'system', text: why });
      Object.assign(v, { status, lastActivityAt: Date.now() });
      emit(v);
      const m = [...(runtime(s.id).cur?.tools?.values() ?? []), ...store.messages(s.id)].find((x) => x.tool?.subSessionId === v.id);
      if (m) {
        m.tool = { ...m.tool, stillRunning: false, ...(status === 'failed' ? { status: 'error', output: why } : {}) };
        updateMessage(s, m);
      }
      if (status === 'failed') wakeParent(s, v, why, true); // stopped by the person: nothing to tell
    }
    if (status !== 'stopped') hooks.claimBackgroundSettled?.(s);
    releaseHeld(s);
  }

  const spawnAt = new Map(); // agent -> when its next process may start
  /** Several processes of one agent started at the same moment collide on its own files (GigaCode: «Extension store is busy»). */
  /**
   * At most agents.<id>.maxStarting processes of one agent COLD-START at once (default 4; 0 = no limit) — not a limit on
   * agents at work: the slot is held only until the process says something (first event) or the turn ends, at most
   * START_SLOT_MAX_MS. Each GigaCode start loads every MCP server of the user's settings, and many at the same moment
   * stalled the machine (initialize and hooks timed out, the extension store and its lock were «busy»). A gap
   * (spawnGapMs) still spreads the starts that do run together.
   */
  async function spawnSlot(agent, r, s) {
    const limit = Number(config.agents[agent]?.maxStarting ?? 4);
    const max = limit > 0 ? limit : Infinity;
    while ((startingNow.get(agent) || 0) >= max) {
      if (s) {
        Object.assign(s, { startWait: (startWaiters.get(agent)?.length || 0) + 1, phase: 'starting' });
        emit(s);
      }
      await new Promise((res) => {
        const list = startWaiters.get(agent) || [];
        list.push(res);
        startWaiters.set(agent, list);
        r.slotWake = () => { startWaiters.set(agent, (startWaiters.get(agent) || []).filter((x) => x !== res)); res(); };
      });
      r.slotWake = null;
      if (r.stopRequested || closed) return;
    }
    if (s?.startWait) {
      s.startWait = 0;
      emit(s);
    }
    startingNow.set(agent, (startingNow.get(agent) || 0) + 1);
    let held = true;
    const timer = setTimeout(() => r.releaseSlot?.(), START_SLOT_MAX_MS);
    timer.unref?.();
    r.releaseSlot = () => {
      if (!held) return;
      held = false;
      r.releaseSlot = null;
      clearTimeout(timer);
      startingNow.set(agent, Math.max(0, (startingNow.get(agent) || 0) - 1));
      startWaiters.get(agent)?.shift()?.();
    };
    const gap = config.agents[agent]?.spawnGapMs ?? 1200;
    const at = Math.max(Date.now(), (spawnAt.get(agent) || 0) + gap);
    spawnAt.set(agent, at);
    // Stop while waiting: wake at once (the turn then ends as stopped, nothing is spawned)
    if (at > Date.now()) await new Promise((res) => { const t = setTimeout(res, at - Date.now()); r.slotWake = () => { clearTimeout(t); res(); }; });
    r.slotWake = null;
  }
  let closed = false; // api.close() was called: the harness is shutting down
  const startingNow = new Map(); // agent -> processes cold-starting now
  const startWaiters = new Map(); // agent -> wake-ups of turns waiting for a start slot, in order
  const START_SLOT_MAX_MS = 180000; // a start that never speaks gives its slot away after this
  // «Unable to update lock within the stale threshold»: GigaCode's file lock lost to another process starting at the same
  // time (seen 2026-11-21, ACP, exit 1 before any event). «protected storage is unavailable»: its secret store lost the
  // same race — the second process cannot write there, so waiting and starting again is the whole fix.
  // the agent's own plan: ACP `plan` updates and the CLI's todo tool (Qwen/GigaCode todo_write { todos: [{ content, status }] })
  const TODO_TOOL = /(^|__|\.)todo_?write$/i;
  const OPEN_STEP = (e) => e && typeof e.content === 'string' && e.content.trim() && !['completed', 'cancelled', 'done'].includes(String(e.status ?? '').toLowerCase());
  /** session.planOpen: the plan steps the agent has not closed yet (its latest plan wins). */
  function notePlan(s, entries) {
    if (!Array.isArray(entries)) return;
    s.planOpen = entries.filter(OPEN_STEP).map((e) => e.content.trim().slice(0, 200));
  }
  /**
   * orchestration.planCheck (default on): a top-level agent that ended its turn normally while steps of its own plan
   * are still open is asked once — finish them or say why it stopped. Once per set of open steps: an answer that leaves
   * the same steps open is taken as the explanation, so this never loops.
   */
  function planCheck(s, { res, status, stopped, reviving }) {
    if (config.orchestration?.planCheck === false || s.parentId || s.virtual || s.kind !== 'chat') return false;
    if (s.orchestrationPlan && !s.orchestrationPlan.settledAt) return false;
    if (stopped || reviving || status === 'error' || !res.sawResult || s.waitingFor || s.queue.length) return false;
    const open = s.planOpen || [];
    const sig = open.join('\n');
    if (!open.length || s.planNudged === sig) return false;
    s.planNudged = sig;
    const list = open.slice(0, 10).map((x) => `«${x}»`).join(', ') + (open.length > 10 ? ` и ещё ${open.length - 10}` : '');
    s.queue.push({ id: newId('q'), from: 'harness', at: Date.now(), text: `[harness] В твоём плане не закрыты пункты: ${list}. Доделай их или коротко объясни, почему остановился (решение человека — спроси через mcp__harness__ask). Если пункт уже сделан, отметь его в плане выполненным.` });
    s.queued = s.queue.length;
    return true;
  }

  const HOOK_TIMEOUT = /hook-execution-response/i;
  const hookTimedOut = (res) => HOOK_TIMEOUT.test(`${res.error || ''}\n${res.stderrTail || ''}`);
  /** «Хук … не ответил»: the stderr line that names the hook (event or command) when there is one. */
  function hookText(s, res) {
    const line = String(res.stderrTail || '').split('\n').map((l) => l.trim()).filter((l) => /hook/i.test(l) && !HOOK_TIMEOUT.test(l)).at(-1);
    return `Хук ${config.agents[s.agent]?.label || s.agent} не ответил вовремя (hook-execution-response)${line ? `: ${line.slice(0, 300)}` : ''}. Хуки задаются в ~/.gigacode/settings.json (ключ hooks) — проверьте тот, что срабатывает на каждый промпт (UserPromptSubmit) или на старте (SessionStart).`;
  }
  const historyImports = new Map();
  const externalCli = (s) => !!(s?.origin === 'cli' && s.externalSessionId);
  const providerReserved = (s) => !!s.externalSessionId && db.sessions.some((other) =>
    other.id !== s.id && !other.virtual && other.launcherId === s.launcherId && other.externalSessionId === s.externalSessionId);
  // not worth starting again by itself: the executable, the launcher or the config is wrong (the person fixes it)
  const START_FATAL = /Не удалось запустить агента|ENOENT|нет режима ACP|не найден|неизвестный лаунчер|не настроен|не существует|недоступн|ждёт вход от GigaCode Desktop|CLI closure is missing|unknown (?:argument|option)|invalid (?:argument|request|option|configuration)/i;
  // GigaCode's own launcher cannot find its node or CLI files: an install half updated or broken (or a stale path to an
  // old copy) — a retry every minute cannot fix it, the person has to look
  const BROKEN_INSTALL = /bundled Node runtime or CLI closure is missing/i;
  const START_RETRY_SEC = [20, 60, 180];
  const BUSY_RETRY_SEC = [3, 5, 7];
  const times = (n) => `${n} ${n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? 'раза' : 'раз'}`; // «4 раза», «5 раз»
  const START_STREAK_MAX = 4; // failed starts in a row (all retry kinds together) before the harness stops retrying
  const START_BUSY = /ExtensionStoreBusyError|store is busy|EBUSY|resource busy or locked|Unable to update lock within the stale threshold|Lock file is already being held|protected storage is unavailable/i;
  // The prompt is longer than the model's window: the same messages will be just as long next time, so a retry is only a
  // way to burn the same request again. The way out is compressing the session, which keeps the chat itself.
  const CONTEXT_OVERFLOW = /longer than the model'?s context length|exceeds the (?:maximum )?context (?:length|window)|context_length_exceeded|maximum context length is \d+/i;

  /**
   * The previous turn's process is still closing (turnClosing: its `result` came, it waits at most exitGraceMs), and a
   * new turn is about to start over the same session state. Starting it now is what the CLI would do if it ran both:
   * the lingering process follows `turnFiles(s, r.turn)`, so after `r.turn + 1` its late output (its closing `result`
   * first) lands in the new turn's file — its assistant message carries turn 2 and the new turn closes before it began,
   * leaving the queue to a turn that is no longer followed (two messages to a working chat could disappear). The
   * lingering process is followed to its end instead (as after a restart: reattach), and the queue starts after that.
   */
  function followLinger(s) {
    const r = runtime(s.id);
    const turn = r.turn; // the process follows exactly the turn its output file belongs to
    if (!r.handle) return null;
    if (!latestTurnFile(s.id) || !s.pid) {
      r.handle?.terminate?.('post_result_linger');
      return null;
    }
    const handle = runTurn({
      launcher: launchers[s.launcherId],
      ...turnFiles(s, turn),
      turn,
      reattach: { pid: s.pid, offset: s.turnOffset || 0, startedAt: s.pidStartedAt ?? null },
      onEvent: () => {}, // its turn is over: its transcript is recorded, only its exit matters now
      onOffset: () => {},
    });
    r.handle = handle;
    return handle.done;
  }

  const compressionCommand = (s) => config.agents[s.agent]?.compressCommand ?? launchers[s.launcherId]?.defaults?.compressCommand;

  function deliveryRecords(sid) {
    return (db.deliveryBySession ||= {})[sid] ||= {};
  }

  const STEER_REPLY_BYTES = 8000;
  const priorityMessage = item => item.deliveryMode === 'steer' || item.agentMessage?.priority === 'important';

  function writeSteerMessages(s, flight, state) {
    for (const item of flight.items) {
      const current = store.messages(s.id).find(m => m.queueId === item.id);
      if (current) updateMessage(s, Object.assign(current, { deliveryState: state }));
      else addMessage(s, { kind: 'user', text: item.text, at: item.at, from: item.from, turn: flight.turn,
        ...teamMessageFields(s, item, flight.turn),
        queueId: item.id, clientMessageId: item.clientMessageId, deliveryVia: 'mcp', deliveryState: state,
        ...(item.requestText ? { requestText: item.requestText } : {}) });
    }
    if (state !== 'dispatching') store.commitTranscript(s.id);
  }

  function adviceTurnLive(s, r, c, lease, revision) {
    return find(s.id) === s && r.cur === c && r.running && !r.closedEarly && !r.stopRequested &&
      !r.selfTurn && !r.compressing && !r.recoveringAcp && !r.handle?.reattached &&
      !s.stopping && !s.waitingFor && !s.openQuestionCount && !s.pendingQuestion && !s.interrupted && !s.acpRecovery &&
      api.mcpAttempt(s.id)?.id === lease && behaviorRevision(s, db) === revision;
  }

  function reserveAdviceReply(s, r, tool, call, lease, input) {
    const c = r.cur;
    const state = c.guard;
    const pending = state?.pending;
    if (!pending?.note || state.flight || !canCarryAdvice(tool) || !input || !isDeepStrictEqual(call.input ?? {}, input)) return null;
    const { turn } = r;
    const { revision } = state;
    const eligible = () => adviceTurnLive(s, r, c, lease, revision) && r.turn === turn &&
      !s.queue.length && !r.cutTimer && !db.steerInFlight?.[s.id] && !state.collecting && state.pending === pending &&
      call.status === 'running' && c.tools.get(call.id)?.tool === call &&
      [...c.tools.values()].every(m => m.tool === call || m.tool.status !== 'running') &&
      ![...(c.questions?.values() ?? [])].includes(null);
    if (!eligible()) return null;
    const reserve = () => eligible() ? reserveAdvice(state, { id: call.id, name: call.name, lease, turn, revision }, revision) : null;
    return state.snapshot ? verifyBuildAdvice(state, s.cwd).then(ok => ok ? reserve() : null) : reserve();
  }

  function observeAdviceReply(s, r, c, ev, call) {
    const flight = c.guard.flight;
    if (flight.id !== ev.id || flight.name !== call.name || flight.turn !== r.turn) return ev;
    const restored = splitAdviceEcho(ev, flight.text, sessionTransport(s));
    const stillLive = adviceTurnLive(s, r, c, flight.lease, flight.revision);
    const confirmed = confirmAdvice(c.guard, { id: ev.id, name: call.name, lease: flight.lease },
      restored && stillLive && !ev.isError && !ev.unconfirmed ? ev.output : null);
    if (confirmed) {
      const { note } = confirmed;
      updateMessage(s, Object.assign(note, { text: note.text.replace('Доставка не подтверждена.', 'Доставка подтверждена ответом инструмента.') }));
    }
    return restored ?? ev;
  }

  function reserveSteerReply(sid, tool, input) {
    const s = find(sid);
    const r = rt.get(sid);
    const lease = api.mcpAttempt(sid)?.id;
    if (!s || !r?.running || !lease || r.closedEarly || r.selfTurn || r.compressing || r.recoveringAcp ||
        s.waitingFor || s.interrupted || s.acpRecovery || db.steerInFlight?.[sid]) return null;
    const target = s.queue.find(item => item.interruptTurn === r.turn);
    if (r.cutTimer && target?.id !== r.cutTarget) return null;
    const calls = [...(r.cur?.tools?.values() ?? [])].filter(m => m.tool.status === 'running' &&
      [`mcp__harness__${tool}`, `harness.${tool}`].includes(m.tool.name));
    if (calls.length !== 1 || r.cur.guard?.flight?.id === calls[0].tool.id) return null;
    let remaining = STEER_REPLY_BYTES;
    const items = [];
    for (const item of s.queue) {
      if (item.inBandTurn !== r.turn || (target && item !== target)) continue;
      const bytes = Buffer.byteLength(JSON.stringify(item.text));
      if (bytes > remaining) break;
      remaining -= bytes;
      items.push(item);
    }
    if (!items.length) return reserveAdviceReply(s, r, tool, calls[0].tool, lease, input);
    const flight = { token: newId('steer', 16), turn: r.turn, lease, toolId: calls[0].tool.id,
      toolName: calls[0].tool.name, items };
    const previousQueue = s.queue;
    (db.steerInFlight ||= {})[sid] = flight;
    s.queue = previousQueue.filter(item => !items.includes(item));
    s.queued = s.queue.length;
    for (const item of items) {
      if (item.clientMessageId) deliveryRecords(sid)[deliveryKey(item.clientMessageId)].via = 'mcp';
    }
    settleDeliveryItems(sid, items, 'dispatching');
    try { store.commitDb(); } catch {
      delete db.steerInFlight[sid];
      s.queue = previousQueue;
      s.queued = previousQueue.length;
      for (const item of items) {
        if (item.clientMessageId) delete deliveryRecords(sid)[deliveryKey(item.clientMessageId)].via;
      }
      settleDeliveryItems(sid, items, 'queued');
      return null;
    }
    try { writeSteerMessages(s, flight, 'dispatching'); } catch { store.save(); }
    if (target && target.id === r.cutTarget) {
      clearInterval(r.cutTimer);
      r.cutTimer = null;
    }
    emit(s);
    return { text: steerReply(flight.token, items) };
  }

  function settleSteerReply(s, state) {
    const flight = db.steerInFlight?.[s.id];
    if (!flight) return false;
    const outcome = flight.outcome ?? state;
    if (outcome === 'unknown_delivery' && !s.acpRecovery && s.interrupted?.reason !== 'unknown_result') {
      s.interrupted = { at: Date.now(), reason: 'unknown_result', lastActivity: 'Исход передачи уточнения через MCP неизвестен' };
    }
    if (!flight.outcome) {
      flight.outcome = outcome;
      settleDeliveryItems(s.id, flight.items, outcome);
      try { store.commitDb(); } catch {
        delete flight.outcome;
        // Keep the reservation fenced even when disk I/O fails. The journal must never replay it.
        for (const item of flight.items) {
          if (item.clientMessageId) deliveryRecords(s.id)[deliveryKey(item.clientMessageId)].state = 'dispatching';
        }
        return false;
      }
    }
    try {
      writeSteerMessages(s, flight, outcome);
      delete db.steerInFlight[s.id];
      store.save();
    } catch { store.save(); }
    return outcome === state;
  }

  function observeSteerReply(s, r, ev, message) {
    const flight = db.steerInFlight?.[s.id];
    if (!flight || flight.outcome || ev.isError || flight.turn !== r.turn || flight.lease !== s.mcpLease?.id ||
        flight.toolId !== ev.id || flight.toolName !== message?.tool?.name || message.tool.status !== 'running') return null;
    const suffix = steerReply(flight.token, flight.items);
    if (typeof ev.output !== 'string' || !ev.output.endsWith(suffix)) return null;
    if (!settleSteerReply(s, 'completed')) return null;
    const output = ev.output.slice(0, -suffix.length);
    return sessionTransport(s) === 'acp' ? output.replace(/\n$/, '') : output;
  }

  const compressionPaused = (s) => ['failed', 'stopped'].includes(s.compression?.state);

  function queueWait(s, queueId) {
    if (externalCli(s) || providerReserved(s)) return 'cli_ownership';
    if (s.acpRecovery) return 'recovery';
    if (s.interrupted?.reason === 'unknown_result' || s.startBlocked === 'reconciliation') return 'review';
    const r = runtime(s.id);
    if (r.stopRequested) return 'stop';
    if (r.compressing) return 'compression';
    if (s.waitingFor) return s.waitingFor;
    if (s.startRetryAt > Date.now()) return 'retry';
    if (admission.waiting(s.id)) return 'admission';
    if (s.startWait || s.phase === 'starting') return 'start';
    if (s.sandboxBlocked || compressionPaused(s) || s.status === 'stopped' || s.interrupted || s.status === 'error') return 'paused';
    return r.running ? (s.queue.some(item => item.id === queueId && item.inBandTurn === r.turn) ? 'tool_reply' : 'turn') : null;
  }

  function cancelDelivery(s, id, index) {
    const key = deliveryKey(id);
    const records = deliveryRecords(s.id);
    const previous = records[key];
    if (previous?.state === 'cancelled') return previous;
    const previousQueue = s.queue;
    const r = runtime(s.id);
    const flight = db.acpInFlight?.[s.id];
    const preparing = flight?.stage === 'preparing' && r.running && flight.turn === r.turn && flight.items.some((item) => item.clientMessageId === id);
    if (previous && (!preparing && (previous.state !== 'queued' || index < 0))) {
      fail(409, 'Сообщение уже передаётся или его исход неизвестен. Проверьте состояние хода.');
    }
    const receipt = { ...(previous ?? { key, hash: null, id: newId('q'), clientMessageId: id, at: Date.now() }), state: 'cancelled' };
    if (index >= 0) s.queue = s.queue.filter((_, i) => i !== index);
    s.queued = s.queue.length;
    records[key] = receipt;
    try {
      store.commitDb();
    } catch {
      s.queue = previousQueue;
      s.queued = previousQueue.length;
      if (previous) records[key] = previous;
      else delete records[key];
      fail(503, 'Отмена пока не сохранена. Проверьте сообщение и повторите отмену.');
    }
    if (preparing) {
      r.cancelPrepared = true;
      r.stopRequested = true;
      r.handle?.stop();
      r.slotWake?.();
      for (const msg of store.messages(s.id).filter((m) => m.clientMessageId === id)) {
        msg.deliveryState = 'cancelled';
        updateMessage(s, msg);
      }
    }
    emit(s);
    return receipt;
  }

  function deliveryCancelled(sid, item) {
    return item.clientMessageId && db.deliveryBySession?.[sid]?.[deliveryKey(item.clientMessageId)]?.state === 'cancelled';
  }

  function finishDelivery(s, items, turn, state) {
    if (db.acpInFlight?.[s.id]?.turn === turn) delete db.acpInFlight[s.id];
    if (db.headlessInFlight?.[s.id]?.turn === turn) delete db.headlessInFlight[s.id];
    settleDeliveryItems(s.id, items, state);
  }

  function finishDeliveryTranscript(s, flight, state) {
    finishDelivery(s, flight.items, flight.turn, state);
    for (const msg of store.messages(s.id)) {
      if (!msg.deliveryState || ['completed', 'cancelled'].includes(msg.deliveryState)) continue;
      if (!flight.items.some(item => item.id === msg.queueId)) continue;
      msg.deliveryState = state;
      updateMessage(s, msg);
    }
  }

  function settleDeliveryItems(sid, items, state) {
    const records = db.deliveryBySession?.[sid];
    if (!records) return;
    for (const item of items || []) {
      if (item.clientMessageId) {
        const receipt = records[deliveryKey(item.clientMessageId)];
        if (receipt && receipt.state !== 'cancelled' && receipt.state !== 'completed') receipt.state = state;
      }
    }
  }

  const worktreeReserved = (s) => [s.cwd, ...(s.includeDirs || [])].some((dir) => hooks.worktreeReserved?.(dir));
  const checkWorktreeReservation = (s) => {
    if (worktreeReserved(s)) fail(409, 'Рабочее дерево сейчас проверяется для пакетной операции');
  };

  function armRetry(s, due, field, run) {
    const timer = setTimeout(() => {
      const current = find(s.id);
      if (closed || current !== s || field(s) !== due || s.archived || s.stopping || s.status === 'stopped' ||
          s.waitingFor || s.interrupted?.reason === 'unknown_result' || s.startBlocked || runtime(s.id).running) return;
      if (due > Date.now()) return armRetry(s, due, field, run);
      run();
    }, Math.min(2147483647, Math.max(0, due - Date.now())));
    timer.unref?.();
  }

  function armStartRetry(s) {
    armRetry(s, s.startRetryAt, (s) => s.startRetryAt, () => {
      if (s.queue.length) startTurn(s);
      else { s.startRetryAt = null; emit(s); }
    });
  }

  async function startTurn(s, granted = false) {
    if (s.workerMcpRequest) applyWorkerMcp(s);
    const r = runtime(s.id);
    if (s.plan && hooks.frozenPlanAttempt?.(s)) {
      const inputs = s.queue.filter((item) => item.from === 'user' && item.planUserInput);
      if (inputs.length) {
        const messages = store.messages(s.id);
        for (const item of inputs) {
          if (!messages.some((message) => message.queueId === item.id)) {
            addMessage(s, { kind: 'user', from: 'user', text: item.text, queueId: item.id, clientMessageId: item.clientMessageId,
              ...(item.displayText ? { displayText: item.displayText } : {}), deliveryState: 'completed' });
          }
        }
        settleDeliveryItems(s.id, inputs, 'completed');
        s.queue = s.queue.filter((item) => !inputs.includes(item));
        s.queued = s.queue.length;
        store.flush();
        emit(s);
      }
      return;
    }
    if (externalCli(s) || providerReserved(s)) return;
    const recoveryReadOnly = s.startBlocked === 'reconciliation' && !r.recoveringAcp && s.queue?.[0]?.recoveryReadOnly;
    const acpInspection = s.startBlocked === 'reconciliation' && r.recoveringAcp && r.retryItems?.length === 1 && r.retryItems[0].text === RECOVERY_PROMPT;
    if (recoveringPlanChats.has(s.id)) return;
    if ((s.startBlocked && !recoveryReadOnly && !acpInspection) || s.startRetryAt > Date.now() || s.startRetryNotBefore > Date.now() ||
        s.interrupted?.reason === 'unknown_result' || (s.interrupted && s.workerLiveness?.state === 'unverifiable')) return;
    if (closed || r.running || s.modelBlocked || s.sandboxBlocked || worktreeReserved(s) || r.continuing || (s.continuedTo && find(s.continuedTo)) || (s.acpRecovery && !r.recoveringAcp) || !(s.queue?.length || r.retryItems)) return;
    if (!r.recoveringAcp && (s.waitingFor === 'answer' || s.waitingFor === 'permission')) return;
    const probe = contextProbes.get(s.agent);
    if (probe) {
      probe.waiters.add(s.id);
      probe.cancel?.();
      return;
    }
    if (r.closedEarly) {
      // a new turn needs the process to end, and the CLI's background sub-agents live inside it: ending it lost their
      // work. The message waits for them instead (their answers come first), and goes as soon as they are done —
      // «Остановить» on the sub-agent sends it at once.
      // the CLI's background sub-agents live inside the lingering process: ending it lost their work, waiting for them
      // blocked the person. The process is kept apart as their host (it ends when they settle) and the new turn starts
      // now on a process of its own; their answers come to the agent as messages (wakeParent).
      if (liveBackgrounds(s.id).length) {
        keepBackgroundHost(s, r);
      }
      // the previous process is still closing: follow it to its end, the queue starts after (finishLingered)
      if (!r.lingerFollow) {
        r.lingerFollow = true; // once: a process that cannot be followed is killed, not followed again in a loop
        followLinger(s)?.then(() => {
          r.lingerFollow = false;
          if (find(s.id) && s.queue?.length) startTurn(s);
        });
      }
      return;
    }
    clearTimeout(r.steerTimer);
    r.steerTimer = null;
    r.steerWake = null;
    clearInterval(r.cutTimer);
    r.cutTimer = null;
    // The queue is taken and the turn is marked running HERE, before the first await: a message delivered while this turn
    // starts (the next click, a coordinator's reply) is then queued for the turn after, never run twice in one prompt.
    if (!admission.start(s, () => startTurn(s, true), () => !closed && find(s.id) === s && !s.archived &&
      !r.stopRequested && (s.queue?.length || r.retryItems), granted)) {
      s.queued = s.queue.length;
      try { store.commitDb(); }
      catch {
        admission.cancel(s.id);
        s.status = 'error';
        addMessage(s, { kind: 'error', text: 'Не удалось сохранить очередь исполнителя. Ход не запущен.' });
      }
      emit(s);
      return;
    }
    const retry = r.retryItems;
    r.retryItems = null;
    r.turnSandbox = null;
    r.sandboxOperationFailure = null;
    r.sandboxAbort = false;
    const compress = compressionCommand(s);
    const manual = compress ? s.queue.findIndex((it) => it.text.trim() === compress && (!compressionPaused(s) || it.from === 'user')) : -1;
    if (compressionPaused(s) && manual < 0 && !r.recoveringAcp && !recoveryReadOnly) return;
    const window = contextWindow(s);
    s.contextLimit = compatibleContextLimit(window);
    const high = window?.precision === 'exact' && !window.stale && ['catalogue', 'context-command'].includes(window.source) && matchingContextUsage(s) &&
      (!s.model || catalogueHit([s.cliModel], s.model)) &&
      s.context.tokens >= 0.85 * window.limit;
    const nativeAuto = nativeContextPolicy(s)?.nativeAuto === true;
    const proactive = compress && high && !nativeAuto && !s.waitingFor && s.externalSessionId && !s.compressedAtHighUsage && !s.queue.some((it) => it.text.trimStart().startsWith('/'));
    const previousQueue = s.queue.slice();
    const previousInvestigation = s.investigationOnly;
    const investigationMode = (item) => {
      if (item?.from !== 'user' || item.answerTo) return null;
      const text = item.displayText ?? item.text;
      if (investigationRequest(text)) return true;
      return previousInvestigation && authorizesInvestigationEdit(text) ? false : null;
    };
    const transport = s.transport ??= sessionTransport(s);
    let items;
    if (recoveryReadOnly) items = s.queue.splice(0, 1);
    else if (retry) items = retry;
    else if (manual >= 0) items = s.queue.splice(manual, 1);
    else if (proactive) items = [{ id: newId('q'), from: 'harness', text: compress, at: Date.now() }];
    else {
      const first = s.queue[0];
      const firstMode = investigationMode(first);
      const beforeCompression = new Set(s.compression?.queuedBefore);
      const standalone = (it) => it.cut || it.answerTo || it.text.trimStart().startsWith('/');
      const boundary = first.cut || first.steer?.checkpoint || transport === 'acp' && standalone(first) ? 1 : s.queue.findIndex((it, i) => i > 0 &&
        (investigationMode(it) !== firstMode || it.cut || it.steer?.checkpoint || it.modelRetryBatch !== first.modelRetryBatch ||
          beforeCompression.has(it.id) !== beforeCompression.has(first.id) ||
          priorityMessage(first) && !priorityMessage(it) ||
          transport === 'acp' && (standalone(it) || it.from !== first.from || it.intent !== first.intent || it.deliveryMode !== first.deliveryMode)));
      items = s.queue.splice(0, boundary === -1 ? s.queue.length : boundary);
    }
    const nextInvestigation = recoveryReadOnly ? true : r.recoveringAcp ? null : investigationMode(items[0]);
    if (nextInvestigation !== null) s.investigationOnly = nextInvestigation;
    const isAcp = transport === 'acp';
    const compressing = !!compress && items.length === 1 && items[0].text.trim() === compress;
    const previousCompression = s.compression;
    if (compressing) s.compression = { state: 'running', turn: r.turn + 1, queuedBefore: s.queue.map(item => item.id) };
    else if (!r.recoveringAcp) s.compression = null;
    const trackedHeadless = !isAcp && items.some(item => item.clientMessageId);
    if (isAcp || compressing || trackedHeadless) {
      if (isAcp) (db.acpInFlight ||= {})[s.id] = { turn: r.turn + 1, stage: 'preparing', items };
      if (trackedHeadless) (db.headlessInFlight ||= {})[s.id] = { turn: r.turn + 1, stage: 'preparing', items };
      settleDeliveryItems(s.id, items, 'dispatching');
      try {
        store.commitDb();
      } catch {
        if (isAcp) delete db.acpInFlight[s.id];
        if (trackedHeadless) delete db.headlessInFlight[s.id];
        s.compression = compressing ? { state: 'failed', turn: r.turn + 1 } : previousCompression;
        s.investigationOnly = previousInvestigation;
        settleDeliveryItems(s.id, items, 'queued');
        s.queue = previousQueue;
        s.status = 'error';
        if (r.recoveringAcp) {
          r.recoveringAcp = false;
          s.acpRecovery.state = 'exhausted';
        }
        addMessage(s, { kind: 'error', text: 'Не удалось сохранить очередь на диск. Агенту ничего не отправлено.' });
        emit(s);
        return;
      }
    }
    r.compressing = compressing;
    if (r.compressing) s.compressedAtHighUsage = true;
    r.lastItems = items;
    r.followup = null;
    const beforeTurn = { status: s.status, errorKind: s.errorKind, delegationBlocked: s.delegationBlocked, workerLiveness: s.workerLiveness };
    r.running = true;
    const releaseConnection = isAcp ? acp.reserve(s.id, s.agent) : null;
    r.executionSuspended = null;
    s.delegationBlocked = null;
    s.workerLiveness = null;
    const deliveryTurn = ++r.turn;
    s.turnCount = r.turn;
    if (!isAcp) settleDeliveryItems(s.id, items, 'dispatching');
    r.flags = r.recoveringAcp ? { recoveryOnly: true } : {};
    s.turnFlags = { ...r.flags };
    s.queued = s.queue.length;
    r.cur = { assistant: null, thought: null, raw: null, tools: new Map(), subTools: new Map(), gotText: false };
    // A locally answered item can survive in the transcript even if its queue receipt has to be recovered.
    const answeredLocally = s.workflow?.harness ? new Set(store.messages(s.id).flatMap((message) => message.localStatusFor ?? [])) : null;
    const userMsgs = retry ? [] : items.filter((it) => !it.recorded && !answeredLocally?.has(it.id)).map((it) => addMessage(s, { kind: 'user', text: it.text, ...(it.displayText ? { displayText: it.displayText } : {}), ...(it.requestText ? { requestText: it.requestText } : {}), from: it.from, ...teamMessageFields(s, it, r.turn), queueId: it.id, ...(it.answerTo ? { answerTo: it.answerTo } : {}), ...((it.deliveryMode === 'steer' || it.clientMessageId) ? { deliveryState: 'dispatching' } : {}), ...(it.clientMessageId ? { clientMessageId: it.clientMessageId } : {}), ...(it.options ? { options: it.options } : {}) }));
    const steering = items.filter((it) => it.deliveryMode === 'steer' || it.clientMessageId);
    const steerMessages = steering.length ? store.messages(s.id).filter((m) => steering.some((it) => it.id === m.queueId)) : [];
    const steerState = (state) => {
      settleDeliveryItems(s.id, items, state);
      for (const msg of steerMessages) {
        if (msg.deliveryState === state || msg.deliveryState === 'cancelled' || msg.deliveryState === 'completed') continue;
        msg.deliveryState = state;
        updateMessage(s, msg);
      }
    };
    const turnStartedAt = Date.now();
    Object.assign(s, { status: 'running', stopping: false, errorKind: null, queued: s.queue.length, turnStartedAt,
      lastActivityAt: turnStartedAt, lastEventAt: null, stalled: false, turnClosing: false, startRetryAt: null });
    s.startRetryNotBefore = null;
    hooks.turnStarted?.(s);
    const approvalOnce = s.approvalOnce; // an edit tool allowed once in plan/default mode: this turn only
    delete s.approvalOnce;
    const grantsOnce = s.grantsOnce || []; // «Разрешить один раз»: allow-list entries for this turn only
    delete s.grantsOnce;
    emit(s);

    let res;
    let handle;
    let methodContext;
    let attemptedModel;
    let preparingRunSettings = false;
    try {
      const request = items.findLast(item => item.from === 'user' && !item.answerTo);
      if (request && !s.routingId && !s.parentId && !s.taskId && s.workspaceId && !s.atRoot && !s.orchestrationPlan && !documentationOnly(s) && !s.origin &&
          (s.role === 'solo' || teamLead(s))) {
        const input = request.displayText ?? request.text;
        const preference = config.orchestration?.strategy ?? 'adaptive';
        const decision = executionChoice(input, { preference, approvalMode: s.approvalMode ?? config.agents[s.agent]?.approvalMode,
          simple: simpleWorkQuestion(input) || workControlIntent(input) === 'status', investigating: investigationRequest(input), workspaceCount: 1, mayAssess: false });
        s.workRoute = { state: 'ready', ...decision, workspaceIds: [s.workspaceId] };
        s.role = decision.executionMode === 'team' ? 'coordinator' : 'solo';
      }
      const routedRun = request && db.workRuns?.[s.routingId];
      if (routedRun?.owner === s.id && routedRun.state === 'ready' && routedRun.preference !== config.orchestration?.strategy) {
        const decision = executionChoice(request.displayText ?? request.text, { preference: config.orchestration?.strategy,
          approvalMode: s.delegatedApprovalMode ?? s.approvalMode, simple: routedRun.strategy === 'direct', investigating: s.investigationOnly,
          workspaceCount: routedRun.workspaceIds.length, targetCount: routedRun.targets?.length ?? s.orchestrationPlan?.nodes.length });
        decision.assessmentPending &&= !routedRun.assessment && !s.orchestrationPlan;
        Object.assign(routedRun, decision);
        s.workRoute = { ...s.workRoute, ...decision };
      }
      const localStatus = !planning() && !s.investigationOnly && await hooks.nativeBeginTurn?.(s, items);
      if (localStatus && !r.compressing && !r.recoveringAcp) {
        if (closed || r.stopRequested) throw Object.assign(new Error('stopped before start'), { beforeStart: true });
        const statusFor = items.map((item) => item.id).filter((id) => !answeredLocally?.has(id));
        if (statusFor.length) {
          addMessage(s, { kind: 'assistant', from: 'harness', text: localStatus, localStatusFor: statusFor });
        }
        for (const msg of steerMessages) {
          if (msg.deliveryState === 'dispatching') {
            msg.deliveryState = 'completed';
            updateMessage(s, msg);
          }
        }
        store.commitTranscript(s.id);
        finishDelivery(s, items, deliveryTurn, 'completed');
        Object.assign(r, { running: false, cur: null, lastItems: null });
        const status = beforeTurn.status === 'done' && s.nativeWorkflow?.phase !== 'done' ? 'idle' : beforeTurn.status;
        Object.assign(s, beforeTurn, { status, phase: null, lastActivityAt: Date.now() });
        emit(s);
        store.flush();
        queueMicrotask(() => hooks.turnReleased?.(s));
        if (s.queue.length) startTurn(s);
        return;
      }
      const { agentCfg: configuredAgent, launcher, exe } = resolveAgent(s.agent, s.launcherId);
      const agentCfg = { ...configuredAgent, transport };
      checkMode(agentCfg, s.approvalMode || agentCfg.approvalMode);
      if ((!isAcp || acp.warm(s.id)) && agentCfg.modelsDiscovery?.prompt) {
        const fresh = catalog?.ensureFresh(s.agent);
        if (fresh) {
          let timer;
          try { await Promise.race([fresh, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]); }
          finally { clearTimeout(timer); }
        }
      }
      const selected = modelSelection(s, agentCfg, items.flatMap(item => item.modelTried || []));
      s.modelSelection = { grade: selected.grade ?? null, requested: s.model || selected.wanted, chosen: selected.model,
        primary: selected.grade ? agentCfg.settings?.agents?.modelGrades?.[selected.grade] ?? null : null,
        reason: items.some(item => item.modelTried?.length) ? 'Предыдущая модель отклонила запрос до исполнения' :
          selected.grade && selected.model && !catalogueHit([selected.model], agentCfg.settings?.agents?.modelGrades?.[selected.grade])
            ? 'Выбран доступный вариант разрешённого уровня' : null };
      const mayProbeModel = isAcp && selected.choices?.length;
      if (selected.candidates && !selected.model && !mayProbeModel) throw Object.assign(new Error('Нет доступной разрешённой модели уровня ' + selected.grade), { action: 'pick-model' });
      if (selected.required && selected.missing && !mayProbeModel && (!isAcp || acp.warm(s.id))) {
        throw Object.assign(new Error(modelUnavailable(s, selected.wanted)), { action: 'pick-model' });
      }
      if (!mayProbeModel && selected.wanted && selected.wanted !== selected.model && selected.missing) {
        const note = `Модель «${selected.wanted}» недоступна. Ход запускается с ${selected.model ? `моделью «${selected.model}»` : 'моделью по умолчанию GigaCode'}.`;
        if (!store.messages(s.id).some(m => m.text === note)) addMessage(s, { kind: 'system', text: note });
      }
      const dropped = droppedGrades(s);
      const note = dropped.length && `⚠ Недоступные назначения уровней: ${dropped.map(([g, id]) => `${g} → ${id}`).join(', ')}`;
      if (note && !store.messages(s.id).some((m) => m.text === note)) addMessage(s, { kind: 'system', text: note });
      const brief = !r.compressing && !r.recoveringAcp && turnWorkBrief(s, items, db, store.messages(s.id), r.turn);
      const last = items.at(-1);
      let prompt = promptOf(items.map((item) => {
        const executionText = item.agentMessage && !item.answerTo ? `[harness] Сообщение агента:\n${JSON.stringify(steerInput(item))}` :
          item.planUserInput ? `[harness] ${item.planUserInput === 'clarification'
            ? 'Уточнение передано координатору. Область и критерии узла изменяет только допущенный пересмотр плана.'
            : 'Сообщение пользователя для сведения. Допущенные область и критерии узла продолжают действовать.'}\n${item.text}` :
          item.executionText ?? item.text;
        return { ...item, text: brief && item === last ? `${executionText}\n\n${brief}` : executionText };
      }));
      const attachContract = s.origin === 'cli' && s.externalSessionId && s.orchestrationContractVersion !== 1 &&
        (s.role !== 'solo' || s.taskId || s.atRoot);
      if (attachContract) s.orchestrationContractVersion = 1;
      if (r.recoveringAcp) {
        const summary = acpRecoveryContext(store.messages(s.id), s.acpRecovery.turn, s.parentId);
        const tree = await inspectContinuationTree(s.cwd);
        s.acpRecoveryCheckpoint = { ...s.acpRecoveryCheckpoint, turn: s.acpRecovery.turn, tree };
        const checkpoint = tree.root ? `Наблюдение Git: ветка ${tree.branch ?? 'без ветки'}, HEAD ${tree.head ?? 'без коммита'}, изменения: ${tree.changedCount}. ${tree.changes.slice(0, 12).map((file) => `${file.status} ${file.path}`).join(', ')}` : 'Состояние Git для этой папки недоступно.';
        prompt = [prompt, summary, redactHistory(checkpoint).slice(0, 1500)].filter(Boolean).join('\n\n');
      }
      // «/full-task …» goes as the command's own text, as the CLI's interactive mode sends it: no `skill` step for the model
      // to skip, no same-named skill in its place. Its command may sit in a `.gigacode` above the chat, up to the repo root.
      const documentation = (!s.externalSessionId || s.sddProcedurePending) && documentationOnly(s) && !r.compressing && !r.recoveringAcp ? s.workflow : null;
      const cmd = !documentationOnly(s) && !s.sddParticipant && !r.compressing && agentCfg.expandCommands !== false
        ? launcher.expandCommand?.(prompt, { cwd: s.cwd, agentCfg }) ?? null : null;
      if (documentation) {
        const resource = documentation.documentFormat === 'markdown' ? null : readSddWorkflow(discoverSddWorkflows({
          cwd: documentation.changeDirectory ?? s.cwd, agentCfg, projectDirs: db.workspaces.filter((w) => !w.kind).map((w) => w.path),
        }).resources[documentation.sddStage], { documentationOnly: true });
        const context = [workflowContext(s.workflow), hooks.documentationInstructions?.(s),
          documentation.change && `OpenSpec change ID: ${documentation.change}`].filter(Boolean).join('\n\n');
        const procedure = documentProcedurePrompt(resource, prompt, context, agentCfg.expandCommands !== false);
        prompt = procedure.prompt;
        if (procedure.method && userMsgs[0]) updateMessage(s, Object.assign(userMsgs[0], {
          command: { name: resource.name, file: resource.file, text: resource.text, method: procedure.method },
        }));
      } else if (cmd) {
        const pre = !s.externalSessionId || attachContract ? hooks.preamble(s) : '';
        prompt = pre ? `${pre}\n\n${cmd.text}` : cmd.text;
        const said = items[0]?.executionText && userMsgs[0] || userMsgs.find((m) => m.text.trimStart().startsWith(`/${cmd.name}`));
        if (said) updateMessage(s, Object.assign(said, { command: { name: cmd.name, file: cmd.file, text: cmd.text } }));
      } else if (!s.externalSessionId || attachContract) {
        const pre = hooks.preamble(s);
        const command = prompt.match(/^\/([\w.:-]+)/)?.[1];
        const hint = command && launcher.defaults.commandHint?.(command);
        if (pre) prompt = prompt.startsWith('/') ? [prompt, hint, pre].filter(Boolean).join('\n\n') : `${pre}\n\n${prompt}`;
      } else {
        const peers = hooks.peerContext?.(s);
        if (peers) prompt += '\n\n' + peers;
      }
      if (items[0]?.executionText && !prompt.includes(items[0].text)) prompt += `\n\nИсходное поручение пользователя:\n${items[0].text}`;
      // the message that ended the previous step's long wait: the agent knows why its calls ended (a slash command stays first)
      const notice = (s.externalSessionId && !items[0]?.steer?.person) ? '' : steerNotice(items[0], r);
      if (notice) prompt = cmd ? `${prompt}\n\n${notice}` : prompt.startsWith('/') ? `${prompt.split('\n', 1)[0]}\n\n${notice}\n\n${prompt.slice(prompt.indexOf('\n') + 1)}` : `${notice}\n\n${prompt}`;
      if (r.compressing) prompt = compress;
      if (s.investigationOnly && !r.compressing) {
        const taskContext = nextInvestigation === true && investigationTaskContext(db.tasks.find((task) => task.id === s.taskId));
        prompt = ['[harness] Исследование на чтение. Объясни причины или расхождения и укажи источники. Не меняй файлы, ветку или статус задачи и не запускай исполнителей для правок.', prompt, taskContext].filter(Boolean).join('\n\n');
      }
      methodContext = !s.investigationOnly && !r.compressing && !r.recoveringAcp ? hooks.nativeMethodPrompt?.(s) : null;
      s.worktreeRulesSent = true;
      // the project's allow rules (allow_project) join the session's own on every turn
      const projectTools = (s.workspaceId && db.prefs?.allowedToolsByWorkspace?.[s.workspaceId]) || [];
      const restricted = approvalRestricted(s);
      const turnSession = restricted
        ? { ...s, readOnly: true, approvalMode: restrictedApprovalMode(s, s.approvalMode || agentCfg.approvalMode), ...(planning() ? { investigationOnly: true } : {}), grantsOnce: [], allowedTools: [] }
        : { ...s, ...(approvalOnce ? { approvalMode: approvalOnce } : {}), grantsOnce, ...(projectTools.length ? { allowedTools: [...new Set([...(s.allowedTools || []), ...projectTools])] } : {}) };
      // Investigation forces the launcher's read-only mode independently of the user's selectable modes.
      if (restricted && !s.investigationOnly) checkMode(agentCfg, turnSession.approvalMode);
      if (agentCfg.transport !== 'acp' && prompt.length + (prompt.match(/["\\]/g)?.length ?? 0) + (methodContext?.text?.length ?? 0) > ARGV_PROMPT_MAX) {
        // the CLI reads files only inside its workspace dirs: the prompt's own folder joins them for this turn
        const dir = path.join(runDir(s.id), 'prompts');
        const file = path.join(dir, `prompt-${r.turn}.md`);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, prompt);
        // a slash command only works as the first word of the prompt: its line stays in argv
        const slash = prompt.startsWith('/') ? `${prompt.split('\n', 1)[0].slice(0, 2000)}\n\n` : '';
        prompt = `${slash}Полный текст сообщения: ${file}\n(${prompt.length} символов — прочитай файл целиком и выполни его как сообщение пользователя)`;
        turnSession.includeDirs = [...(s.includeDirs || []), dir];
      }
      if (methodContext?.text) prompt += '\n\n' + methodContext.text;
      // a pasted screenshot lives in the harness's folder: the CLI may read it on the turn that mentions it
      if (items.some((i) => (i.executionText ?? i.text).includes(attachmentsDir(s.id)))) turnSession.includeDirs = [...(turnSession.includeDirs || []), attachmentsDir(s.id)];
      if (r.recoveringAcp) {
        turnSession.readOnly = true;
        turnSession.allowedTools = [];
        turnSession.grantsOnce = [];
        if (launcher.id === 'gigacode') turnSession.approvalMode = 'plan';
      }
      const ctx = turnCtx(turnSession, agentCfg, prompt, selected);
      if (workspaceFenced(s) || s.role === 'worker') {
        const areas = workspaceAreas(store.dataDir, s);
        ctx.workspaceRuntime = areas.runtime;
        if (!r.recoveringAcp && !r.compressing) {
          prompt += `\n\n[harness] Текущая самостоятельность: ${autonomy(s)}. Собственная временная область: ${areas.temp}. Для чтения, поиска, записи по назначению, очистки и статуса настроенной проверки вызывай workspace_ops.`;
          ctx.prompt = prompt;
        }
      }
      r.turnSandbox = ctx.agentCfg.autoSandbox;
      attemptedModel = { ...selected, model: ctx.session.model };
      if (r.recoveringAcp) {
        ctx.acpRecovery = true;
        ctx.noBuiltinAgent = true;
      }
      const acpRevision = isAcp && JSON.stringify([launcher.mcpRevision?.(ctx), launcher.acpArgs?.(ctx), exe.file, exe.args, s.cwd,
        turnSession.includeDirs, turnSession.allowedTools, turnSession.grantsOnce, !!turnSession.readOnly, !!turnSession.investigationOnly, !!ctx.acpRecovery,
        ctx.session.workspaceAuto, ctx.workspaceRuntime]);
      beginMcpAttempt(s, agentCfg.transport);
      ctx.harnessMcp.env = harnessEnv(s);
      // the session keeps its chosen mode; the UI shows what the CLI really got (e.g. auto -> auto-edit)
      s.effectiveApprovalMode = launcher.effectiveMode?.(ctx) ?? (ctx.session.approvalMode || agentCfg.approvalMode || null);
      // «Как запущен агент»: what this turn really ran with, on its user message
      const runInfo = {
        cliMode: s.effectiveApprovalMode, sandbox: ctx.agentCfg.autoSandbox || null, allowedTools: launcher.allowed?.(ctx) ?? [],
        model: ctx.session.model || null, transport: agentCfg.transport || 'headless', includeDirs: s.includeDirs || [],
      };
      const carrier = userMsgs.at(-1) || store.messages(s.id).findLast((m) => m.kind === 'user');
      if (carrier) updateMessage(s, Object.assign(carrier, { runInfo }));
      fs.mkdirSync(registryDir(s.id), { recursive: true });
      trimRunDir(s.id, r.turn);
      const launchQueuedAt = performance.now();
      if (isAcp) {
        preparingRunSettings = !!launcher.settingsChanged;
        if (s.warm && (r.mcpRevision !== acpRevision || launcher.settingsChanged?.(ctx))) {
          acp.retireForSettings(s.id);
          beginMcpAttempt(s, agentCfg.transport);
          ctx.harnessMcp.env = harnessEnv(s);
        }
        preparingRunSettings = false;
        r.mcpRevision = acpRevision;
        if (launcher.settingsChanged) await acp.waitForRetired(s.id);
      }
      const startup = { warm: agentCfg.transport === 'acp' && !!s.warm };
      if (!(agentCfg.transport === 'acp' && s.warm)) await spawnSlot(s.agent, r, s); // a warm ACP process starts nothing
      if (s.sddImplementationOwner && !s.sddImplementationStarted) await hooks.beforeProviderStart?.(s);
      const confirmContext = () => {
        methodContext?.confirm?.();
        if (documentation && s.sddProcedurePending) {
          delete s.sddProcedurePending;
          store.save();
        }
      };
      if (r.stopRequested || closed) throw Object.assign(new Error('stopped before start'), { beforeStart: true }); // stopped while waiting for its slot
      startup.queueMs = Math.round(performance.now() - launchQueuedAt);
      preparingRunSettings = !!launcher.settingsChanged;
      launcher.prepare(ctx);
      preparingRunSettings = false;
      const startedAt = performance.now();
      if (!startup.warm) {
        r.procAt = Date.now();
        r.mcpAt = 0;
        r.mcpWarnedFor = null;
        harnessLink(s, 'unverifiable', 'starting');
      }
      r.registryTimer = setInterval(() => pollRegistry(s), REGISTRY_POLL_MS);
      const env = sessionEnv({ ...ctx, config, exe }, launcher);
      if (s.gitCandidate) {
        git.clearGitLocation(env);
        Object.assign(env, { GIT_DIR: path.join(s.cwd, '.git'), GIT_WORK_TREE: s.cwd,
          GIT_INDEX_FILE: path.join(s.cwd, '.git', 'index'), GIT_ALLOW_PROTOCOL: '' });
      }
      r.connection = { key: connectionKey(exe, configuredAgent), transport: agentCfg.transport };
      const firstEventTimeoutMs = agentCfg.firstEventTimeoutMs || launcher.defaults.firstEventTimeoutMs || 30000;
      const onEvent = (ev) => {
        if (startup.firstEventMs === undefined) {
          startup.firstEventMs = Math.round(performance.now() - startedAt);
          if (config.session?.startupTiming) console.info('[startup]', JSON.stringify({ agent: s.agent, ...startup }));
        }
        if (isAcp && ev.type === 'session') observeConnection(s, { state: 'observed', reason: null });
        applyEvent(s, ev);
      };
      if (agentCfg.transport === 'acp') {
        if (!launcher.acpArgs) throw new Error(`у лаунчера «${launcher.id}» нет режима ACP; укажите agents.${s.agent}.transport = "headless"`);
        if (launcher.mcpNames) acpMcpList(s, launcher.mcpNames(ctx));
        let sentScope;
        const compressionTarget = r.compressing ? s.externalSessionId : null;
        const interactive = !s.system && !s.virtual && !r.recoveringAcp && !r.compressing
          && items.some((item) => item.from === 'user') && !!launcher.acpFollowup
          && (turnSession.approvalMode || agentCfg.approvalMode) !== 'plan';
        handle = acp.turn({
          sid: s.id, agent: s.agent, keepAlive: () => !!s.bgShells?.length || !!r.bgHosts?.size || liveBackgrounds(s.id).length > 0,
          launcher, ctx, command: exe, cwd: s.cwd, env, logFile: turnFiles(s, r.turn).logFile, roots: [s.cwd, ...(s.includeDirs || []), attachmentsDir(s.id)],
          idleMs: (agentCfg.acpIdleMin ?? agentCfg.acpIdleTimeoutMin ?? 30) * 60000, fullAccess: fullAccess(turnSession), clientFs: !!agentCfg.acpClientFs,
          expectedReload: s.acpEvicted?.sessionId === s.externalSessionId ? s.acpEvicted : undefined,
          providerKey: r.connection.key,
          externalSessionId: s.externalSessionId, prompt, initTimeoutMs: firstEventTimeoutMs, readOnly: planning() || recoveryReadOnly || !!r.recoveringAcp,
          policy: JSON.stringify([turnSession.approvalMode || agentCfg.approvalMode, turnSession.allowedTools, turnSession.grantsOnce, turnSession.includeDirs, !!r.recoveringAcp]),
          onEvent, startup,
          observeModels: catalog && (source => catalog.observe(s.agent, source)),
          knownModels: catalog && (() => catalog.known(s.agent)),
          defaultModel: catalog && (() => catalog.current(s.agent)),
          onPromptActivity: () => { steerState('cli_activity'); confirmContext(); },
          ...(interactive ? { onFollowup: ({ sessionId, promptId, text }) => {
            if (find(s.id) !== s || r.turn !== deliveryTurn || r.stopRequested || sessionId !== s.externalSessionId
              || !sentScope || followupScope(s) !== sentScope) return;
            r.followup = { turn: deliveryTurn, promptId, text, scope: sentScope };
            if (!r.running) publishSession(s);
          } } : {}),
          beforePrompt: (providerId) => {
            if (compressionTarget && providerId !== compressionTarget) throw new Error('Исходный контекст недоступен для сжатия');
            const attempt = db.acpInFlight?.[s.id];
            if (r.stopRequested || attempt?.turn !== deliveryTurn) throw Object.assign(new Error('stopped before prompt'), { stopped: true });
            attempt.stage = 'dispatching';
            if (interactive) sentScope = followupScope(s);
            if (r.recoveringAcp) s.acpRecovery.stage = 'dispatching';
            store.commitDb();
          },
          // its CLI session would not load: the new one gets the harness's rules and what this chat was about
          recap: r.compressing ? undefined : () => [hooks.preamble(s), recapText(store.messages(s.id), r.turn)].filter(Boolean).join('\n\n'),
        });
      } else {
        if (trackedHeadless) {
          store.commitTranscript(s.id);
          db.headlessInFlight[s.id].stage = 'dispatching';
          store.commitDb();
        } else if (items.some((item) => item.questionWake)) store.commitDb();
        handle = runTurn({
          launcher,
          ctx,
          command: exe,
          cwd: s.cwd,
          env,
          firstEventTimeoutMs,
          authTimeoutMs: agentCfg.authTimeoutMs || 600000,
          ...turnFiles(s, r.turn),
          turn: r.turn,
          onEvent: (ev) => {
            if (['text', 'thought', 'tool_call'].includes(ev.type) || ev.type === 'result' && !ev.isError) confirmContext();
            if (['text', 'thought', 'tool_call', 'result'].includes(ev.type)) steerState('cli_activity');
            onEvent(ev);
          },
          onOffset: (off) => saveOffset(s, off),
        });
      }
      r.handle = handle;
      if (r.stopRequested) handle.stop();
      s.pid = handle.pid;
      s.pidStartedAt = handle.startedAt; // identity check before a re-attach after a restart
      s.turnOffset = 0;
      s.phase = 'starting'; // spawned, no output yet (GigaCode may need a minute to start its MCP servers)
      emit(s);
      if (agentCfg.transport !== 'acp') store.flush();
      peekStart(s, r, agentCfg.transport === 'acp' ? path.join(runDir(s.id), 'acp.err.txt') : turnFiles(s, r.turn).errFile);
      res = await handle.done;
      if (!res.stopped && !r.stopRequested && (res.error || res.timedOut || res.authTimedOut || !res.eventCount && !res.sawResult)) {
        observeConnection(s, { state: 'error', reason: res.credentials ? 'managed-credentials' : res.timedOut || res.authTimedOut ? 'timeout' : 'turn' });
      }
    } catch (e) {
      const settingsBusy = preparingRunSettings && /^(?:EPERM|EBUSY|EAGAIN)$/.test(e.code ?? '') &&
        (e.syscall === 'rename' || e.code === 'EBUSY');
      res = e.beforeStart ? { stopped: true, stderrTail: '', eventCount: 0 }
        : { error: preparingRunSettings ? `Подготовка настроек запуска (settings.json): ${settingsBusy ? 'временная блокировка' : e.code || 'ошибка записи'}` : e.message,
          action: e.action, settingsBusy, startTransportFailure: e.startTransportFailure };
    } finally {
      releaseConnection?.();
      methodContext?.release?.();
    }
    r.releaseSlot?.();
    clearInterval(r.peek);
    if ((r.compressing || trackedHeadless) && (res.detached || (closed && !handle && !r.stopRequested))) return;
    if (r.compressing && !res.stopped && !r.stopRequested) {
      if (r.compressionError) {
        res.error = r.compressionError;
        r.compressionError = null;
      }
      else if (!res.error && (!res.sawResult || (isAcp && res.stopReason !== 'end_turn'))) {
        res.error = 'Агент не подтвердил завершение сжатия контекста';
      }
      if (!res.sawResult && res.promptSent && !res.promptFailure) res.sideEffectPossible = true;
    }
    const configForAgent = config.agents[s.agent];
    const promptFailure = res.promptFailure;
    const quotaMessage = [promptFailure?.message, promptFailure?.details].filter(Boolean).join(' ');
    const rejectedQuota = isAcp && res.promptSent && !res.promptActivity && !res.sideEffectPossible &&
      promptFailure?.method === 'session/prompt' && promptFailure.sessionId === res.sessionId &&
      (promptFailure.httpStatus === 429 || promptFailure.code === 429) &&
      /(?:model.{0,48}(?:quota|limit)|(?:quota|limit).{0,32}(?:for (?:the )?model|of (?:the )?model))/iu.test(quotaMessage) &&
      !/\b(?:account|organization|workspace|tenant|global)\b/iu.test(quotaMessage);
    if (isAcp && res.promptSent && !res.sawResult && !res.stopped) {
      if (!res.promptFailure) res.sideEffectPossible = true;
      if (res.promptFailure && !rejectedQuota && !res.promptActivity && !acpRecoveryReason(res) && !acpFailureDisposition(res) &&
          !hookTimedOut(res) && !CONTEXT_OVERFLOW.test(`${res.promptFailure.message ?? ''}\n${res.promptFailure.details ?? ''}`) &&
          !modelRejectedAtLaunch(configForAgent, `${res.error || ''}\n${res.stderrTail || ''}`)) {
        res.sideEffectPossible = true;
      }
    }
    const rejectedAtLaunch = !isAcp && handle && attemptedModel && !res.eventCount && !res.priorOutput && !res.sawResult
      && !res.stopped && !r.stopRequested && modelRejectedAtLaunch(configForAgent, res.stderrTail);
    const rememberRejectedModel = (model) => {
      const batch = items[0].modelRetryBatch ?? items[0].id;
      for (const item of items) {
        item.modelRetryBatch = batch;
        item.modelTried = [...new Set([...(item.modelTried || []), model])];
      }
    };
    if (rejectedAtLaunch) {
      const attempted = attemptedModel;
      if (attempted.choices && attempted.model && !r.compressing) rememberRejectedModel(attempted.model);
      const discovery = configForAgent.modelsDiscovery?.prompt && catalog?.discover(s.agent).catch(() => {});
      const tried = [...items.flatMap(item => item.modelTried || []), attempted.model].filter(Boolean);
      let next = !r.compressing && attempted.choices?.length && modelSelection(s, configForAgent, tried).model;
      if (!next && discovery && !r.compressing && attempted.choices?.some(id => !tried.some(model => catalogueHit([id], model)))) {
        let timer;
        try { await Promise.race([discovery, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]); }
        finally { clearTimeout(timer); }
        next = modelSelection(s, configForAgent, tried).model;
      }
      if (!closed && !r.stopRequested && next) {
        s.queue.unshift(...items.filter(item => !deliveryCancelled(s.id, item)).map(item => ({ ...item, recorded: true })));
        s.queued = s.queue.length;
        addMessage(s, { kind: 'system', text: `CLI отклонил ${attempted.model} до начала хода. Следующая разрешённая модель: ${next}.` });
        res.code = 0;
        res.error = null;
        res.priorOutput = true;
        res.stderrTail = '';
      } else if (attempted.required || !attempted.model || items.some(item => item.modelRetried) || r.compressing || r.stopRequested || closed) {
        res.action = 'pick-model';
        res.error = attempted.model ? modelUnavailable(s, attempted.model) : 'GigaCode отклонил модель по умолчанию. Выберите доступную модель.';
      } else {
        // The CLI rejected --model before emitting activity. Replay this batch once without that model.
        s.rejectedLaunchModel = attempted.model.toLowerCase();
        s.queue.unshift(...items.filter(item => !deliveryCancelled(s.id, item)).map(item => ({ ...item, recorded: true, modelRetried: true })));
        s.queued = s.queue.length;
        addMessage(s, { kind: 'system', text: `Модель «${attempted.model}» снята с запуска. Повторяю ход с доступной моделью.` });
        res.code = 0;
        res.error = null;
        res.priorOutput = true;
        res.stderrTail = '';
      }
    }
    const failureText = `${res.error || ''}\n${res.stderrTail || ''}`;
    const busy = !res.promptSent && !res.promptFailed && !res.promptActivity && !res.sideEffectPossible &&
      !res.eventCount && !res.priorOutput && !res.sawResult && failureText.match(START_BUSY)?.[0];
    const disposition = res.settingsBusy ? { kind: 'retryable' } : isAcp ? acpFailureDisposition(res) : null;
    res.permanentFailure = disposition && disposition.kind !== 'retryable' ? disposition.kind : null;
    if (res.permanentFailure === 'authorization') res.error = `Требуется вход в CLI. ${res.error || ''}`.trim();
    if (res.permanentFailure === 'permission') res.error = `Проверка полномочий отклонена. ${res.error || ''}`.trim();
    if (res.permanentFailure === 'invalid' && !acpRecoveryReason(res)) res.error = `Запрос отклонён. Исправьте его перед новым запуском. ${res.error || ''}`.trim();
    const startupSignature = failureText.match(SANDBOX_START_FAILURE)?.[0];
    if (r.sandboxAbort && !r.stopRequested && !res.detached) res.stopped = false;
    const sandboxFailure = r.turnSandbox && !res.stopped && !r.stopRequested && !res.detached &&
      (r.sandboxAbort || res.error || !res.sawResult)
      && (startupSignature || r.sandboxOperationFailure || failureText.match(SANDBOX_OPERATION_FAILURE)?.[0]);
    const sandboxBeforeSend = !!sandboxFailure && (isAcp ? !res.promptSent :
      !!startupSignature && !r.sandboxOperationFailure && !res.eventCount && !res.priorOutput && !res.sawResult);
    if (sandboxFailure) {
      const phase = sandboxBeforeSend ? 'startup' : 'operation';
      const first = recordSandboxFailure(s, phase, sandboxFailure);
      res.sandboxFailure = true;
      res.error = sandboxBeforeSend
        ? 'Песочница GigaCode не запустилась. Режим подтверждения и песочница сохранены. Отправьте очередь вручную после проверки.'
        : 'Ход не завершился после ошибки песочницы GigaCode. Режим подтверждения и песочница сохранены. Перед продолжением проверьте результат операции.';
      if (first) hooks.notify?.({ kind: 'error', sessionId: s.id, taskId: s.taskId, text: res.error });
      if (!r.recoveringAcp) {
        s.sandboxBlocked = true;
        s.sandboxFailure = phase;
      }
    }
    const delivered = res.sawResult && !res.error && !res.stopped && !failedMutation(r) && (!r.compressing || !r.stopRequested);
    if (!recoveryReadOnly && rejectedQuota && res.selectedModel && attemptedModel?.required && !closed && !r.stopRequested && !res.stopped && !r.compressing && !r.recoveringAcp) {
      rememberRejectedModel(res.selectedModel);
      const remaining = items.filter(item => !deliveryCancelled(s.id, item)).map(item => ({ ...item, recorded: true }));
      const next = remaining.length && attemptedModel.choices && modelSelection(s, configForAgent, remaining.flatMap(item => item.modelTried)).model;
      s.queue.unshift(...remaining);
      s.queued = s.queue.length;
      finishDelivery(s, items, deliveryTurn, 'queued');
      steerState('queued');
      r.requeued = true;
      const retry = acpFailureDisposition({ startFailure: promptFailure });
      s.startRetryNotBefore = retry?.retryAt ?? null;
      if (next) {
        s.startRetryAt = Math.max(Date.now() + 100, s.startRetryNotBefore ?? 0);
        addMessage(s, { kind: 'system', text: `Лимит модели ${res.selectedModel} исчерпан. Следующая разрешённая модель: ${next}.` });
        finishTurn(s, { ...res, code: 0, error: null, permanentFailure: null, priorOutput: true });
        armStartRetry(s);
      } else {
        s.modelBlocked = true;
        s.modelBlockedBeforePrompt = true;
        finishTurn(s, { ...res, action: 'pick-model', permanentFailure: 'model', error: 'Доступные резервные модели этого уровня исчерпаны.' });
      }
      return;
    }
    const overflowRefused = promptFailure && !res.promptActivity && !res.sideEffectPossible &&
      CONTEXT_OVERFLOW.test(`${promptFailure.message ?? ''}\n${promptFailure.details ?? ''}`);
    // A terminal ACP response confirms delivery independently of turn success.
    const acknowledged = isAcp && !res.stopped && !sandboxFailure && !failedMutation(r) && (res.sawResult || overflowRefused);
    const unsent = isAcp ? !res.promptSent : !handle || rejectedAtLaunch || sandboxBeforeSend || !!busy;
    if (isAcp && res.promptSent && !res.stopped && modelRejectedAtLaunch(configForAgent, `${res.error || ''}\n${res.stderrTail || ''}`)) {
      res.action = 'pick-model';
      if (configForAgent.modelsDiscovery?.prompt) catalog?.discover(s.agent).catch(() => {});
    }
    if (res.action === 'pick-model') {
      s.modelBlocked = true;
      s.modelBlockedBeforePrompt = unsent && !res.sideEffectPossible && !res.promptActivity;
    }
    const retryableInput = item => !item.recoveryReadOnly && (!r.compressing || item.from === 'user') && !deliveryCancelled(s.id, item);
    const state = delivered || acknowledged ? 'completed' : unsent
      ? (r.compressing && !(sandboxBeforeSend && items.some(retryableInput)) ? 'cancelled' : 'queued')
      : 'unknown_delivery';
    if (r.compressing) {
      s.compression.state = res.stopped || r.stopRequested ? 'stopped' : delivered ? 'completed' : 'failed';
    }
    finishDelivery(s, items, deliveryTurn, state);
    steerState(state);
    if (!closed && unsent && (r.stopRequested || res.stopped) && !r.recoveringAcp && !r.compressing) {
      const remaining = items.filter((item) => (r.cancelPrepared || item.clientMessageId) && !deliveryCancelled(s.id, item) && !s.queue.some((queued) => queued.id === item.id));
      s.queue.unshift(...remaining.map((item) => ({ ...item, recorded: true })));
      s.queued = s.queue.length;
    }
    if (closed && !handle) {
      // A shutdown before launch retains unsent input. An explicit Stop still takes precedence.
      const queuedIds = new Set(s.queue.map((item) => item.id));
      const stopped = r.stopRequested || s.stopping || s.status === 'stopped';
      s.queue.unshift(...items.filter((item) => !queuedIds.has(item.id) && !deliveryCancelled(s.id, item)).map((item) => ({ ...item, recorded: true })));
      Object.assign(r, { running: false, handle: null });
      Object.assign(s, { status: stopped ? 'stopped' : 'idle', stopping: false, phase: null, startWait: 0, queued: s.queue.length });
      return;
    }
    if (s.startWait) s.startWait = 0;
    if (s.startNote) s.startNote = null;
    if (sandboxFailure && !r.recoveringAcp) {
      if (sandboxBeforeSend) {
        s.queue.unshift(...items.filter(retryableInput).map(item => ({ ...item, recorded: true })));
        s.queued = s.queue.length;
      }
      finishTurn(s, res);
      return;
    }
    if (r.compressing && !delivered && !acpRecoveryReason(res)) {
      if (!res.stopped && !r.stopRequested) res.error = `${res.error || 'Сжатие не завершилось'}. Очередь сохранена и ждёт вашего решения.`;
      finishTurn(s, res);
      return;
    }
    if (find(s.id) && (acpRecoveryReason(res) || r.recoveringAcp)) {
      if (acpRecoveryReason(res) || !res.sawResult || res.error || res.stopped || r.stopRequested) {
        failAcpRecovery(s, r, res);
        return;
      }
      r.recoveringAcp = false;
      const { attemptId, reason, at } = s.acpRecovery;
      s.lastRecovery = { attemptId, reason, startedAt: at, verifiedAt: Date.now(), providerId: s.externalSessionId };
      s.acpRecovery = null;
      try { mergePendingContinuity(s); } catch (e) { console.error('[sessions] continuity merge:', e.message); }
    }
    // every way a start fails counts toward one streak: past START_STREAK_MAX nothing retries by itself any more
    // (the busy, start and revive retries each had their own count, and together they looked like an endless restart)
    const failedStart = !res.eventCount && !res.sawResult && !res.priorOutput && !r.stopRequested && !res.detached && (!!res.error || res.timedOut || (res.code != null && res.code !== 0));
    if (res.authTimedOut || res.permanentFailure === 'authorization') s.lastStartFailure = 'authorization';
    else if (failedStart) s.lastStartFailure = res.timedOut ? 'timeout' : 'process';
    else if (res.sawResult && !res.error) s.lastStartFailure = null;
    s.startFailStreak = failedStart ? (s.startFailStreak || 0) + 1 : res.eventCount ? 0 : s.startFailStreak || 0;
    const giveUp = s.startFailStreak >= START_STREAK_MAX;
    const retryDelays = busy || res.settingsBusy ? BUSY_RETRY_SEC : START_RETRY_SEC;
    const retryCount = s.startRetryCount ?? 0;
    if (unsent && items.some(retryableInput) && !res.stopped && !r.stopRequested && !closed && !giveUp &&
        !res.permanentFailure && !res.action && !START_FATAL.test(failureText) &&
        (busy || disposition?.kind === 'retryable' || res.startFailure && hookTimedOut(res)) && retryCount < retryDelays.length) {
      const due = Math.max(Date.now() + retryDelays[retryCount] * 1000, disposition?.retryAt ?? 0);
      const itemsToRetry = items.filter(retryableInput);
      s.queue.unshift(...itemsToRetry.map((item) => ({ ...item, recorded: true })));
      Object.assign(s, { startRetryAt: due, startRetryNotBefore: disposition?.retryAt ?? null,
        startRetryCount: retryCount + 1, queued: s.queue.length,
        startRetryReason: res.settingsBusy ? 'settings_busy' : null,
        startRetryLimit: retryDelays.length + 1 });
      if (!busy) {
        r.requeued = true;
        res.error = `${res.error || 'Временная ошибка подключения до отправки запроса'}\nПовторю запуск сам через ${Math.ceil((due - Date.now()) / 1000)} с (попытка ${retryCount + 2} из ${retryDelays.length + 1}).`;
        finishTurn(s, res);
        armStartRetry(s);
        return;
      }
      clearInterval(r.registryTimer);
      Object.assign(r, { running: false, handle: null });
      Object.assign(s, { status: 'idle', pid: null, pidStartedAt: null, phase: null, turnOffset: null });
      revokeMcpAttempt(s, r);
      addMessage(s, { kind: 'system', text: `Агент был занят другим запуском (${busy}) — повторяю через ${Math.ceil((due - Date.now()) / 1000)} с (попытка ${retryCount + 1} из ${retryDelays.length + 1})` });
      emit(s);
      store.flush();
      armStartRetry(s);
      return;
    }
    if (busy && !res.stopped && !r.stopRequested) res.error ||= `Повтор запуска остановлен: ${busy}.`;
    if (res.error && (unsent || !isAcp && !res.eventCount && !handle?.pid) && !res.sawResult && !r.stopRequested && find(s.id)) {
      // the process never started (spawn error, config, unknown model): the messages wait in the queue, not lost
      s.queue.unshift(...items.filter(retryableInput).map((it) => ({ ...it, recorded: true })));
      s.queued = s.queue.length;
      r.requeued = true;
      // The backend refuses the prompt before the process says anything: a start retry would send the same too-long
      // prompt again. It waits for a person instead — «Сжать контекст» in the ring is the way out.
      const overflowStart = CONTEXT_OVERFLOW.test(`${res.error}\n${res.stderrTail || ''}`);
      if (s.startBlocked !== 'reconciliation' && !overflowStart && res.action !== 'pick-model') s.startBlocked = res.permanentFailure ?? 'manual';
      if (overflowStart) {
        if (!compressionCommand(s) || r.compressing || s.overflowCompacted) {
          res.error += `\nКонтекст сессии больше окна модели — сам повторять не буду: из того же запроса выйдет та же ошибка. Нажмите «Сжать контекст» на кольце контекста (${launchers[s.launcherId]?.defaults?.compressCommand ?? '/compress'}), затем «Повторить».`;
          hooks.notify?.({ kind: 'escalation', sessionId: s.id, taskId: s.taskId ?? null, text: `${s.title}: контекст больше окна модели — нужна компакция`, actions: ['retry', 'open'] });
        }
      } else if (giveUp) {
        const why = String(res.error).split('\n')[0].slice(0, 200);
        res.error += `\nАгент не стартует ${times(s.startFailStreak)} подряд — больше сам не повторяю, чтобы не крутить перезапуски. «Повторить» запустит снова; сообщений в очереди: ${s.queue.length}.`;
        hooks.notify?.({ kind: 'escalation', sessionId: s.id, taskId: s.taskId ?? null, text: `${s.title}: агент не стартует ${times(s.startFailStreak)} подряд — ${why}`, actions: ['retry', 'open'] });
      } else {
        if (BROKEN_INSTALL.test(`${res.error}\n${res.stderrTail || ''}`)) res.error += '\nGigaCode на этой машине установлен не полностью: его лаунчер не находит свой node или файлы CLI (так бывает во время или после неудачного обновления, или когда харнесс запускает старую копию: путь в agents.gigacode.command). Сам больше не повторяю. Проверьте `gigacode --version` и `where gigacode` в терминале; когда GigaCode заработает, нажмите «Повторить».';
        res.error += res.action === 'pick-model'
          ? `\nСообщений в очереди: ${s.queue.length} — выберите модель или обновите каталог и отправьте очередь.`
          : `\nСообщений в очереди: ${s.queue.length} — уйдут со следующим сообщением или после смены модели.`;
      }
    }
    if (res.eventCount && (!isAcp || !unsent)) {
      s.startRetryCount = 0; // it started: the next collision gets its retries again
      s.startRetryReason = null;
      s.startRetryLimit = null;
      r.startFails = 0;
    }
    if (res.sawResult && !res.error) r.hookRetried = false; // a good turn: the next hook timeout gets its retry again
    if (!res.detached) finishTurn(s, res);
  }

  /** The model's context size: the model the CLI reported runs the chat; else, before the first word from the agent,
   *  the one it starts on (the chat's choice or the configured default). */
  function contextModel(s) { return s.cliModel ?? s.model ?? catalog?.running(s.agent, null) ?? null; }
  function contextWindow(s) {
    const model = contextModel(s);
    if (!model) return null;
    const models = catalog?.merged(s.agent) ?? [];
    const ids = models.filter(e => e.available === true).map(e => e.id);
    const actual = catalogueHit(ids, model) || model;
    const match = catalogueHit(models.filter(e => e.available !== false).map(e => e.id), actual);
    const listed = models.find(e => e.id === match);
    const window = listed?.contextWindow ?? catalog?.fallbackWindow(s.agent);
    return window ? { ...window, model: listed?.id ?? model } : null;
  }
  function compatibleContextLimit(window) {
    return window && !window.stale && (window.precision === 'exact' || window.source === 'configured') ? window.limit : null;
  }
  function contextLimit(s) { return compatibleContextLimit(contextWindow(s)); }
  function matchingContextUsage(s) {
    return !!s.cliModel && s.context?.model === s.cliModel && !!s.context.profile && s.context.profile === catalog?.windowProfile(s.agent);
  }

  function contextReportScope(s, model, profile) {
    const actor = config.agents[s.agent];
    return {
      identity: JSON.stringify([model, profile]),
      state: JSON.stringify([followupScope(s), s.turnCount, s.context?.at, s.status, s.compression?.turn, s.compression?.state,
        s.mcpStatus, s.mcpInclude, s.providerTools, s.allowedTools, s.grantsOnce, s.includeDirs, s.readOnly,
        s.investigationOnly, s.workflow?.intent, s.role, s.acpRecovery?.state, s.interrupted?.reason,
        actor?.mcpExclude, actor?.settings?.tools, actor?.settings?.mcpServers, config.agentMcpServers,
        db.prefs?.allowedToolsByWorkspace?.[s.workspaceId], actor?.contextCommand]),
    };
  }

  function cachedContextReport(s, detail) {
    const records = contextReports.get(s.id);
    if (!records) return { cached: null, stale: false };
    const scope = contextReportScope(s, contextModel(s), catalog?.windowProfile(s.agent));
    const candidates = detail === undefined ? [...records.values()] : [records.get(detail)];
    const sameModel = candidates.filter(item => item?.identity === scope.identity);
    const cached = sameModel.filter(item => item.state === scope.state).sort((a, b) => b.at - a.at)[0] ?? null;
    return { cached, stale: !!sameModel.length && (!cached || Date.now() - cached.at >= contextReportMaxAge) };
  }

  function nativePolicyKey(s) {
    const profile = s.cliModel && catalog?.windowProfile(s.agent);
    return profile ? JSON.stringify([s.cliModel.toLowerCase(), profile]) : null;
  }

  function nativeContextPolicy(s) {
    const key = nativePolicyKey(s);
    return key ? db.agentMeta[s.agent]?.nativeContextPolicies?.[key] ?? null : null;
  }

  function rememberNativeContextPolicy(s, report) {
    const { effective, reserve, thresholds, nativeAuto, nativeAutoReported, displays, policyPrecision } = report;
    if (effective == null && !nativeAutoReported && !Object.values(thresholds).some(value => value != null)) return;
    const key = nativePolicyKey(s);
    if (!key) return;
    const actor = db.agentMeta[s.agent] ??= {};
    const policies = new Map(Object.entries(actor.nativeContextPolicies ?? {}));
    const previous = policies.get(key);
    const effectiveChanged = effective != null && previous?.effective != null && effective !== previous.effective;
    const next = {
      effective: effective ?? previous?.effective ?? null,
      reserve: reserve ?? (effectiveChanged ? null : previous?.reserve) ?? null,
      thresholds: {
        warn: thresholds.warn ?? (effectiveChanged ? null : previous?.thresholds?.warn) ?? null,
        auto: thresholds.auto ?? (effectiveChanged || nativeAutoReported ? null : previous?.thresholds?.auto) ?? null,
        hard: thresholds.hard ?? (effectiveChanged ? null : previous?.thresholds?.hard) ?? null,
      },
      nativeAuto: nativeAutoReported ? nativeAuto : previous?.nativeAuto ?? null,
      displays: { ...(effectiveChanged ? {} : previous?.displays), ...displays },
      policyScope: 'active', policyAt: Date.now(), policyStale: false, policyPrecision: policyPrecision ?? previous?.policyPrecision ?? null,
    };
    for (const [field, value] of Object.entries({ effective: next.effective, reserve: next.reserve, ...next.thresholds })) {
      if (value == null || !displays[field] && value !== (previous?.thresholds?.[field] ?? previous?.[field])) delete next.displays[field];
    }
    policies.delete(key);
    policies.set(key, next);
    actor.nativeContextPolicies = Object.fromEntries([...policies].slice(-64));
    store.save();
  }

  function contextPolicy(s, snapshot = cachedContextReport(s)) {
    const native = nativeContextPolicy(s);
    const report = !snapshot.stale ? snapshot.cached?.report : null;
    if (native) return { ...native, tier: snapshot.cached?.source === 'cli-session' ? report?.tier ?? null : null };
    if (!report) return {};
    const { effective, reserve, thresholds, tier, policyPrecision, nativeAuto, displays } = report;
    return { effective, reserve, thresholds, tier, policyScope: 'estimate', policyAt: snapshot.cached.at,
      policyPrecision, policyStale: false, nativeAuto, displays };
  }

  function sessionContextGauge(s, policy = contextPolicy(s), snapshot = cachedContextReport(s)) {
    const report = !snapshot.stale ? snapshot.cached?.report : null;
    const active = snapshot.cached?.source === 'cli-session' && report && !report.startup;
    const used = matchingContextUsage(s) ? s.context.tokens : active ? report.used : null;
    const estimatedUsed = !active && report ? contextBreakdown(report, null).estimatedUsed : null;
    return contextGauge({ used, estimatedUsed, policy });
  }

  function contextReport(s, detail) {
    const model = contextModel(s);
    const window = contextWindow(s);
    const live = matchingContextUsage(s) ? s.context : null;
    const { cached, stale } = cachedContextReport(s, detail);
    const report = cached?.report;
    const active = cached?.source === 'cli-session' && !report.startup;
    const snapshot = cachedContextReport(s);
    const policy = contextPolicy(s, snapshot);
    const breakdown = report ? contextBreakdown(report, live?.tokens ?? (active ? report.used : null))
      : { limit: window?.limit ?? null, used: live?.tokens ?? null, free: null, estimatedUsed: null, estimatedFree: null, items: [], partial: true, unaccounted: null };
    if (active) Object.assign(breakdown, { estimatedUsed: null, estimatedFree: null, free: report.effective != null ? report.free : null });
    return {
      model, detail, source: cached?.source ?? (window ? 'catalogue' : null),
      at: cached?.at ?? window?.at ?? null, stale: !!stale || !cached && !!window?.stale,
      scope: active ? 'active' : report ? 'estimate' : 'unknown', precision: report?.precision ?? window?.precision ?? null,
      nominal: report ? report.nominal : window?.limit ?? null, effective: report?.effective ?? policy.effective ?? null,
      nominalPrecision: report?.nominalPrecision ?? window?.precision ?? null, policyPrecision: report?.policyPrecision ?? policy.policyPrecision ?? null,
      reserve: report?.reserve ?? policy.reserve ?? null, thresholds: report?.thresholds ?? policy.thresholds ?? { warn: null, auto: null, hard: null },
      displays: report?.displays ?? policy.displays ?? {},
      gauge: sessionContextGauge(s, policy, snapshot),
      tier: report?.tier ?? null, usageAt: live?.at ?? (active && report.used != null ? cached.at : null),
      ...breakdown,
    };
  }

  function rememberContextReport(s, detail, scope, report, source) {
    const records = contextReports.get(s.id) ?? new Map();
    records.set(detail, { ...scope, at: Date.now(), report, source });
    contextReports.delete(s.id);
    contextReports.set(s.id, records);
    while (contextReports.size > 128) contextReports.delete(contextReports.keys().next().value);
  }

  function captureNativeContext(s, r, res) {
    const command = config.agents[s.agent]?.contextCommand ?? launchers[s.launcherId]?.defaults.contextCommand;
    const item = r.lastItems?.length === 1 && r.lastItems[0];
    const text = item?.text?.trim();
    if (!command || item?.from !== 'user' || text !== command && text !== `${command} detail` ||
        !s.cliModel || r.compressing || r.recoveringAcp || res.error || res.stopped || !res.sawResult ||
        s.context?.turn === r.turn || r.cur?.tools?.size) return;
    const textOutput = r.cur?.assistant?.text ?? store.messages(s.id).findLast(m => m.kind === 'assistant' && m.turn === r.turn)?.text;
    const report = parseContextUsage(textOutput);
    if (report?.model?.toLowerCase() !== s.cliModel.toLowerCase()) return;
    const profile = catalog?.windowProfile(s.agent);
    const detail = text === `${command} detail`;
    rememberContextReport(s, detail, contextReportScope(s, s.cliModel, profile), report, 'cli-session');
    if (command === '/context') rememberNativeContextPolicy(s, report);
    if (report.nominal) catalog?.rememberWindow(s.agent, s.cliModel, {
      limit: report.nominal, precision: report.nominalPrecision, detail,
      effective: report.effective, reserve: report.reserve, thresholds: report.thresholds, tier: report.tier, policyPrecision: report.policyPrecision,
    }, profile);
  }

  async function measureContext(s, { refresh = false, detail = false } = {}) {
    if (s.kind !== 'chat' || s.virtual) fail(400, 'Окно контекста доступно только для обычного чата');
    if (!refresh) return contextReport(s, detail);
    const agentCfg = config.agents[s.agent];
    if (!agentCfg) fail(404, `агент ${s.agent} не найден`);
    const command = agentCfg.contextCommand ?? launchers[agentCfg.launcher]?.defaults.contextCommand;
    if (!command) fail(400, `у агента ${s.agent} нет команды разбивки контекста`);
    const r = runtime(s.id);
    if (r.running || r.closedEarly || s.turnClosing || s.stopping || s.waitingFor || s.acpRecovery || s.queue?.length || s.bgShells?.length ||
        liveBackgrounds(s.id).length || db.sessions.some(chat => chat.agent === s.agent && rt.get(chat.id)?.running))
      fail(409, 'Дождитесь завершения активного хода');
    const model = contextModel(s);
    if (!model) fail(409, 'CLI ещё не подтвердил модель чата');
    const profile = catalog?.windowProfile(s.agent, true);
    const ids = catalog?.known(s.agent);
    const actual = ids?.size ? catalogueHit(ids, model) : s.cliModel;
    if (!actual) fail(409, 'Модель не определена однозначно в каталоге');
    const prompt = detail ? `${command.trim()} detail` : command;
    const capability = JSON.stringify([profile, db.agentMeta[s.agent]?.version ?? null, prompt]);
    const unavailable = 'Headless-команда подтверждает выполнение, но не возвращает чисел. Разбивку можно получить командой /context detail в CLI.';
    if (db.contextProbeUnsupported?.[capability] > Date.now()) fail(502, unavailable);
    const scope = contextReportScope(s, model, profile);
    const key = JSON.stringify([s.id, scope.identity, scope.state, detail]);
    let active = contextProbes.get(s.agent);
    if (active && active.key !== key) fail(409, 'Замер для этого профиля уже выполняется');
    if (!active) {
      active = { key, waiters: new Set() };
      contextProbes.set(s.agent, active);
      active.task = (async () => {
        const output = await printPrompt(s, agentCfg, prompt, actual, active);
        const report = parseContextUsage(output);
        if (!report && /^Command executed successfully\.$/u.test(output.trim())) {
          const current = Object.entries(db.contextProbeUnsupported ?? {}).filter(([, until]) => until > Date.now());
          db.contextProbeUnsupported = Object.fromEntries([...current.slice(-127), [capability, Date.now() + 3600000]]);
          store.save();
          fail(502, unavailable);
        }
        if (!report?.model) fail(502, 'CLI не сообщил окно с именем модели');
        const observed = ids?.size ? catalogueHit(ids, report.model) : report.model;
        if (observed?.toLowerCase() !== actual.toLowerCase()) fail(409, 'CLI сообщил окно другой модели');
        const latest = contextReportScope(s, contextModel(s), catalog?.windowProfile(s.agent, true));
        if (find(s.id) !== s || latest.identity !== scope.identity || latest.state !== scope.state)
          fail(409, 'Модель, инструменты или контекст чата изменились во время замера');
        if (report.nominal && !catalog?.rememberWindow(s.agent, actual, {
          limit: report.nominal, precision: report.nominalPrecision, detail,
          effective: report.effective, reserve: report.reserve, thresholds: report.thresholds, tier: report.tier, policyPrecision: report.policyPrecision,
        }, profile)) fail(409, 'Профиль CLI изменился во время проверки окна');
        rememberContextReport(s, detail, scope, report, 'cli-helper');
        s.contextLimit = contextLimit(s);
        emit(s);
        return contextReport(s, detail);
      })().finally(() => {
        contextProbes.delete(s.agent);
        for (const id of active.waiters) {
          const waiting = find(id);
          if (waiting) startTurn(waiting);
        }
      });
    }
    return active.task;
  }

  /**
   * A one-shot `--print` run of the agent (server/context-usage.js): its stdout as text, no extra MCP servers and no
   * transcript — for questions like «/context» that answer without a conversation.
   */
  function printPrompt(s, agentCfg, prompt, model, probe) {
    const { launcher, exe } = resolveAgent(s.agent, s.launcherId);
    const root = path.join(store.dataDir, 'chats', 'probe');
    fs.mkdirSync(root, { recursive: true });
    const dir = fs.mkdtempSync(path.join(root, 'context-'));
    return new Promise((resolve, reject) => {
      const fake = { id: path.basename(dir), model, agent: s.agent, launcherId: s.launcherId, cwd: dir,
        approvalMode: 'default', investigationOnly: true, settingsPath: path.join(dir, 'settings.json') };
      const ctx = turnCtx(fake, agentCfg, prompt, { model, required: true, candidates: [model] });
      ctx.chatRecording = false;
      launcher.prepare(ctx);
      let out = '';
      let err = '';
      let failure = null;
      let result = '';
      const state = {}; // one turn's parse state: the normalized text events are the answer
      const child = spawn(exe.file, [...exe.args, ...launcher.buildArgs({ ...ctx, prompt })], spawnOptions({
        cwd: dir, env: { ...sessionEnv({ ...ctx, config, exe }, launcher), NO_BROWSER: 'true' },
      }, { group: true }));
      probe.cancel = () => {
        if (failure) return;
        failure = Object.assign(new Error('Замер прерван новым ходом'), { status: 409 });
        endChild(child, 100);
      };
      let buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let obj;
          try { obj = JSON.parse(line); } catch {
            if (out.length < 524288) out += line + '\n';
            continue;
          }
          for (const ev of launcher.parse(obj, state)) {
            if (ev.type === 'result' && typeof ev.text === 'string') result = ev.text;
            if (out.length < 524288 && (ev.type === 'text' || ev.type === 'raw') && typeof ev.text === 'string') out += ev.delta ? ev.text : `\n${ev.text}\n`;
          }
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => { err = (err + c).slice(-4000); });
      child.on('error', (e) => { failure ??= e; });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (failure) return reject(failure);
        if (code === 0) return resolve(out.trim() ? out : result);
        reject(Object.assign(new Error(`агент завершился с кодом ${code}${err.trim() ? `: ${err.trim().split('\n').slice(-3).join(' ')}` : ''}`), { status: 502 }));
      });
      const timer = setTimeout(() => {
        failure ??= Object.assign(new Error('агент не ответил о контексте вовремя'), { status: 504 });
        endChild(child);
      }, Math.max(60000, agentCfg.firstEventTimeoutMs || 0)).unref?.();
    }).finally(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 2 }).catch(() => {}));
  }

  /**
   * A long chat's run folder keeps the files of its last KEEP_TURNS turns (the transcript has the rest), and its
   * stderr.log at most its last LOG_KEEP bytes — every turn used to add files there for good.
   */
  /**
   * While the agent starts (no event yet): the last line it wrote to stderr since this start — «MCP server(s) failed to
   * start: …», «event loop stall» — shows what the start waits for (session.startNote), every 3 s.
   */
  function peekStart(s, r, file) {
    clearInterval(r.peek);
    let from = 0;
    try { from = fs.statSync(file).size; } catch {} // ACP appends every process to one file: only this start's part
    r.peek = setInterval(() => {
      if (!find(s.id) || s.phase !== 'starting') return clearInterval(r.peek);
      let text = '';
      try {
        const size = fs.statSync(file).size;
        if (size <= from) return;
        const fd = fs.openSync(file, 'r');
        const len = Math.min(size - from, 65536);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        fs.closeSync(fd);
        text = buf.toString('utf8');
      } catch { return; }
      const note = startupNote(text);
      const line = note && redactHistory(note);
      if (line && line !== s.startNote) {
        s.startNote = line;
        emit(s);
      }
    }, 3000);
    r.peek.unref?.();
  }

  function trimRunDir(sid, turn) {
    const dir = runDir(sid);
    try {
      for (const f of fs.readdirSync(dir)) {
        const n = Number(f.match(/^turn-(\d+)\./)?.[1]);
        if (n && n <= turn - KEEP_TURNS) fs.rmSync(path.join(dir, f), { force: true });
      }
      for (const name of ['stderr.log', 'acp.err.txt']) {
        const log = path.join(dir, name);
        if (fs.existsSync(log) && fs.statSync(log).size > LOG_MAX) fs.writeFileSync(log, readTail(log, LOG_KEEP));
      }
      // long prompts went through files (prompt-<turn>.md): only the recent turns may still be read by the CLI
      const prompts = path.join(dir, 'prompts');
      for (const f of fs.existsSync(prompts) ? fs.readdirSync(prompts) : []) {
        const n = Number(f.match(/^prompt-(\d+)\.md$/)?.[1]);
        if (n && n <= turn - KEEP_TURNS) fs.rmSync(path.join(prompts, f), { force: true });
      }
    } catch {} // best effort: a file the antivirus holds is trimmed next turn
  }
  const KEEP_TURNS = 10;
  const LOG_MAX = 5 * 1024 * 1024;
  const LOG_KEEP = 1024 * 1024;

  function turnFiles(s, n) {
    const dir = runDir(s.id);
    return { logFile: path.join(dir, 'stderr.log'), outFile: path.join(dir, `turn-${n}.out.ndjson`), errFile: path.join(dir, `turn-${n}.err.txt`) };
  }

  function saveOffset(s, off) {
    s.turnOffset = off;
    const r = runtime(s.id);
    // shortcut: a crash may re-read <= 2 s of events on re-attach; persist offsets elsewhere if that ever matters
    if (Date.now() - (r.offsetSavedAt || 0) < 2000) return;
    r.offsetSavedAt = Date.now();
    store.save(); // debounced; no WS frame for this
  }

  /**
   * Follows a turn that kept running while the harness was down (or drains the output of one that ended).
   * `ours` = the saved pid still is that process (pid + start time); otherwise only the file is read, the pid is
   * neither followed nor ever killed.
   */
  function reattach(s, ours) {
    const r = runtime(s.id);
    const launcher = launchers[s.launcherId];
    const outFile = latestTurnFile(s.id);
    if (!launcher || !outFile) {
      r.running = false;
      Object.assign(s, { status: 'idle', pid: null });
      markInterrupted(s);
      emit(s);
      startTurn(s);
      return null;
    }
    const n = Number(outFile.match(/turn-(\d+)\.out\.ndjson$/)[1]);
    r.turn = s.turnCount = Math.max(r.turn, n);
    const flight = db.headlessInFlight?.[s.id];
    if (flight?.turn === n) r.lastItems = flight.items;
    r.running = true;
    r.unadopted = !ours;
    r.mcpActive = ours;
    r.mcpLegacy = ours && !s.mcpLease;
    r.flags = { ...s.turnFlags }; // what orchestration already handled in this turn (e.g. worker_done)
    r.cur = { assistant: null, thought: null, raw: null, tools: new Map(), subTools: new Map(), gotText: false };
    for (const m of store.messages(s.id)) if (m.turn === r.turn && m.kind === 'tool' && m.tool) r.cur.tools.set(m.tool.id, m);
    const last = store.messages(s.id).at(-1);
    if (last?.kind === 'assistant' && last.turn === r.turn) {
      r.cur.assistant = last; // keep streaming into the same message
      r.cur.gotText = true;
    }
    if (ours) addMessage(s, { kind: 'system', text: 'переподключено после перезапуска' });
    s.phase = s.turnOffset ? 'streaming' : 'starting';
    emit(s);
    r.registryTimer = setInterval(() => pollRegistry(s), REGISTRY_POLL_MS);
    const handle = runTurn({
      launcher,
      ...turnFiles(s, n),
      turn: n,
      reattach: { pid: ours ? s.pid : null, offset: s.turnOffset || 0, startedAt: s.pidStartedAt ?? null },
      onEvent: (ev) => applyEvent(s, ev),
      onOffset: (off) => saveOffset(s, off),
    });
    r.handle = handle;
    if (r.stopRequested) handle.stop();
    return handle.done.then((res) => {
      if (res.detached) return;
      const currentFlight = db.headlessInFlight?.[s.id];
      if (currentFlight?.turn === n) {
        const completed = res.sawResult && !res.error && !res.stopped;
        finishDeliveryTranscript(s, currentFlight, completed ? 'completed' : 'unknown_delivery');
        if (!completed && !res.stopped && !ours && recoveringPlanChats.has(s.id)) markInterrupted(s, 'unknown_result');
      }
      finishTurn(s, res);
    });
  }

  function mergePendingContinuity(root) {
    for (const id of root.pendingContinuityIds || []) {
      const other = find(id);
      if (other && !runtime(other.id).running && !api.cliLive(other.id)) mergeLegacyChat(root, other, false);
    }
  }

  function mergeLegacyChat(root, other, adoptProvider) {
    if (root.id === other.id || other.continuityRootId || !samePath(root.cwd, other.cwd)) return;
    const list = store.messages(root.id);
    const offset = runtime(root.id).turn;
    const known = new Set(list.map((m) => m.id));
    const preserved = store.messages(other.id);
    for (const m of preserved) {
      if (!known.has(m.id)) {
        const question = m.kind === 'question' && m.question ? {
          ...m.question, ...(m.question.originSessionId === other.id ? { originSessionId: root.id } : {}),
        } : m.question;
        store.putMessage(root.id, {
          ...m, question, sessionId: root.id, turn: offset + (m.turn || 0),
          provenance: { sessionId: other.id, turn: m.turn },
        });
      }
    }
    store.commitTranscript(root.id, (a, b) => a.at - b.at || a.turn - b.turn || a.id.localeCompare(b.id));
    runtime(root.id).turn = root.turnCount = list.reduce((max, m) => Math.max(max, m.turn || 0), offset);
    const inherited = [...(root.providerAliases || []), ...(other.providerAliases || [])];
    if (adoptProvider && root.externalSessionId !== other.externalSessionId) {
      if (root.externalSessionId) inherited.push({ id: root.externalSessionId, retiredAt: Date.now(), turn: offset });
      revokeMcpAttempt(root);
      acp.drop(root.id);
      retireProvider(root);
      root.externalSessionId = other.externalSessionId;
      root.status = other.status;
      root.errorKind = null;
      root.interrupted = null;
      root.acpRecovery = null;
      root.lastRecovery = other.lastRecovery ?? root.lastRecovery;
    } else if (other.externalSessionId && other.externalSessionId !== root.externalSessionId) {
      inherited.push({ id: other.externalSessionId, retiredAt: Date.now(), turn: other.turnCount ?? 0 });
    }
    root.providerAliases = [...new Map(inherited.map((alias) => [alias.id, alias])).values()];
    revokeMcpAttempt(other);
    acp.drop(other.id);
    ignoreCli(other);
    other.continuityRootId = root.id;
    other.externalSessionId = null;
    other.startRetryAt = null;
    other.revive = null;
    for (const child of db.sessions.filter((s) => s.parentId === other.id)) child.parentId = root.id;
    for (const n of db.notifications.filter((n) => n.sessionId === other.id)) n.sessionId = root.id;
    for (const task of db.tasks.filter((t) => t.assigneeSessionId === other.id)) task.assigneeSessionId = root.id;
    const queued = new Set(root.queue.map((q) => q.id));
    if (adoptProvider) root.queue.push(...(other.queue || []).filter((q) => !queued.has(q.id)));
    root.queued = root.queue.length;
    root.lastActivityAt = Math.max(root.lastActivityAt || 0, other.lastActivityAt || 0);
    if (db.deliveryBySession?.[other.id]) Object.assign(deliveryRecords(root.id), db.deliveryBySession[other.id]);
    root.pendingContinuityIds = (root.pendingContinuityIds || []).filter((id) => id !== other.id);
    delete root.continuedTo;
    refreshWaiting(root);
    store.commitDb();
    emit(root);
    emit(other);
    for (const child of db.sessions.filter((s) => s.parentId === root.id)) emit(child);
  }

  function migrateLegacyContinuity() {
    for (const item of db.sessions) {
      const other = find(item.continuedTo);
      const root = find(continuityId(item.id));
      if (!root || !other || root.id === other.id || other.continuation?.sourceSessionId !== item.id || other.continuityRootId) continue;
      if (runtime(root.id).running || runtime(other.id).running || api.cliLive(other.id)) continue;
      const verified = !!other.externalSessionId && !other.acpRecovery && !other.interrupted &&
        ['idle', 'done'].includes(other.status) && store.messages(other.id).some((m) => m.kind === 'assistant' && !!m.text);
      if (verified) mergeLegacyChat(root, other, true);
      else if (sessionTransport(root) === 'acp') {
        root.pendingContinuityIds = [...new Set([...(root.pendingContinuityIds || []), other.id])];
        delete item.continuedTo;
        if (!root.acpRecovery) {
          retireProvider(root);
          root.acpRecovery = { state: 'required', reason: 'unknown_delivery', at: Date.now(), turn: root.turnCount, detail: null };
          root.status = 'error';
        }
        store.commitDb();
      }
    }
  }

  function retireProvider(s) {
    const id = s.externalSessionId;
    if (id) {
      ignoreCli(s);
      if (!s.providerAliases?.some((alias) => alias.id === id)) {
        (s.providerAliases ||= []).push({ id, retiredAt: Date.now(), turn: s.turnCount ?? 0 });
      }
    }
    s.externalSessionId = null;
  }

  function beginAcpRecovery(s, { automatic = false, expectedAttemptId } = {}) {
    const r = runtime(s.id);
    const previous = s.acpRecovery;
    if (previous?.state === 'running' && r.running) return { queued: false, attemptId: previous.attemptId };
    if (!automatic && previous?.attemptId && ((expectedAttemptId && expectedAttemptId !== previous.attemptId) ||
      (previous.state === 'exhausted' && expectedAttemptId !== previous.attemptId))) {
      return { queued: false, attemptId: previous.attemptId };
    }
    if (r.running || !previous || s.archived || s.continuityRootId || s.bgShells?.length || liveBackgrounds(s.id).length) {
      if (automatic) return null;
      fail(409, 'Дождитесь окончания хода и фоновых операций');
    }
    if (sessionTransport(s) !== 'acp') fail(409, 'Для восстановления нужен запуск в режиме ACP');
    if (automatic && (s.status === 'stopped' || s.stopping || previous.cancelled || previous.reason === 'unknown_delivery' ||
        (!previous.resumePreparing && (previous.state !== 'required' || previous.reason !== 'session_terminated' || previous.attemptId)))) return null;
    s.acpRecovery = {
      ...previous, state: 'running', stage: 'preparing', cancelled: false, resumePreparing: false,
      attemptId: previous.resumePreparing ? previous.attemptId : newId('acpr', 8),
    };
    try {
      store.commitDb();
    } catch (e) {
      s.acpRecovery = previous;
      if (automatic) return null;
      fail(503, 'Не удалось сохранить попытку восстановления');
    }
    r.recoveringAcp = true;
    r.retryItems = [{ id: newId('q'), from: 'harness', text: RECOVERY_PROMPT, at: Date.now() }];
    startTurn(s);
    return { queued: false, attemptId: s.acpRecovery?.attemptId };
  }

  function failAcpRecovery(s, r, res) {
    const previous = s.acpRecovery;
    const reason = acpRecoveryReason(res) || previous?.reason;
    const state = r.recoveringAcp ? 'exhausted' : 'required';
    r.recoveringAcp = false;
    r.retryItems = null;
    acp.drop(s.id);
    retireProvider(s);
    delete s.grantsOnce;
    delete s.approvalOnce;
    Object.assign(s, {
      acpRecovery: { ...previous, state, reason, at: Date.now(), turn: previous?.turn ?? r.turn, detail: recoveryDiagnostic(res), cancelled: !!(previous?.cancelled || r.stopRequested && !r.cutAt) },
      externalSessionId: null, revive: null, startRetryAt: null, interrupted: null, context: null,
    });
    // Normal settlement releases orchestration waiters and keeps any already reported results.
    finishTurn(s, { ...res, error: 'Требуется восстановление ACP' });
    if (config.recovery?.autoResume && state === 'required') queueMicrotask(() => { if (!closed && find(s.id) === s) beginAcpRecovery(s, { automatic: true }); });
  }

  function finishTurn(s, res) {
    const r = runtime(s.id);
    // the process of a turn that is already over (followed to its end) exits while the next turn runs: not its business
    if (!r.running || (res.turn != null && res.turn !== r.turn)) return;
    if (s.role === 'worker' && !r.unadopted) {
      s.workerLiveness = { state: res.sawResult || res.stopped || s.report ? 'settled' : 'lost',
        reason: res.sawResult || s.report ? 'result' : res.stopped ? 'stopped' : 'owned_process_exited', attemptId: attemptIdentity(s) };
    }
    mcpCheck(s, r);
    revokeMcpAttempt(s, r);
    if (r.closedEarly) return finishLingered(s, r, res);
    settleSteerReply(s, 'unknown_delivery');
    clearInterval(r.registryTimer);
    r.running = false;
    r.executionSuspended = null;
    admission.wake();
    r.handle = null;
    queueMicrotask(() => hooks.turnReleased?.(s));
    if (r.compressionError) {
      res = { ...res, error: r.compressionError };
      r.compressionError = null;
    }
    const cancelledBeforeSend = r.cancelPrepared;
    r.cancelPrepared = false;
    const paused = r.pausedForAnswer || cancelledBeforeSend;
    r.pausedForAnswer = false;
    const reconnecting = !!r.reviveKill; // explicit MCP reconnect initiated by the person
    r.reviveKill = null;
    const steered = r.turn === r.cutAt;
    r.cutAt = null;
    const stopped = (res.stopped || r.stopRequested) && !paused && !steered && !reconnecting;
    const unadopted = r.unadopted;
    if (r.compressing && s.compression?.state === 'running') {
      s.compression.state = stopped ? 'stopped' : res.sawResult && !res.error ? 'completed' : 'failed';
    }
    if (r.compressing && s.compression?.state === 'completed' && s.context?.turn !== r.turn) s.context = null;
    r.stopRequested = false;
    s.stopping = false;
    r.unadopted = false;
    if (!find(s.id)) return; // deleted while running
    flushWakes(s); // background sub-agents that finished during this turn
    if (!r.compressing) setTimeout(() => { const x = find(s.id); if (x && !runtime(s.id).running) armWaitNudge(x); }, 0);
    pollRegistry(s);
    let status = r.flags.reported && (s.status === 'done' || s.status === 'failed') ? s.status : 'idle';
    if (s.acpRecovery) {
      status = 'error';
    } else if (stopped) {
      cancelPending(s, { keepOptional: true });
      status = 'stopped'; // already set by stop(); a late exit never overwrites it
      if (!r.cur?.delegationBlocked) addMessage(s, { kind: 'system', text: 'Остановлено пользователем' });
    } else if (steered || reconnecting) {
      status = 'idle'; // the person's message starts the next turn: nothing was stopped by the person
    } else if (unadopted && !res.sawResult) {
      // the saved pid is gone or now belongs to another process: what the file had is shown, the rest is lost
      if (s.interrupted?.reason !== 'unknown_result') markInterrupted(s);
    } else if (s.startBlocked !== 'reconciliation' && !res.sandboxFailure && !r.compressing && hookTimedOut(res) && res.promptFailure && !res.promptActivity && !res.sideEffectPossible &&
        !r.hookRetried && r.lastItems && !r.requeued) {
      // a hook of the person's GigaCode did not answer (often a loaded machine at start): said so, which hook if stderr
      // names it, and the turn once more on a fresh process — nothing is switched off behind the person's back
      r.hookRetried = true;
      acp.drop(s.id);
      addMessage(s, { kind: 'system', text: `⚠ ${hookText(s, res)} Повторяю ход на новом процессе агента.` });
      r.retryItems = r.lastItems; // a prompt hook that hangs: the prompt never reached the model — the same messages again
    } else if (res.error) {
      const hook = hookTimedOut(res) ? `\n${hookText(s, res)} Если он мешает только запускам из харнесса — agents.${s.agent}.userHooks: false отключит хуки в них.` : '';
      addMessage(s, { kind: 'error', text: `${res.error}${hook}${tail(res.stderrTail)}`, ...(res.action ? { action: res.action } : {}) });
      status = 'error';
    } else if (res.authTimedOut) {
      const min = Math.round((config.agents[s.agent]?.authTimeoutMs || 600000) / 60000);
      addMessage(s, { kind: 'error', text: `Вход не выполнен за ${min} мин — процесс остановлен. Откройте ссылку выше и войдите (или один раз через Настройки → интерактивный терминал), затем отправьте сообщение снова.${tail(res.stderrTail)}` });
      status = 'error';
    } else if (res.timedOut) {
      const ms = config.agents[s.agent]?.firstEventTimeoutMs || launchers[s.launcherId]?.defaults.firstEventTimeoutMs;
      addMessage(s, { kind: 'error', text: `Нет вывода за ${Math.round(ms / 1000)} с — ход остановлен.${tail(res.stderrTail)}${firstEventHint(s, ms)}` });
      status = 'error';
    } else if (s.startBlocked !== 'reconciliation' && !res.sawResult && !res.eventCount &&
        /^\s*(?:unknown argument|unknown option|unrecognized argument):\s*(?:--)?include-partial-messages\s*$/im.test(res.stderrTail) &&
        !db.agentMeta[s.agent]?.partialUnsupported && r.lastItems) {
      // an older CLI without live deltas: remember, and run the same turn again without the flag (never loops)
      db.agentMeta[s.agent] = { ...db.agentMeta[s.agent], partialUnsupported: { at: Date.now() } };
      store.save();
      addMessage(s, { kind: 'system', text: '⚠ Этот CLI не отдаёт мысли по ходу (--include-partial-messages) — они появятся целиком после шага. Повторяю ход.' });
      r.retryItems = r.lastItems;
    } else if (!res.sawResult && res.code !== 0) {
      // a fatal CLI error leaves stdout empty and the whole story in stderr: lead with it
      const why = res.stderrTail.trim();
      const code = signedCode(res.code);
      const how = code == null ? 'Процесс агента завершился без результата'
        : code === -1 ? 'Процесс агента завершён принудительно (код -1)'
          : `Агент завершился с ошибкой (код ${exitCodeText(code)}${res.signal ? `, ${res.signal}` : ''})`;
      const md = config.agents[s.agent]?.modelsDiscovery;
      const modelGone = /not present in the current backend catalogue/i.test(why) || (!!md?.missingPattern && new RegExp(md.missingPattern, 'i').test(why));
      // Over the window: the same prompt fails the same way, so the chat is told how to get out instead of being retried
      const overWindow = CONTEXT_OVERFLOW.test(why);
      const hint = overWindow && (!compressionCommand(s) || r.compressing || s.overflowCompacted) ? `\nКонтекст сессии больше окна модели — сам повторять не буду: из того же запроса выйдет та же ошибка. Нажмите «Сжать контекст» на кольце контекста (${launchers[s.launcherId]?.defaults?.compressCommand ?? '/compress'}), затем «Повторить».` : '';
      addMessage(s, { kind: 'error', text: `${how}${why ? `:\n${why.slice(-2000)}` : '.'}${hint}`, ...(modelGone ? { action: 'pick-model' } : {}) });
      if (overWindow) status = 'error';
      if (modelGone && md?.prompt) catalog?.discover(s.agent).catch(() => {}); // the catalogue changed: learn the new ids
      if (!res.eventCount && !res.priorOutput) status = 'error';
    } else if (!res.eventCount && !res.priorOutput) {
      // exit 0 without a single event: e.g. GigaCode's identity check fails silently (message only on stderr)
      addMessage(s, { kind: 'error', text: `Агент завершился, ничего не выведя.${tail(res.stderrTail)}` });
      status = 'error';
    } else if (res.stderrTail.trim()) {
      warnOnce(s, res.stderrTail);
    }
    // errorKind: 'not_started' = no turn of this session ever produced output (check the command); 'turn' = this turn failed
    const errorKind = status === 'error' ? (s.everStarted ? 'turn' : 'not_started') : null;
    Object.assign(s, { status, errorKind, pid: null, pidStartedAt: null, phase: null, turnOffset: null, lastActivityAt: Date.now(), finishedAt: Date.now(), stalled: false, turnClosing: false });
    if (s.waitingFor === 'auth') s.waitingFor = null;
    if (sessionTransport(s) === 'acp' && s.waitingFor === 'permission') {
      for (const msg of store.messages(s.id)) {
        if (msg.kind !== 'permission' || msg.permission?.transport !== 'acp' || msg.permission.resolved) continue;
        hooks.permissionSettled?.(s, msg.permission.id, 'cancelled');
        msg.permission = { ...msg.permission, resolved: 'cancelled', answered: true, resolvedAt: Date.now() };
        updateMessage(s, msg);
      }
      s.delegatedPermissionId = null;
      refreshWaiting(s);
    }
    const turnTools = [...(r.cur?.tools?.values() ?? [])].map(m => m.tool);
    const possiblyMutated = turnTools.some(mutationTool);
    const unfinished = turnTools.filter(tool => tool?.status === 'running');
    const unknownResult = !stopped && !steered && !reconnecting && !paused && !s.acpRecovery && !r.compressing &&
      (failedMutation(r) || (!res.sawResult || status === 'error') &&
        (possiblyMutated || unfinished.length > 0));
    settleVirtuals(s);
    if (unknownResult) {
      s.status = status = 'error';
      s.errorKind = 'turn';
      markInterrupted(s, 'unknown_result');
      hooks.notify?.({ kind: 'recovery', sessionId: s.id, taskId: s.taskId ?? null,
        text: 'Ход прервался во время работы инструмента. Сверьте результат перед продолжением.', actions: ['open'] });
    }
    // A provider's cancellation reply settles the prompt, not the effect of an unfinished tool.
    const unfinishedEffect = r.shutdownStop && unfinished.some(tool => !/^(?:read_file|read_text_file|list_directory|glob|grep_search)$/i.test(tool.name));
    r.shutdownStop = false;
    if (stopped && !s.acpRecovery && (unfinishedEffect || possiblyMutated && !res.sawResult)) markInterrupted(s, 'unknown_result');
    const overflow = !res.sandboxFailure && !unknownResult && status === 'error' && CONTEXT_OVERFLOW.test(`${res.error || ''}\n${res.stderrTail || ''}`);
    const cmd = compressionCommand(s);
    const recover = s.startBlocked !== 'reconciliation' && overflow && cmd && !stopped && !r.compressing && !s.overflowCompacted;
    if (recover) {
      s.overflowCompacted = true;
      if (!r.requeued) {
        // Keep newer input ahead of a generic continuation; the refused prompt may have had effects.
        s.queue.push({ id: newId('q'), from: 'harness', text: 'Продолжай прерванную задачу после сжатия контекста.', at: Date.now() });
      }
      r.requeued = false;
      s.queue.unshift({ id: newId('q'), from: 'harness', text: cmd, at: Date.now() });
      s.queued = s.queue.length;
      addMessage(s, { kind: 'system', text: `Контекст переполнен. Запускаю ${cmd} перед продолжением задачи.` });
    }
    const broke = !res.permanentFailure && !s.startBlocked && !res.sandboxFailure && !unknownResult && !s.acpRecovery && !r.compressing && status === 'error' && errorKind === 'turn' && !overflow && !res.authTimedOut && !/Не удалось запустить агента/.test(res.error || '') && store.messages(s.id).findLast((m) => m.kind === 'error')?.action !== 'pick-model';
    if (res.permanentFailure && status === 'error' && !overflow && !s.acpRecovery && !stopped &&
        res.action !== 'pick-model' && s.startBlocked !== 'reconciliation') s.startBlocked = res.permanentFailure;
    const reason = broke ? (store.messages(s.id).findLast((m) => m.kind === 'error')?.text.split('\n')[0] || 'ошибка хода').slice(0, 200) : null;
    // the harness also runs it again by itself when the same messages are retried now or its start is retried later:
    // not over for whoever waits on it (a sub-agent's caller must not get «no_report»/«failed» before that retry)
    const retrying = recover || !!r.retryItems || (!!r.requeued && s.startRetryAt > Date.now());
    const reviving = unknownResult || !!s.sandboxBlocked || !!cancelledBeforeSend || !!s.acpRecovery || (!!reason && !stopped && revivable(s) && !s.queue.length && scheduleRevive(s, reason)) || retrying;
    if (reason && !r.requeued && s.startFailStreak === START_STREAK_MAX) {
      // the start path says this in its own error; a crash at start that the revive would retry is said here, once
      addMessage(s, { kind: 'system', text: `⚠ Агент не стартует ${times(s.startFailStreak)} подряд — больше сам не повторяю, чтобы не крутить перезапуски. «Повторить» запустит снова.` });
      hooks.notify?.({ kind: 'escalation', sessionId: s.id, taskId: s.taskId ?? null, text: `${s.title}: агент не стартует ${times(s.startFailStreak)} подряд — ${reason}`, actions: ['retry', 'open'] });
    }
    if (!reason && status !== 'error' && s.revive) s.revive = null; // a turn that went well: the count starts over
    if (status !== 'error' && !r.compressing && !stopped) s.overflowCompacted = false; // the next overflow of this chat gets its own compaction
    if (status !== 'error' && !stopped) captureNativeContext(s, r, res);
    if (!r.compressing && s.startBlocked !== 'reconciliation') planCheck(s, { res, status, stopped, reviving }); // queued: the start below takes it
    emit(s);
    hooks.turnClosed?.(s); // a call of this turn that is no longer polled stops being marked as waited for
    if (s.workerMcpRequest?.legacyResume && !stopped && !reviving) applyWorkerMcp(s);
    if (!r.compressing || stopped) runTurnEnded(s, r, stopped, reviving);
    store.flush(); // a finished turn is never lost to a crash right after it
    const resumeAfterStop = r.resumeAfterStop;
    r.resumeAfterStop = false;
    if (s.workerMcpRequest) applyWorkerMcp(s);
    if (s.acpRecovery || s.sandboxBlocked || unknownResult || s.startBlocked === 'reconciliation') return;
    if (stopped) {
      if (resumeAfterStop && s.queue.length) startTurn(s);
      return;
    }
    if (r.requeued) r.requeued = false; // no retry loop: the next message (or a model change) sends them
    else if (!stopped && !unknownResult && !s.waitingFor && !(r.compressing && (stopped || status === 'error')) && (!overflow || recover) && (r.retryItems || s.queue.length)) startTurn(s);
  }

  /** The process of a turn already closed at `result` has exited (by itself or killed after exitGraceMs). */
  function finishLingered(s, r, res) {
    clearTimeout(r.lingerTimer);
    clearInterval(r.registryTimer);
    Object.assign(r, { lingerTimer: null, closedEarly: false, running: false, handle: null, stopRequested: false, unadopted: false });
    queueMicrotask(() => hooks.turnReleased?.(s));
    clearTimeout(r.steerTimer);
    r.steerTimer = null; // its turn ended by itself: no cut, and its message reads normally
    r.cutAt = null;
    if (!find(s.id)) return;
    // the process its background sub-agents lived in has exited: a last look at their files, the rest broke with it
    for (const v of liveBackgrounds(s.id)) pollBackground(s, v.id);
    if (!acp.warm(s.id)) endBackgrounds(s, 'Оборвался: процесс CLI, внутри которого работал этот фоновый субагент, завершился, а результата в его файле нет.', 'failed');
    const killed = res.killReason === 'post_result_linger';
    try {
      fs.appendFileSync(turnFiles(s, r.turn).logFile, `[harness] process exited ${Date.now() - r.resultAt} ms after result${killed ? ' (killed after exitGraceMs)' : ''}\n`);
    } catch {}
    if (res.stderrTail.trim() && !res.killReason && !res.error) warnOnce(s, res.stderrTail);
    if (res.error && !res.stopped) {
      addMessage(s, { kind: 'error', text: `${res.error}${tail(res.stderrTail)}` });
      Object.assign(s, { status: 'error', errorKind: 'turn' });
    }
    Object.assign(s, { pid: null, pidStartedAt: null, turnOffset: null, turnClosing: false, stopping: false });
    if (s.workerMcpRequest) applyWorkerMcp(s);
    if (r.mcpSettlementPending) {
      r.mcpSettlementPending = false;
      runTurnEnded(s, r, s.status === 'stopped');
    }
    emit(s);
    store.flush();
    const resumeAfterStop = r.resumeAfterStop;
    r.resumeAfterStop = false;
    if (s.queue.length && (s.status !== 'stopped' || resumeAfterStop)) startTurn(s);
  }

  // ---- terminals ----

  /** Env an agent's interactive CLI needs (e.g. GigaCode's package identity); {} for plain shells. */
  function agentEnv(s) {
    const agentCfg = s.agent !== 'shell' && config.agents[s.agent];
    if (!agentCfg) return {};
    try {
      return launchers[agentCfg.launcher]?.resolve(agentCfg).env || {};
    } catch {
      return {};
    }
  }

  function spawnPty(s, pty, command = s.command) {
    const r = runtime(s.id);
    beginMcpAttempt(s, 'terminal');
    const p = pty.spawn(config.shell.command, config.shell.args, {
      name: 'xterm-256color',
      cols: r.cols || 120,
      rows: r.rows || 30,
      cwd: s.cwd,
      env: { ...mcpChildEnv(config, { ...process.env, ...utf8Locale(), ...agentEnv(s) }), ...harnessEnv(s) },
    });
    r.pty = p;
    p.onData((data) => {
      if (r.pty !== p) return; // killed or replaced
      store.appendTermLog(s.id, data);
      bus.send({ t: 'term', id: s.id, data });
    });
    p.onExit(({ exitCode }) => {
      if (r.pty !== p) return;
      r.pty = null;
      revokeMcpAttempt(s, r);
      const data = `\r\n[process exited with code ${exitCode}]\r\n`;
      store.appendTermLog(s.id, data);
      bus.send({ t: 'term', id: s.id, data });
      if (find(s.id)) {
        Object.assign(s, { status: 'exited', pid: null, lastActivityAt: Date.now() });
        emit(s);
      }
    });
    Object.assign(s, { status: 'idle', pid: p.pid, lastActivityAt: Date.now() });
    emit(s);
    if (command) p.write(`${command}\r`);
  }

  /** After a restart: a fresh shell in the same cwd; an agent CLI terminal resumes its conversation (continueArgs). */
  async function respawnTerminal(s) {
    try {
      const pty = await loadPty();
      const agentCfg = s.agent !== 'shell' && config.agents[s.agent];
      const cont = agentCfg && (agentCfg.continueArgs ?? launchers[agentCfg.launcher]?.defaults.continueArgs);
      let command = null; // a plain shell's initial command is not re-run (it may have side effects)
      if (agentCfg) {
        const exe = launchers[agentCfg.launcher]?.resolve(agentCfg);
        command = exe ? shellLine([exe.file, ...exe.args, ...(cont || [])]) : null;
      }
      store.appendTermLog(s.id, '\r\n— перезапуск harness: новая сессия терминала —\r\n');
      spawnPty(s, pty, command);
    } catch (e) {
      Object.assign(s, { status: 'exited', pid: null });
      store.appendTermLog(s.id, `\r\n[harness restarted; the terminal could not be restarted: ${e.message}]\r\n`);
      emit(s);
    }
  }

  /** argv -> a command line for the configured shell (PowerShell needs `&` before a quoted path). */
  function shellLine(argv) {
    const shell = path.basename(config.shell.command).toLowerCase();
    if (/^(pwsh|powershell)/.test(shell)) return `& ${argv.map((a) => `'${a.replace(/'/g, "''")}'`).join(' ')}`;
    if (/^cmd(\.exe)?$/.test(shell)) return argv.map((a) => (/[\s&()^|<>]/.test(a) ? `"${a}"` : a)).join(' ');
    return argv.map((a) => (/^[\w./=:-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(' ');
  }

  /** Interactive CLI of an agent (no -p): the launcher's resolved executable + identity env. */
  function interactive(agentCfg, includeDirs = []) {
    let exe;
    try {
      exe = launchers[agentCfg.launcher]?.resolve(agentCfg);
    } catch (e) {
      fail(400, e.message);
    }
    if (!exe) return { command: null, env: {} };
    const flag = launchers[agentCfg.launcher]?.dirFlag;
    return { command: shellLine([exe.file, ...exe.args, ...(flag ? includeDirs.flatMap((d) => [flag, d]) : [])]), env: exe.env || {} };
  }

  /** The top-most ancestor still in the harness (not archived): the one that decides about a cut sub-agent. */
  function leadOf(s, { includeArchived = false } = {}) {
    let x = s;
    for (let p = x.parentId && find(x.parentId); p && (includeArchived || !p.archived); p = p.parentId && find(p.parentId)) x = p;
    return x;
  }
  /** Interrupted sessions grouped under their leads: { lead, subs } (subs: interrupted descendants of the lead). */
  function recoveryGroups(cut, ownPlanRows = false) {
    const by = new Map();
    for (const s of cut) {
      const lead = ownPlanRows && hooks.planRecoveryOwner?.(s) ? s : leadOf(s);
      const g = by.get(lead.id) || { lead, subs: [] };
      if (s.id !== lead.id) g.subs.push(s);
      by.set(lead.id, g);
    }
    return [...by.values()];
  }

  // ---- revive: continuation after a recoverable error or disconnection ----
  // A few attempts with growing pauses (--resume keeps the context, the worktree keeps the files), then a notification
  // with «Повторить». session.revive = { count, reason, due } | { …, gaveUp } until a turn goes well.
  // a person away for the night: the pauses grow to half an hour; after NOTIFY_AFTER they hear of it, the tries go on
  const reviveCfg = () => ({ attempts: 5, delaysSec: [30, 120, 300, 900, 1800], stallWakeMin: 15, ...config.session?.revive });
  function armRevive(s) {
    armRetry(s, s.revive.due, (s) => s.revive?.due, () => {
      const { count, reason } = s.revive;
      s.revive = { count, reason };
      continueTurn(s, reason);
    });
  }
  const REVIVE_NOTIFY_AFTER = 3;
  const CONTINUE = (reason) => `[harness] Предыдущий ход оборвался (${reason}). Продолжи с того места, где остановился: проверь, что уже сделано в рабочем дереве, и доведи задачу до конца.`;
  const isContinue = (q) => q.from === 'harness' && q.text.startsWith('[harness] Предыдущий ход оборвался');
  /** «Продолжи» once: a turn that did not even start puts its messages back, and a second «Повторить» must not add another. */
  function continueTurn(s, reason) {
    if (!(s.queue || []).some(isContinue)) return api.deliver(s.id, { from: 'harness', text: CONTINUE(reason) });
    s.interrupted = null; // continued, as a delivered message would say
    if (!runtime(s.id).running) startTurn(s);
    return { queued: false };
  }
  const delayText = (sec) => (sec < 60 ? `${sec} с` : `${Math.round(sec / 60)} мин`);
  /** Worth continuing by itself: a chat of the person or a worker, not one that waits for someone or cannot start at all. */
  const revivable = (s) => s.kind === 'chat' && !s.virtual && !s.archived && !s.waitingFor && s.phase !== 'auth' && !!s.everStarted && reviveCfg().attempts > 0 && (s.startFailStreak || 0) < START_STREAK_MAX;
  function scheduleRevive(s, reason) {
    const cfg = reviveCfg();
    const n = s.revive?.gaveUp ? 0 : s.revive?.count || 0;
    if (n >= cfg.attempts) {
      s.revive = { count: n, reason, gaveUp: true };
      addMessage(s, { kind: 'system', text: `⚠ Агент не продолжил работу и после ${n} повтор(ов): ${reason}. «Повторить» — здесь или во «Входящих».` });
      hooks.notify?.({ kind: 'escalation', sessionId: s.id, taskId: s.taskId ?? null, text: `${s.title}: агент обрывается и после ${n} повторов — ${reason}`, actions: ['retry', 'open'] });
      return false;
    }
    const sec = cfg.delaysSec[Math.min(n, cfg.delaysSec.length - 1)];
    const due = Date.now() + sec * 1000;
    s.revive = { count: n + 1, reason, due };
    addMessage(s, { kind: 'system', text: `${reason} — продолжу сам через ${delayText(sec)} (попытка ${n + 1} из ${cfg.attempts})` });
    if (n === REVIVE_NOTIFY_AFTER && n < cfg.attempts) {
      hooks.notify?.({ kind: 'escalation', sessionId: s.id, taskId: s.taskId ?? null, text: `${s.title}: агент обрывается уже ${n} раза — ${reason}. Продолжаю пробовать (попытка ${n + 1} из ${cfg.attempts}).`, actions: ['open'] });
    }
    armRevive(s);
    return true;
  }

  // Silence is a signal to inspect. A live provider may still be running a command or waiting on MCP.
  const stallTimer = setInterval(() => {
    const limit = (Number(config.session?.stallSec) || 300) * 1000;
    for (const s of db.sessions) {
      if (s.kind !== 'chat' || s.virtual) continue;
      const r = rt.get(s.id);
      const waiting = s.waitingFor || s.openQuestionCount || s.pendingQuestion || s.bgShells?.length ||
        hooks.waits?.(s) || s.lastEventKind === 'tool_running' ||
        [...(r?.cur?.tools?.values() ?? [])].some((m) => m.tool?.status === 'running');
      const quietMs = Date.now() - (s.lastEventAt || s.lastActivityAt);
      const stalled = !!(s.status === 'running' && s.phase !== 'auth' && !s.stopping && !waiting && s.pid && quietMs > limit && isAlive(s.pid));
      if (!!s.stalled !== stalled) {
        s.stalled = stalled;
        emit(s);
      }
      const wake = reviveCfg().stallWakeMin;
      if (stalled && wake && r?.running && r.stallNotifiedTurn !== r.turn && quietMs >= wake * 60000) {
        r.stallNotifiedTurn = r.turn;
        hooks.notify?.({ kind: 'escalation', sessionId: s.id, taskId: s.taskId ?? null,
          text: 'Агент давно не присылал событий. Откройте чат, чтобы проверить ход.', actions: ['open'] });
      }
    }
  }, (Number(config.session?.stallCheckSec) || 15) * 1000);
  stallTimer.unref?.();

  /**
   * ACP tells nothing about the agent's MCP servers (headless says it in its init event). The harness's own bridge asks
   * for the tool list when GigaCode connects it: an ACP process that worked a minute without that has no MCP at all —
   * the agent searched for harness/onework tools in vain. Said once per process.
   */
  /**
   * ACP: the CLI says nothing about its MCP servers, so the chat lists the ones this run was given («configured»; a new
   * process starts them anew, a warm one keeps what was seen) and marks a server «connected» once the agent uses it.
   */
  const attemptIdentity = (s) => s.plan?.attemptId || s.mcpLease?.id || s.workerLiveness?.attemptId || String(s.turnCount ?? 0);

  async function reconcileWorker(s) {
    const r = runtime(s.id);
    const attemptId = attemptIdentity(s);
    const handle = r.handle;
    const pid = handle?.pid || s.pid;
    const owner = hooks.delegationOwner?.(s) !== false;
    const state = !owner ? 'unverifiable' : s.report ? 'settled'
      : pid ? await processIdentity(pid, s.pidStartedAt, !!handle?.pid && !r.unadopted)
        : s.workerLiveness?.state || (!r.running && s.finishedAt && !s.interrupted ? 'settled' : 'unverifiable');
    if (!find(s.id) || attemptId !== attemptIdentity(s) || handle !== r.handle || pid !== (r.handle?.pid || s.pid)) return s.workerLiveness;
    const reason = !owner ? 'obsolete_lease' : s.report ? 'report' : pid ?
      state === 'verified_running' ? 'verified_pid' : state === 'lost' ? 'process_missing_or_reused' : 'identity_unavailable'
      : s.workerLiveness?.reason || (state === 'settled' ? 'finished' : 'no_process_evidence');
    if (s.workerLiveness?.state !== state || s.workerLiveness?.attemptId !== attemptId || s.workerLiveness?.reason !== reason) {
      s.workerLiveness = { state, reason, attemptId };
      emit(s);
    }
    return s.workerLiveness;
  }

  function harnessLink(s, state, reason) {
    if (s.harnessLink?.state === state && s.harnessLink?.reason === reason) return false;
    s.harnessLink = { state, reason, observedAt: Date.now() };
    emit(s);
    return true;
  }

  function applyWorkerMcp(s) {
    const request = s.workerMcpRequest;
    const r = runtime(s.id);
    const finish = (state, reason, assignment) => {
      const previous = { workerMcpRequest: request, workerMcpResult: s.workerMcpResult, mcpInclude: s.mcpInclude,
        mcpDisabled: s.mcpDisabled, mcpAssignmentDisabled: s.mcpAssignmentDisabled, mcpAssignmentRevision: s.mcpAssignmentRevision };
      if (assignment) Object.assign(s, assignment, { mcpAssignmentRevision: (s.mcpAssignmentRevision ?? 0) + 1 });
      const resume = assignment && request.legacyResume && !s.queue.length;
      if (resume) s.queue.push({ id: newId('q'), from: 'harness', at: Date.now(),
        text: `[harness] Запрошено переподключение MCP-сервера «${request.server}». Проверь инструменты. Сохрани результаты завершённых действий.` });
      s.workerMcpRequest = null;
      s.workerMcpResult = { ...request, state, reason, assignmentRevision: s.mcpAssignmentRevision ?? 0 };
      try { store.commitDb(); }
      catch {
        if (resume) s.queue.pop();
        Object.assign(s, previous);
        return { state: 'limited', reason: 'Настройка MCP не сохранена.' };
      }
      addMessage(s, { kind: 'system', text: `MCP ${request.action ?? 'enable'} [${(request.servers ?? [request.server]).join(', ')}]: ${reason}` });
      emit(s);
      return { state, reason, assignmentRevision: s.mcpAssignmentRevision ?? 0 };
    };
    if (s.interrupted || s.acpRecovery || s.startBlocked || s.stopping || r.retryItems || r.requeued || db.steerInFlight?.[s.id]) {
      return finish('limited', 'Состояние хода требует сверки.');
    }
    if (r.running || r.closedEarly || s.turnClosing || s.waitingFor || s.bgShells?.length || r.bgHosts?.size || liveBackgrounds(s.id).length) {
      return { state: 'pending', reason: 'Исполнитель занят. Настройка ожидает безопасной границы.' };
    }
    let current = false;
    try { current = hooks.workerMcpCurrent(s, request); } catch { /* Assignment or policy changed. */ }
    if (!current) return finish('limited', 'Назначение или политика изменились.');
    let assignment;
    try { assignment = nextMcpAssignment(config, s, request); }
    catch (error) { return finish('limited', error.message); }
    if (s.status !== 'idle' || !s.externalSessionId || pendingMutations(config).length) return finish('limited', 'Безопасное продолжение текущей сессии CLI не подтверждено.');
    if (sessionTransport(s) === 'acp') {
      const state = acp.state(s.id).state;
      if (!(state === 'cold' && s.acpEvicted?.sessionId === s.externalSessionId) && !acp.retireForMcp(s.id)) {
        return finish('limited', 'Не подтверждена безопасная загрузка этой же ACP-сессии.');
      }
    }
    return finish('requested', 'Настройка для следующего хода сохранена. Подключение подтверждает CLI.', assignment);
  }

  function acpMcpList(s, names) {
    const seen = new Map((s.warm ? s.mcpStatus || [] : []).map((m) => [m.name, m]));
    s.mcpStatus = names.map((name) => seen.get(name)?.status === 'connected' ? seen.get(name) : { name, status: 'configured' });
    emit(s);
  }
  function mcpUsed(s, qualified) {
    if (typeof qualified !== 'string') return;
    const name = qualified.replace(/^mcp__/, '');
    const matches = (s.mcpStatus ?? []).filter(row => name.startsWith(row.name + '__') || name.startsWith(row.name + '.'));
    if (matches.length !== 1) return;
    const row = matches[0];
    const tool = name.slice(row.name.length).replace(/^(?:__|\.)/, '');
    if (!/^[\w.-]{1,128}$/.test(tool)) return;
    if (row.status === 'connected' && row.used?.includes(tool)) return;
    row.status = 'connected';
    row.observedAt = Date.now();
    row.used = [...new Set([...(row.used ?? []), tool])].slice(-128);
    emit(s);
  }

  function mcpCheck(s, r) {
    if (s.virtual || sessionTransport(s) !== 'acp' || !r.procAt || r.mcpWarnedFor === r.procAt) return;
    if ((r.mcpAt ?? 0) >= r.procAt || Date.now() - r.procAt < (Number(config.session?.mcpGraceSec) || MCP_GRACE_MS / 1000) * 1000) return;
    r.mcpWarnedFor = r.procAt;
    harnessLink(s, 'unverifiable', 'no_handshake_observed');
    addMessage(s, { kind: 'system', text: MCP_MISSING });
  }

  /** One approval mode more permissive than the session's (approvalModes order), or the last one. */
  function nextMode(s) {
    const modes = config.agents[s.agent]?.approvalModes || [];
    const cur = s.approvalMode || config.agents[s.agent]?.approvalMode;
    return modes[Math.min(modes.indexOf(cur) + 1, modes.length - 1)] ?? cur ?? null;
  }

  function shellResultMetrics(message, event) {
    const tool = message.tool;
    if (!/^(run_shell_command|bash|shell|exec_command)$/i.test(tool.name) || tool.status !== 'running') return {};
    const result = event.observation?.type === 'shell_result' && event.observation.version === 1 ? event.observation : null;
    const code = result?.exitCode ?? gigaShellExitCode(String(event.output ?? ''), tool.input?.command ?? tool.input?.cmd);
    const elapsed = Number.isFinite(result?.durationMs) && result.durationMs >= 0 ? result.durationMs : Date.now() - message.at;
    return { ...(Number.isSafeInteger(code) ? { exitCode: code } : {}), ...(elapsed >= 0 ? { durationMs: elapsed } : {}) };
  }

  const inputSummary = (input) => {
    if (input == null) return '';
    const text = typeof input === 'string' ? input : input.command ?? input.file_path ?? input.path ?? JSON.stringify(input);
    return String(text).length > 300 ? `${String(text).slice(0, 300)}…` : String(text);
  };

  const wtLists = new Map(); // repo path -> { at, list } (git worktree list, 30 s)
  async function worktreesOf(repo, fresh = false) {
    const hit = wtLists.get(repo);
    if (!fresh && hit && Date.now() - hit.at < 30000) return hit.list;
    const list = await git.worktrees(repo).catch(() => []);
    wtLists.set(repo, { at: Date.now(), list });
    return list;
  }

  /**
   * The workspace a cwd belongs to: the git repository one of whose worktrees contains it (worktrees usually live
   * outside the repo folder), else the deepest registered folder containing it (a projects folder is the last resort).
   */
  async function workspaceFor(cwd, fresh = false, retry = true) {
    return (await placeFor(cwd, fresh, retry)).workspaceId;
  }

  /**
   * Where a session lives for grouping: { workspaceId, worktreePath, system }. Anything under the harness's own data
   * folder (login terminal, model discovery, default chat folders) is `system` and belongs to no project; otherwise the
   * worktree whose root contains the cwd (longest prefix, a sub-folder included) and its repository; otherwise the
   * deepest registered folder.
   */
  function sharedFolderPlacement(cwd) {
    const root = db.workspaces.find(w => w.kind === 'root' && samePath(w.path, cwd));
    return root && { workspaceId: root.id, worktreePath: null, system: false, branch: null };
  }

  function idlePlacement(cwd, selected) {
    const system = ['chats', 'terms', 'runs'].some((d) => insidePath(path.join(store.dataDir, d), cwd));
    if (system) return { workspaceId: null, worktreePath: null, system, branch: null };
    const shared = sharedFolderPlacement(cwd);
    if (shared) return shared;
    const tree = git.localWorktree(cwd);
    const folders = db.workspaces.filter((w) => !w.isGit && insidePath(w.path, cwd));
    const folder = folders.sort((a, b) => b.path.length - a.path.length)[0];
    if (!tree) return { workspaceId: folder?.id ?? null, worktreePath: null, system, branch: null };

    const placement = { worktreePath: tree.root, worktreeKind: tree.linked ? 'linked' : 'main', system, branch: tree.branch };
    const exact = db.workspaces.find((w) => w.isGit && samePath(w.path, tree.root));
    if (exact && !tree.linked) return { workspaceId: exact.id, ...placement };

    const mainPath = tree.linked && path.basename(tree.commonDir) === '.git' ? path.dirname(tree.commonDir) : null;
    const mayOwnTree = (w) => {
      if (!w?.isGit) return false;
      const owner = git.localWorktree(w.path);
      return owner && !owner.linked && samePath(owner.commonDir, tree.commonDir);
    };
    const main = mainPath && db.workspaces.find((w) => w.isGit && samePath(w.path, mainPath));
    const cached = !main && tree.linked && db.workspaces.find((w) => wtLists.get(w.path)?.list.some((t) => samePath(t.path, tree.root)));
    const owner = [selected, main, cached].find(mayOwnTree);
    return { workspaceId: owner?.id ?? exact?.id ?? null, ...placement };
  }

  async function placeFor(cwd, fresh = false, retry = true, selected = null) {
    // the harness's own folders (default chat folders, login terminal, model discovery, run files); a projects
    // folder inside the data dir (the demo's <dataDir>/projects) is an ordinary place
    if (['chats', 'terms', 'runs'].some((d) => insidePath(path.join(store.dataDir, d), cwd))) return { workspaceId: null, worktreePath: null, system: true };
    const shared = sharedFolderPlacement(cwd);
    if (shared) return shared;
    // A chat opened from the sidebar already names its workspace. Confirm its location before scanning unrelated repos.
    if (selected?.isGit) {
      const exact = (await worktreesOf(selected.path)).find((wt) => samePath(wt.path, cwd));
      if (exact) return { workspaceId: selected.id, worktreePath: exact.path, worktreeKind: exact.main ? 'main' : 'linked', system: false };
    } else if (selected && samePath(selected.path, cwd)) {
      // A normal projects folder has no enclosing .git directory (or .git file for a linked worktree).
      let dir = cwd;
      while (!fs.existsSync(path.join(dir, '.git'))) {
        const parent = path.dirname(dir);
        if (parent === dir) return { workspaceId: selected.id, worktreePath: null, system: false };
        dir = parent;
      }
    }
    let best = null;
    // all repos at once: one git process each, never one after another (17 repos × a slow git on Windows = seconds)
    const lists = await Promise.all(db.workspaces.filter((x) => x.isGit).map(async (w) => [w, await worktreesOf(w.path, fresh)]));
    for (const [w, list] of lists) {
      for (const t of list) {
        if (insidePath(t.path, cwd) && (!best || t.path.length > best.path.length)) best = { id: w.id, path: t.path, main: t.main };
      }
    }
    // a worktree created in the last 30 s is not in the cache yet — but a registered non-git folder (the projects folder,
    // a plain folder) is never inside a worktree, so a chat there never pays for a fresh scan of every repo
    const knownFolder = db.workspaces.some((w) => !w.isGit && samePath(w.path, cwd));
    if (!best && !fresh && retry && !knownFolder) return placeFor(cwd, true);
    if (best) return { workspaceId: best.id, worktreePath: best.path, worktreeKind: best.main ? 'main' : 'linked', system: false };
    const folder = db.workspaces.filter((w) => insidePath(w.path, cwd)).sort((a, b) => b.path.length - a.path.length)[0];
    return { workspaceId: folder?.id ?? null, worktreePath: null, system: false };
  }

  const archiveTimer = setInterval(() => { api.autoArchive(); api.purge(); }, 3600000); // hourly; also once on startup (index.js)
  archiveTimer.unref?.();

  // ---- public API ----

  const api = {
    assignWorkerMcp(s, request) {
      const last = s.workerMcpResult;
      if (last && (last.assignmentRevision ?? 0) === (s.mcpAssignmentRevision ?? 0) &&
          Object.keys(request).every(k => JSON.stringify(last[k]) === JSON.stringify(request[k]))) {
        return { state: last.state, reason: last.reason, assignmentRevision: last.assignmentRevision };
      }
      if (request.expectedRevision != null && request.expectedRevision !== (s.mcpAssignmentRevision ?? 0)) fail(409, 'Ревизия назначения MCP изменилась');
      if (s.workerMcpRequest && JSON.stringify(s.workerMcpRequest) !== JSON.stringify(request)) return { state: 'limited', reason: 'Уже ожидает другое назначение MCP.' };
      if (!request.action && (s.mcpInclude?.includes(request.server) || !config.orchestration?.subagentMcpExclude?.includes(request.server))) {
        return { state: 'requested', reason: 'Сервер уже разрешён конфигурацией. Подключение подтверждает CLI.' };
      }
      if (!s.workerMcpRequest) {
        s.workerMcpRequest = request;
        try { store.commitDb(); }
        catch { delete s.workerMcpRequest; fail(503, 'Не удалось сохранить запрос MCP'); }
        const sender = request.owner === s.id ? 'Этот чат' : 'Координатор';
        addMessage(s, { kind: 'system', text: `${sender} запросил MCP ${request.action ?? 'enable'} [${(request.servers ?? [request.server]).join(', ')}] для следующего хода.` });
      }
      return applyWorkerMcp(s);
    },
    hooks,
    find,
    get,
    continuityId,
    ignoreCli,
    resolveAgent,
    registryDir,
    autonomy,
    proposeAutonomy(sid, { source_message_id, instruction, mode }) {
      const s = get(sid);
      if (s.parentId || s.virtual || s.archived || s.continuedTo || s.continuityRootId || s.stopping ||
          s.status === 'stopped' || s.acpRecovery || s.interrupted?.reason === 'unknown_result' ||
          s.startBlocked === 'reconciliation' || !api.isRunning(sid)) fail(409, 'Нужен действующий ход ведущего чата');
      const source = store.messages(sid).findLast((message) => message.kind === 'user' && message.from === 'user' &&
        !message.answerTo && typeof message.requestText === 'string');
      const newer = s.queue?.some((item) => item.from === 'user' && typeof item.requestText === 'string' && !item.answerTo);
      const receipt = source?.clientMessageId ? api.readDelivery(sid, source.clientMessageId)?.receipt : null;
      if (!source || source.id !== source_message_id || !source.queueId || source.turn !== s.turnCount || newer ||
          source.clientMessageId && (!receipt || receipt.id !== source.queueId || receipt.state === 'cancelled') ||
          (s.autonomySetAt >= source.at && autonomy(s) !== mode) || autonomyProposal(source.requestText, instruction) !== mode) {
        fail(409, 'Режим требует точной, актуальной инструкции из исходного сообщения пользователя');
      }
      if (autonomy(s) === mode) return { autonomy: mode, sourceMessageId: source.id };
      const previous = { autonomy: s.autonomy, autonomySetAt: s.autonomySetAt };
      Object.assign(s, { autonomy: mode, autonomySetAt: Date.now() });
      try { store.commitDb(); }
      catch {
        Object.assign(s, previous);
        fail(503, 'Не удалось сохранить самостоятельность');
      }
      emit(s);
      return { autonomy: mode, sourceMessageId: source.id };
    },
    list: () => db.sessions,
    messageIndex: (sid, id) => store.messageIndex(continuityId(sid), id),
    readPendingOutput(sid) { runtime(sid).handle?.readPendingOutput?.(); },
    messages: (sid) => (get(sid), store.messages(continuityId(sid))),
    historyForRecovery(sid) {
      const s = get(continuityId(sid));
      const r = runtime(s.id);
      const cutoff = s.acpRecovery?.turn ?? (r.turn - Number(r.running));
      const own = store.messages(s.id).filter((m) => !m.turn || m.turn <= cutoff || m.provenance);
      const inherited = (s.pendingContinuityIds || []).flatMap((id) => {
        const predecessor = find(id);
        return predecessor?.continuation?.sourceSessionId && continuityId(predecessor.continuation.sourceSessionId) === s.id &&
          samePath(s.cwd, predecessor.cwd) ? store.messages(id) : [];
      });
      return [...new Map([...own, ...inherited].map((m) => [m.id, m])).values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    },

    children: (sid) => db.sessions.filter((s) => s.parentId === sid),
    view: sessionView,
    resourceState() {
      const loaded = acp.processes();
      const roots = [...loaded];
      for (const [sid, r] of rt) {
        const h = r.handle;
        if (!h?.pid || r.unadopted || (!h.resourceHandle && !h.reattached)) continue;
        roots.push({ sid, pid: h.pid, handle: h.resourceHandle, startedAt: h.startedAt });
      }
      const workspaces = new Map(db.workspaces.map(w => [w.id, w]));
      const sessions = new Map(db.sessions.map(s => [s.id, s]));
      const processes = roots.map(({ sid, pid, handle, startedAt }) => {
        const session = sessions.get(sid);
        const ws = workspaces.get(session?.workspaceId);
        return { pid, handle, startedAt, project: ws?.name ?? null, worktree: session?.worktreePath ?? (ws && (!ws.isGit || session.worktreeKind === 'main' || samePath(ws.path, session.cwd)) ? ws.path : null) };
      });
      const budget = admission.stats();
      const limits = executionLimits(config.orchestration);
      const providers = new Set([...Object.keys(config.agents).filter(id => effectiveTransport(config.agents[id]) === 'acp'), ...loaded.map(c => c.provider)]);
      return { processes, workers: { used: budget.activeWorkers, limit: limits.global },
        acp: [...providers].map(provider => ({ provider, loaded: loaded.filter(c => c.provider === provider).length,
          limit: config.agents[provider]?.acpMaxLoaded ?? ACP_POOL_DEFAULTS.acpMaxLoaded, warm: loaded.filter(c => c.provider === provider && c.warm).length })),
        checks: { used: budget.activeBuilds, limit: limits.checks }, executionQueued: budget.executionQueued };
    },
    executionStats: admission.stats,
    wakeExecution: admission.wake,
    refreshAcpPool: acp.changed,
    holdsChildConnection(parent, child) {
      return child && parent && child.agent === parent.agent && sessionTransport(child) === 'acp' &&
        rt.get(parent.id)?.running && acp.warm(parent.id) && !acp.warm(child.id) && !rt.get(child.id)?.running && acp.saturated(child.agent);
    },
    executionPaused: admission.isPaused,
    pauseExecution(value) { admission.setPaused(value); hooks.executionPolicyChanged?.(); },
    cancelQueuedOperations: admission.cancelQueuedOperations,
    activeChecks: admission.activeChecks,
    activeRuntimeSessions({ includeObservers = true } = {}) {
      const active = new Set();
      for (const [id, r] of rt) {
        if (r.running || r.bgHosts?.size || r.selfTurn || r.pty) active.add(id);
      }
      if (includeObservers) for (const s of db.sessions) {
        if (s.bgShells?.length || s.shellWakes?.length) active.add(s.id);
        if (s.virtual && s.background && s.status === 'running' && !s.archived && s.parentId) active.add(s.parentId);
      }
      return [...active];
    },
    executionQueued: admission.waiting,
    executionSuspended: (id) => !!rt.get(id)?.executionSuspended,
    async withWorkerWait(sid, wait) {
      const s = find(sid);
      const r = s && rt.get(sid);
      if (!s || !r?.running || r.closedEarly || r.executionSuspended || !executionTask(s)) return wait();
      const turn = r.turn;
      const token = {};
      r.executionSuspended = token;
      admission.wake();
      hooks.turnReleased?.(s);
      try { return await wait(); }
      finally {
        const valid = () => !closed && find(sid) === s && r.running && !r.closedEarly && !r.stopRequested &&
          r.turn === turn && r.executionSuspended === token;
        if (valid()) await admission.resume(s, valid, () => { r.executionSuspended = null; });
      }
    },
    integrationExecution(owner, id, valid, run, { heavy = true, resourceOwner = owner?.id } = {}) {
      const scope = () => executionTask({ ...owner, role: 'worker', atRoot: false, virtual: false });
      return admission.runCheck(scope, id, () => !closed && valid(), run, heavy, resourceOwner);
    },
    isRunning: (sid) => runtime(sid).running,
    stoppingBackgroundHost: (sid) => !!rt.get(sid)?.bgHosts?.size && (find(sid)?.stopping || find(sid)?.status === 'stopped'),
    /** A CLI recording does not provide a lease or prove that its provider has exited. */
    cliLive(sid) {
      return externalCli(find(sid));
    },
    attachmentsDir: (sid) => (get(sid), attachmentsDir(sid)),
    subagents: (sid) => (get(sid), readRegistry(registryDir(sid), { idleWindowSec: config.session.idleWindowSec })),
    /** An informational line in a chat that does not wake the agent. */
    note(sid, text, systemInfo) {
      return addMessage(get(sid), { kind: 'system', text, ...(systemInfo ? { systemInfo } : {}) });
    },
    recordBoundSource(sid, { address, body, readAt, status, reason, metadata }) {
      const message = addMessage(get(sid), { kind: 'tool', text: 'Чтение связанного источника',
        tool: { name: 'workflow_read_source', input: { url: address }, status: status === 'read' ? 'ok' : 'error',
          output: status === 'read' ? body : reason, sourceRead: { address, readAt, status, metadata } } });
      store.commitTranscript(sid);
      return message.id;
    },
    beginRequiredValidation(sid, operation, lease) {
      const s = get(sid);
      const attemptId = s.plan?.attemptId ?? s.mcpAttemptId;
      const revision = s.plan?.revision ?? 1;
      const message = addMessage(s, { kind: 'tool', text: 'Проверка артефакта MCP',
        tool: { name: 'mcp_call', input: { operation }, output: null, status: 'running', evidenceLease: lease } });
      return (receipt) => {
        if (find(sid) !== s) return message.id;
        message.tool.status = receipt?.state === 'passed' ? 'ok' : 'error';
        if (receipt) message.tool.mcpReceipt = { ...receipt, source: 'mediated', attemptId, revision };
        updateMessage(s, message);
        store.commitTranscript(sid);
        if (receipt) hooks.requiredMcpObserved?.(s);
        return message.id;
      };
    },
    /** Models a fresh discovery says are gone for this agent. */
    unavailableModels: (agent) => catalog?.unavailable(agent) ?? { has: () => false },
    modelChoicesChanged(agent) {
      for (const s of db.sessions) {
        if (s.agent !== agent || !s.modelBlocked || !s.modelBlockedBeforePrompt || s.status === 'stopped' ||
            s.archived || s.stopping || s.interrupted || s.acpRecovery || !s.queue?.length || runtime(s.id).running) continue;
        const batch = s.queue[0].modelRetryBatch;
        const tried = s.queue.filter(item => item.modelRetryBatch === batch).flatMap(item => item.modelTried || []);
        const selected = modelSelection(s, config.agents[agent], tried);
        if (!selected.candidates?.length || !catalog?.known(agent)?.size) continue;
        s.modelBlocked = false;
        s.modelBlockedBeforePrompt = false;
        if (s.startRetryNotBefore > Date.now()) s.startRetryAt = s.startRetryNotBefore;
        emit(s);
        if (s.startRetryAt > Date.now()) armStartRetry(s);
        else startTurn(s);
      }
    },
    /** The window of the model a chat runs: saved chats from before the field existed get it here, not by a message. */
    contextLimit,
    /** The model catalogue of an agent (orchestration picks sub-agent models by grade); a server without one: no-op. */
    modelsFor: (agent) => catalog ?? {
      ensureFresh: () => Promise.resolve(),
      known: () => new Set(),
      merged: () => [],
      unavailable: () => ({ has: () => false, size: 0 }),
    },
    /** orchestration marks what happened during the current turn: 'reported' | 'communicated' */
    flag(sid, name) {
      runtime(sid).flags[name] = true;
      const s = get(sid);
      s.turnFlags = { ...s.turnFlags, [name]: true }; // persisted: a turn re-attached after a restart is not reported twice
      store.save();
    },
    setStatus(sid, status) {
      const s = get(sid);
      Object.assign(s, { status, lastActivityAt: Date.now() });
      emit(s);
    },
    update(sid, patch) {
      const s = get(sid);
      Object.assign(s, patch);
      return emit(s);
    },

    async create(o = {}) {
      const kind = o.kind || 'chat';
      if (!['chat', 'terminal'].includes(kind)) fail(400, 'kind: "chat" или "terminal"');
      const role = o.role || 'solo';
      if (!['solo', 'coordinator', 'worker', 'reviewer'].includes(role)) fail(400, 'role: solo, coordinator, worker или reviewer');
      for (const k of ['agent', 'cwd', 'workspaceId', 'title', 'prompt', 'approvalMode', 'model', 'command', 'branch', 'origin']) {
        if (o[k] != null && typeof o[k] !== 'string') fail(400, `${k}: нужна строка`);
      }
      const ws = o.workspaceId ? db.workspaces.find((w) => w.id === o.workspaceId) || fail(404, `рабочая папка ${o.workspaceId} не найдена`) : null;
      const id = newId('s');
      let cwd = o.cwd || ws?.path ? path.resolve(o.cwd || ws.path) : null;
      if (cwd && !isDir(cwd)) fail(400, `cwd — не папка: ${cwd}`);

      const dormant = o.deferSetup === true && kind === 'chat' && role === 'solo' && !o.prompt;
      let agent = o.agent || null;
      let agentCfg = null;
      if (kind === 'chat' || (agent && agent !== 'shell')) {
        agent ||= config.defaultAgent;
        if (kind === 'chat') ({ agentCfg } = dormant ? agentConfiguration(agent) : resolveAgent(agent));
        else {
          agentCfg = config.agents[agent] || fail(400, `неизвестный агент «${agent}»`);
          if (agentCfg.enabled === false) fail(400, `агент «${agent}» выключен в настройках`);
        }
        checkMode(agentCfg, o.approvalMode);
      }
      const pty = kind === 'terminal' ? await loadPty() : null;
      if (!cwd) {
        cwd = defaultCwd({ kind, agentTerminal: !!agentCfg, dataDir: store.dataDir, id, root: config.root });
        fs.mkdirSync(cwd, { recursive: true });
      }

      const now = Date.now();
      const includeDirs = normalizeIncludeDirs(o.includeDirs, cwd, o.autoIncludeDirs !== true);
      const command = kind === 'terminal' ? o.command ?? (agentCfg ? interactive(agentCfg, includeDirs).command : null) : null;
      const place = dormant ? idlePlacement(cwd, ws) : await placeFor(cwd, false, true, ws);
      const s = {
        id,
        kind,
        title: o.title || (kind === 'chat' ? agentCfg.label || agent : command || path.basename(config.shell.command)),
        agent: kind === 'chat' ? agent : agent || 'shell',
        launcherId: kind === 'chat' ? agentCfg.launcher : null,
        cwd,
        workspaceId: place.system ? null : (dormant ? place.workspaceId : ws?.id ?? place.workspaceId),
        worktreePath: place.worktreePath,
        worktreeKind: place.worktreeKind ?? null,
        system: place.system,
        branch: o.branch ?? place.branch ?? null,
        role,
        parentId: o.parentId ?? null,
        ...(typeof o.profile === 'string' && o.profile ? { profile: o.profile } : {}), // its agent type (~/.gigacode/agents/<profile>.md)
        taskId: o.taskId ?? null,
        status: 'idle',
        externalSessionId: null,
        // a chat of the agent CLI (adopted or opened from its record): continued with --resume, no harness preamble
        ...(o.origin ? { origin: o.origin } : {}),
        settingsPath: kind === 'chat' ? path.join(runDir(id), 'settings.json') : null,
        model: o.model || null,
        ...(o.adaptiveModel ? { adaptiveModel: true } : {}),
        ...(o.modelGrade ? { modelGrade: o.modelGrade } : {}),
        ...(o.userModelOverride ? { userModelOverride: o.userModelOverride } : {}),
        ...(o.modelExcludedFamilies ? { modelExcludedFamilies: o.modelExcludedFamilies } : {}),
        ...(o.modelExcludedIds ? { modelExcludedIds: o.modelExcludedIds } : {}),
        approvalMode: o.approvalMode || null,
        autoReport: typeof o.autoReport === 'boolean' ? o.autoReport : role === 'worker',
        queued: 0,
        preview: '',
        command,
        includeDirs,
        pid: null,
        tokensIn: 0,
        tokensOut: 0,
        phase: null,
        turnOffset: null,
        ...(kind === 'chat' ? { queue: [] } : {}),
        // worker_run child: its caller long-polls worker_wait until `report` is set (stateless, survives restarts)
        ...(o.ephemeral ? { ephemeral: true, waiter: true, report: null } : {}),
        ...(o.inWorktree === true ? { inWorktree: true } : {}), // a worker started inside its task's linked worktree
        ...(o.workflow ? { workflow: o.workflow, ...(o.workflow.intent === 'draft-sdd' ? { readOnly: true } : {}) } : {}),
        ...(o.sddParticipant ? { sddParticipant: o.sddParticipant, readOnly: true } : {}),
        ...(o.sddImplementationOwner ? { sddImplementationOwner: o.sddImplementationOwner } : {}),
        ...(o.atRoot === true ? { atRoot: true } : {}), // a task worker started in the projects folder: it picks the repos
        ...(Array.isArray(o.repoHints) && o.repoHints.length ? { repoHints: o.repoHints } : {}), // where the task's API paths are in the code
        ...(o.persistent === true ? { persistent: true } : {}), // a child in its own worktree/repo: kept, own depth
        ...(kind === 'chat' && !o.title ? { autoTitle: true } : {}), // the first user message names the chat
        createdAt: now,
        lastActivityAt: now,
      };
      checkWorktreeReservation(s);
      if (!isDir(cwd)) fail(409, 'Папка чата больше недоступна');
      if (kind === 'chat' && !dormant) {
        // Session settings are prepared by the admitted turn so its persisted input can be retried.
        try {
          fs.mkdirSync(registryDir(id), { recursive: true });
          const launcher = launchers[s.launcherId];
          if (!launcher.settingsChanged) launcher.prepare(turnCtx(s, agentCfg, '', modelSelection(s, agentCfg)));
        } catch (e) {
          try { fs.rmSync(runDir(id), { recursive: true, force: true }); } catch {}
          fail(500, `Не удалось подготовить файлы сессии: ${e.code || 'ошибка записи'}`);
        }
      }
      db.sessions.push(s);
      emit(s);
      if (!dormant && !s.branch) {
        git.currentBranch(cwd).then((b) => {
          if (b && find(id)) {
            s.branch = b;
            emit(s);
          }
        });
      }
      if (kind === 'terminal') {
        try {
          spawnPty(s, pty);
        } catch (e) {
          Object.assign(s, { status: 'error' });
          emit(s);
          fail(500, `Не удалось запустить терминал: ${e.message}`);
        }
      } else if (o.prompt) {
        api.deliver(id, { from: 'user', text: o.prompt, executionText: o.executionText, requestText: o.promptUserText });
      }
      return s;
    },

    /**
     * Answer to a permission card (headless: the CLI already denied, so the answer is a new message):
     * allow_once = next turn one approval mode more permissive, allow_session = the session keeps that mode, reject.
     */
    permission(sid, { permissionId, optionId, note } = {}) {
      const s = get(sid);
      if ((s.sddParticipant || documentationOnly(s)) && optionId !== 'reject') fail(403, 'Роль документации не допускает повышения полномочий');
      if (typeof permissionId !== 'string' || typeof optionId !== 'string') fail(400, 'нужны permissionId и optionId');
      if (note != null && typeof note !== 'string') fail(400, 'note: нужна строка');
      const msg = store.messages(sid).find((m) => m.kind === 'permission' && m.permission?.id === permissionId) || fail(404, `запрос разрешения ${permissionId} не найден`);
      const p = msg.permission;
      if (p.resolved) fail(409, `уже отвечено: ${p.resolved}`);
      if (planning() && !p.options.some(o => o.id === optionId && (o.id === 'reject' || o.kind?.startsWith('reject')))) fail(403, 'Режим планирования ограничивает разрешения чтением');
      if (!p.options.some((o) => o.id === optionId)) fail(400, `optionId — один из: ${p.options.map((o) => o.id).join(', ')}`);
      if (p.transport === 'acp') {
        // the agent holds its session/request_permission until this answer
        if (!acp.answer(sid, permissionId, optionId)) fail(409, 'агент больше не ждёт этого ответа');
        msg.permission = { ...p, resolved: optionId, choice: optionId, resolvedAt: Date.now(), answered: true };
        updateMessage(s, msg);
        if (s.delegatedPermissionId === permissionId) s.delegatedPermissionId = null;
        hooks.permissionSettled?.(s, permissionId, optionId);
        refreshWaiting(s);
        return s;
      }
      msg.permission = { ...p, resolved: optionId, choice: optionId, resolvedAt: Date.now(), answered: true };
      updateMessage(s, msg);
      const what = `${p.tool}${p.input != null ? ` ${inputSummary(p.input)}` : ''}`;
      let text;
      if (optionId === 'reject') text = `Не выполняй это (${p.tool}); найди другой путь или спроси.`;
      else {
        // the denied call goes on the allow-list (--allowed-tools): once = the next turn only, session = this chat
        const pattern = p.pattern || permissionPattern(p.tool, p.input);
        if (optionId === 'allow_session') s.allowedTools = [...new Set([...(s.allowedTools || []), pattern])];
        else if (optionId === 'allow_project') {
          // every turn of every session in this project (db.prefs.allowedToolsByWorkspace)
          db.prefs ||= {};
          const all = db.prefs.allowedToolsByWorkspace ||= {};
          all[s.workspaceId] = [...new Set([...(all[s.workspaceId] || []), pattern])];
          store.save();
        } else s.grantsOnce = [...new Set([...(s.grantsOnce || []), pattern])];
        // an edit tool in plan/default mode also needs a more permissive mode (auto-edit allows edits, never shell)
        const cur = s.approvalMode || config.agents[s.agent]?.approvalMode;
        if (EDIT_TOOLS.test(p.tool) && ['plan', 'default'].includes(cur)) {
          if (optionId !== 'allow_once') s.approvalMode = nextMode(s);
          else s.approvalOnce = nextMode(s);
        }
        text = `Разрешено: повтори ${what}`;
      }
      refreshWaiting(s);
      if (s.sddParticipant) return emit(s);
      return api.deliver(sid, { from: 'user', text: note?.trim() ? `${text}

${note.trim()}` : text });
    },

    openQuestion(sid, text, options, { optional = false, source = 'harness', authority, deferredUser = false } = {}) {
      const s = get(sid);
      if (store.messages(sid).filter((m) => m.question && !m.question.answered && !m.question.originSessionId).length >= 8) fail(409, 'Сначала закройте открытые вопросы этого чата');
      const msg = addMessage(s, {
        kind: 'question', question: { ...parseQuestion({ question: text, options, source }), source, ...(optional ? { optional: true } : {}),
          ...(authority ? { authority } : {}), ...(deferredUser ? { deferredUser: true } : {}) },
      });
      refreshWaiting(s);
      store.flush();
      return msg;
    },

    questionDeadline,

    completeRouteQuestion(sid, questionId, answer) {
      const s = get(sid);
      const msg = store.messages(sid).find((m) => m.id === questionId && m.question?.source === 'routing');
      if (!msg || msg.question.answered) return;
      msg.question = { ...msg.question, answered: true, answer, answeredBy: 'user', answeredAt: Date.now() };
      updateMessage(s, msg);
      refreshWaiting(s);
      store.flush();
    },

    expireQuestion(sid, questionId, resolved = 'expired') {
      const s = find(sid);
      if (!s) return;
      const msg = store.messages(sid).find((m) => m.id === questionId && m.question && !m.question.answered && !m.question.originSessionId);
      if (!msg) return;
      msg.question = { ...msg.question, answered: true, resolved };
      updateMessage(s, msg);
      if (s.pendingQuestion?.id === questionId) s.pendingQuestion = null;
      const parent = s.parentId && find(s.parentId);
      const mirror = parent && store.messages(parent.id).find((m) => m.question?.originQuestionId === questionId);
      if (mirror) {
        mirror.question = { ...mirror.question, answered: true, resolved };
        updateMessage(parent, mirror);
        refreshWaiting(parent);
      }
      refreshWaiting(s);
      store.flush();
      hooks.questionAnswered?.(s, questionId, resolved, msg.question.optional);
      endHeldQuestion(s, questionId);
      if (resolved === 'expired' && !s.archived && s.status !== 'stopped' && !s.report) startTurn(s);
    },

    mirrorQuestion(parentId, msg) {
      const s = get(parentId);
      if (store.messages(parentId).some((m) => m.question?.originQuestionId === msg.id)) return;
      addMessage(s, { kind: 'question', from: msg.sessionId, question: {
        ...msg.question, originQuestionId: msg.id, originSessionId: msg.sessionId, originTurn: msg.turn,
      } });
      refreshWaiting(s);
      store.flush();
    },

    answerQuestion(sid, { questionId, answer, expectedTurn, skip = false }, from = 'user', { agentMessage } = {}) {
      const s = get(sid);
      if (from !== 'user' && from !== s.parentId) fail(403, 'На вопрос может ответить пользователь или координатор этого чата');
      agentMessage = trustedAgentMessage(from, agentMessage);
      if ((!skip && (typeof answer !== 'string' || !answer.trim() || answer.length > 8000)) || (skip && answer != null)) fail(400, 'Нужен ответ на вопрос, до 8000 символов');
      const msg = store.messages(sid).find((m) => m.id === questionId && m.kind === 'question' && m.question && !m.question.originSessionId);
      if (!msg) fail(404, 'Вопрос не найден');
      if (msg.question.source === 'routing') fail(409, 'Ответьте через исходный чат продолжения');
      if (msg.turn !== expectedTurn) fail(409, 'Вопрос относится к другому ходу');
      const optional = msg.question.optional === true;
      if (skip && !optional) fail(400, 'Этот вопрос требует ответа');
      answer = skip ? null : answer.trim();
      if (msg.question.answered) {
        if (skip ? msg.question.resolved === 'skipped' : msg.question.answer === answer) return { answered: true, questionId };
        fail(409, 'Вопрос уже закрыт');
      }
      const decision = hooks.authorizeQuestionAnswer?.(s, msg, from, answer);
      if (!msg.question.optional && !msg.question.deferredUser && questionDeadline(msg) <= Date.now()) {
        api.expireQuestion(sid, questionId);
        fail(409, 'Срок ответа на вопрос истёк');
      }
      if (s.acpRecovery && !optional && !hooks.planRecoveryOwner?.(s)) fail(409, 'Ход прервался, проверьте состояние восстановления');
      const r = runtime(sid);
      const sameTurn = !optional && msg.question.source === 'harness' && hooks.takeAnswer?.(s, { questionId, text: answer, agentMessage });
      msg.question = { ...msg.question, answered: true, answer, ...(skip ? { resolved: 'skipped' } : {}), answeredBy: from, answeredAt: Date.now(),
        ...(agentMessage ? { agentMessage } : {}), ...(decision ? { decision } : {}) };
      updateMessage(s, msg);
      const parent = s.parentId && find(s.parentId);
      const mirror = parent && store.messages(parent.id).find((m) => m.question?.originQuestionId === questionId);
      if (mirror) {
        mirror.question = { ...mirror.question, answered: true, answer, ...(skip ? { resolved: 'skipped' } : {}), answeredBy: from, answeredAt: msg.question.answeredAt };
        updateMessage(parent, mirror);
        refreshWaiting(parent);
      }
      if (s.pendingQuestion?.id === questionId) s.pendingQuestion = null;
      hooks.questionAnswered?.(s, questionId);
      if (sameTurn) addMessage(s, { kind: 'user', text: answer, from, answerTo: questionId, ...(agentMessage ? { agentMessage } : {}) });
      else {
        const text = skip ? `[harness] Вопрос «${msg.question.text}» пропущен. questionId=${questionId}, turn=${expectedTurn}`
          : optional ? `[harness] Ответ на необязательный вопрос «${msg.question.text}». questionId=${questionId}, turn=${expectedTurn}\n${answer}`
            : `[harness] Ответ на вопрос «${msg.question.text}»:\n${answer}${decision ? `\nПроверено в плане ${decision.planId}, ревизия ${decision.revision}, вопрос ${questionId}.` : ''}`;
        s.queue.unshift({ id: newId('q'), from, text: agentMessage && !skip ? answer : text, at: Date.now(), answerTo: questionId,
          ...(agentMessage ? { agentMessage, executionText: text } : {}) });
        s.queued = s.queue.length;
        endHeldQuestion(s, questionId);
      }
      refreshWaiting(s);
      store.flush();
      emit(s);
      if (!r.running && !sameTurn && !s.waitingFor) startTurn(s);
      return { answered: true, questionId };
    },

    /** Queue a message for a chat session (starts a turn if idle) or type it into a terminal. */
    /** «Повторить»: continue a broken chat now (the automatic attempts start over). */
    revive(sid, { expectedAttemptId } = {}) {
      const s = get(sid);
      if (externalCli(s) || providerReserved(s)) fail(409, 'Владение CLI не подтверждено. Очередь сохранена');
      if (s.kind !== 'chat' || s.virtual) fail(400, 'продолжить можно только чат');
      const r = runtime(sid);
      if (s.continuedTo && find(s.continuedTo)) fail(409, 'Работа перенесена в другой чат');
      if (s.acpRecovery) return beginAcpRecovery(s, { expectedAttemptId });
      if (s.interrupted?.reason === 'unknown_result' || s.startBlocked === 'reconciliation') fail(409, 'Сначала сверьте результат инструмента в разделе восстановления');
      if (compressionPaused(s)) fail(409, 'Сжатие не завершено. Очередь сохранена. Отправьте команду сжатия или запустите очередь явно.');
      if (s.lastRecovery && s.status !== 'error') return { queued: false, attemptId: s.lastRecovery.attemptId };
      if (r.running && !r.closedEarly) fail(409, 'агент уже работает');
      if (s.startRetryNotBefore > Date.now()) fail(409, 'Провайдер ограничил частоту запуска. Дождитесь срока повтора.');
      const pendingStart = s.startBlocked || s.startRetryAt;
      s.startBlocked = null;
      s.startRetryAt = null;
      s.startRetryCount = 0;
      s.startFailStreak = 0;
      if (pendingStart && s.queue.length) {
        startTurn(s);
        return { queued: !r.running || admission.waiting(sid) };
      }
      const reason = s.revive?.reason || 'повтор вручную';
      s.revive = null;
      return continueTurn(s, reason);
    },

    readDelivery(sid, id, routeKey) {
      const session = find(continuityId(sid));
      const receipt = session && db.deliveryBySession?.[session.id]?.[deliveryKey(id)];
      if (!receipt || (routeKey !== undefined && receipt.routeKey !== routeKey)) return null;
      return { queued: receipt.state === 'queued', receipt: deliveryReceipt(receipt), wait: receipt.state === 'queued' ? queueWait(session, receipt.id) : null };
    },

    userInputRestriction,

    recordUserRequest(sid, { text, requestText, displayText, clientMessageId, deliveryMode = 'steer', routeKey, cut = false }) {
      const s = get(sid);
      const queueId = newId('q');
      const message = { kind: 'user', from: 'user', text, requestText: requestText ?? displayText ?? text,
        ...(displayText ? { displayText } : {}), queueId, deliveryState: 'completed' };
      if (clientMessageId == null) {
        addMessage(s, message);
        store.flush();
        return { queued: false };
      }
      const key = deliveryKey(clientMessageId);
      const records = deliveryRecords(s.id);
      const hash = deliveryHash(text, cut, deliveryMode);
      const prior = records[key];
      if (prior) {
        if (prior.hash !== hash || prior.routeKey !== routeKey && routeKey !== undefined) fail(409, 'Сообщение уже принято с другим содержимым');
        return api.readDelivery(sid, clientMessageId, routeKey);
      }
      const receipt = { key, hash, id: queueId, clientMessageId, at: Date.now(), state: 'completed', ...(routeKey ? { routeKey } : {}) };
      records[key] = receipt;
      addMessage(s, { ...message, clientMessageId });
      store.flush();
      return api.readDelivery(sid, clientMessageId, routeKey);
    },

    clearQuestionWake(sid, questionId) {
      const s = find(sid);
      if (!s?.questionWakes?.[questionId]) return;
      delete s.questionWakes[questionId];
      settleDeliveryItems(s.id, s.queue.filter(item => item.questionWake === questionId), 'cancelled');
      s.queue = s.queue.filter((item) => item.questionWake !== questionId);
      s.queued = s.queue.length;
      emit(s);
    },

    deliver(sid, { from = 'user', text, displayText, options, report = false, cut = false, clientMessageId, question = false, deliveryMode, executionText, routeKey, questionWake, internalDeliveryId, humanSteer = false, agentMessage, requestText, planUserInput, planTasks }) {
      const s = get(sid);
      if (from === 'user' && userInputRestriction(s)) fail(409, userInputRestriction(s));
      agentMessage = trustedAgentMessage(from, agentMessage);
      const important = agentMessage?.priority === 'important';
      if (agentMessage) internalDeliveryId ??= newId('agent', 9);
      if (s.sddParticipant && from !== 'harness') fail(409, 'Независимая попытка SDD выполняет только назначенный этап');
      if (documentationOnly(s) && from === 'user' && /^\s*\/[\w.:-]+(?=\s|$)/.test(text)) fail(409, 'Slash-команды доступны в обычном чате');
      if (questionWake && s.questionWakes?.[questionWake]) return (internalDeliveryId && api.readDelivery(sid, internalDeliveryId)) || { queued: true };
      checkWorktreeReservation(s);
      let manualQueue = deliveryMode === 'queue' || agentMessage?.priority === 'normal';
      const implicitMode = deliveryMode == null;
      if (s.virtual) fail(409, 'внутренний субагент — писать можно только в родительский чат');
      if (typeof text !== 'string' || !text.trim()) fail(400, 'нужен текст сообщения');
      deliveryMode ??= from === 'user' && !report && !question && !internalDeliveryId ? 'steer' : 'queue';
      if (deliveryMode !== 'queue' && deliveryMode !== 'steer') fail(400, 'deliveryMode: нужно queue или steer');
      if (from !== 'user' || report || question || text.trimStart().startsWith('/')) {
        deliveryMode = 'queue';
        if (from === 'user') manualQueue = true;
        cut = false;
      }
      const r = runtime(sid);
      if (from === 'user' && ((s.continuedTo && find(s.continuedTo)) || r.continuing)) {
        fail(409, 'Работа перенесена в другой чат или переносится сейчас');
      }
      if (s.kind === 'terminal') {
        if (!r.pty) fail(409, 'терминал не запущен');
        r.pty.write(`${text}\r`);
        return { queued: false };
      }
      if (report && from !== 'user' && clientMessageId == null) {
        const passiveReceipt = internalDeliveryId && store.messages(s.id).some((message) => message.clientMessageId === internalDeliveryId &&
          message.from === from && (from === 'harness' || message.teamIntent === 'report') && !message.deliveryState);
        if (passiveReceipt || s.archived || s.status === 'stopped' || agentMessage && (s.stopping || s.report)) {
          if (!passiveReceipt) addMessage(s, { kind: 'user', text, from, ...teamMessageFields(s, { from, report, agentMessage }, r.turn),
            ...(internalDeliveryId ? { clientMessageId: internalDeliveryId } : {}) });
          store.commitTranscript(s.id);
          return { queued: false, recorded: true };
        }
      }
      let receipt;
      if (internalDeliveryId) {
        if ((!agentMessage && from !== 'harness') || clientMessageId != null) fail(400, 'Внутренняя доставка доступна только Harness');
        clientMessageId = internalDeliveryId;
      }
      if (cut && clientMessageId == null) clientMessageId = newId('cut');
      if (clientMessageId != null) {
        if (from !== 'user' && !internalDeliveryId) fail(400, 'clientMessageId разрешён для пользовательского сообщения');
        const key = deliveryKey(clientMessageId);
        const hash = deliveryHash(text, cut, deliveryMode, agentMessage);
        const records = deliveryRecords(sid);
        const prior = records[key];
        if (prior) {
          if (routeKey !== undefined && prior.routeKey !== routeKey) fail(409, 'ID уже принадлежит другой доставке');
          const legacy = implicitMode && deliveryMode === 'steer' && prior.hash === deliveryHash(text, cut, 'queue');
          if (prior.hash !== null && prior.hash !== hash && !legacy) fail(409, 'Сообщение с этим clientMessageId уже принято с другим содержимым');
          return { queued: prior.state === 'queued', receipt: deliveryReceipt(prior), wait: prior.state === 'queued' ? queueWait(s, prior.id) : null };
        }
        receipt = { key, hash, id: newId('q'), clientMessageId, at: Date.now(), state: 'queued', ...(routeKey ? { routeKey } : {}) };
      }
      const result = (fields) => receipt ? { ...fields, queued: receipt.state === 'queued', receipt: deliveryReceipt(receipt), wait: receipt.state === 'queued' ? queueWait(s, receipt.id) : null } : fields;
      function enqueue() {
        const mode = from === 'user' && !question && !questionWake && !report && !s.parentId &&
          typeof requestText === 'string' && autonomyDirective(requestText);
        if (report && !agentMessage) s.queue = s.queue.filter(q => !(q.report && q.from === from && !q.clientMessageId));
        // work for a hidden chat brings it back: a settled helper its parent re-tasked worked archived, unseen, and its
        // pending «archive once settled» would have archived it again with this very message still queued (dropped)
        const old = { archived: s.archived, archivedAt: s.archivedAt, archiveSource: s.archiveSource, archiveOnSettle: s.archiveOnSettle,
          autonomy: s.autonomy, autonomySetAt: s.autonomySetAt };
        if (mode) Object.assign(s, { autonomy: mode, autonomySetAt: Date.now() });
        if (s.archived || s.archiveOnSettle) Object.assign(s, { archived: false, archivedAt: null, archiveSource: null, archiveOnSettle: false });
        const item = { id: receipt?.id ?? newId('q'), from, text, ...(displayText ? { displayText } : {}), ...(executionText ? { executionText } : {}), at: receipt?.at ?? Date.now(), ...(options ? { options } : {}), ...(report ? { report: true, intent: 'report' } : question ? { intent: 'question' } : {}), ...(cut ? { cut: true } : {}), ...(deliveryMode === 'steer' ? { deliveryMode } : {}), ...(receipt ? { clientMessageId } : {}), ...(questionWake ? { questionWake } : {}) };
        if (from === 'user' && requestText) item.requestText = requestText;
        if (agentMessage) item.agentMessage = agentMessage;
        if (planUserInput) item.planUserInput = planUserInput;
        const userSteer = humanSteer && from === 'user' && deliveryMode === 'steer' && !cut && !questionWake && !options && !report && !question;
        if (from === 'harness' && report && internalDeliveryId && planTasks) item.planTasks = planTasks;
        if ((userSteer || important) && !displayText && !executionText &&
            r.running && !r.selfTurn && !r.closedEarly && !r.stopRequested && !r.compressing &&
            !r.recoveringAcp && !s.waitingFor && !s.acpRecovery && !s.interrupted && s.startBlocked !== 'reconciliation' && !/(?:^|\r?\n)Вложения:\s*\r?\n/.test(text) &&
            !text.includes(attachmentsDir(s.id)) && !/data:(?:image|audio|video)\//i.test(text) &&
            Buffer.byteLength(JSON.stringify(text)) <= STEER_REPLY_BYTES &&
            (s.investigationOnly ? !authorizesInvestigationEdit(text) : !investigationRequest(text))) {
          item.inBandTurn = r.turn;
        }
        const beforeCompression = new Set(s.compression?.queuedBefore);
        const boundary = cut ? (s.queue[0]?.steer?.checkpoint || s.queue[0]?.interruptTurn === r.turn ? 1 : 0) : deliveryMode === 'steer' || important
          ? s.queue.findIndex((q) => !q.answerTo && !q.cut && !q.steer?.checkpoint &&
            (!priorityMessage(q) || beforeCompression.has(q.id))) : -1;
        s.queue.splice(boundary < 0 ? s.queue.length : Math.max(boundary, s.queue[0]?.recoveryReadOnly ? 1 : 0), 0, item);
        if (questionWake) {
          (s.questionWakes ||= {})[questionWake] = true;
        }
        if (!receipt && !cut && !questionWake && !mode) return item;
        const records = deliveryRecords(sid);
        if (receipt) records[receipt.key] = receipt;
        try {
          store.commitDb();
        } catch {
          s.queue.splice(s.queue.indexOf(item), 1);
          Object.assign(s, old);
          if (questionWake) delete s.questionWakes[questionWake];
          if (receipt) delete records[receipt.key];
          fail(503, 'Не удалось сохранить сообщение. Повторите отправку.');
        }
        return item;
      }
      if (externalCli(s) || providerReserved(s) || s.acpRecovery || s.interrupted?.reason === 'unknown_result' || s.startBlocked === 'reconciliation' || s.startRetryNotBefore > Date.now() ||
          s.startRetryAt > Date.now() && from !== 'user' || (s.status === 'stopped' && from !== 'user') || r.stopRequested && !r.cutAt) {
        if (from === 'user' && r.stopRequested && !r.cutAt && !s.acpRecovery && !r.compressing) r.resumeAfterStop = true;
        if (from === 'user' && s.interrupted?.dismissedAt) delete s.interrupted.dismissedAt;
        enqueue();
        s.queued = s.queue.length;
        emit(s);
        store.flush();
        return result({ queued: true });
      }
      if (s.waitingFor === 'answer' || s.waitingFor === 'permission') {
        enqueue();
        s.queued = s.queue.length;
        emit(s);
        return result({ queued: true });
      }
      if (!r.compressing && !report && typeof options?.midTurn === 'function' && r.running && !r.closedEarly) {
        try { options.midTurn(); } catch (e) { console.error('[sessions] midTurn failed:', e); }
      }

      if (s.interrupted) s.interrupted = null; // continued
      if (from === 'user' && !r.running && s.startRetryAt) s.startRetryAt = null;
      if (s.autoTitle && from === 'user') {
        s.title = titleFrom(displayText ? clipboardLabelText(displayText) : text) || s.title;
        delete s.autoTitle;
      }
      const item = enqueue();
      if (from === 'user' && !internalDeliveryId && s.startBlocked === 'manual' && s.startFailStreak < START_STREAK_MAX && isDir(s.cwd)) {
        s.startBlocked = null;
      }
      const canRelease = important || (!report && !question && !manualQueue);
      const released = !r.compressing && r.running && canRelease
        ? hooks.personWrote?.(s) : false;
      if (!r.closedEarly && !r.compressing && canRelease && released === false) armSteer(s, item.id);
      // «Сразу агенту»: the message ends the step it found and opens the next turn — what was queued before it follows in
      // the turn after. The person asks for the cut itself: nothing is cut otherwise.
      if (cut && from === 'user' && r.running) {
        s.queued = s.queue.length;
        emit(s);
        return result({ queued: true, cut: cutStep(sid, item.id) });
      }
      if (!r.running) {
        // its own turn takes this message; one that is already starting (startTurn marked it running) reads the queue
        // after, and this message goes with the next turn
        const idle = s.queue.length === 1;
        startTurn(s);
        return result({ queued: !idle || admission.waiting(sid) });
      }
      s.queued = s.queue.length;
      if (r.closedEarly) {
        // background sub-agents inside the lingering process: it is kept as their host and the message starts its turn
        if (liveBackgrounds(sid).length) {
          keepBackgroundHost(s, r);
          startTurn(s);
          emit(s);
          return result({ queued: false });
        }
        armLinger(s);
      }
      emit(s);
      return result({ queued: true });
    },

    deliveryStatus(sid, id) {
      return api.readDelivery(sid, id) ?? fail(404, 'Сервер пока не принял сообщение');
    },

    cancelDelivery(sid, id, routeKey) {
      const s = get(continuityId(sid));
      if (routeKey !== undefined && !api.readDelivery(s.id, id, routeKey)) fail(409, 'Не удалось подтвердить принадлежность квитанции маршруту');
      const i = s.queue.findIndex((item) => item.clientMessageId === id);
      return { receipt: deliveryReceipt(cancelDelivery(s, id, i)) };
    },

    releaseDueSteer(sid, scopedWait) {
      const s = find(sid);
      return s ? releaseDueSteer(s, scopedWait) : false;
    },

    /** A queued message taken back before the agent got it (DELETE /api/sessions/:id/queue/:qid). */
    unqueue(sid, qid) {
      const s = get(sid);
      const i = (s.queue || []).findIndex((q) => q.id === qid);
      if (i < 0) fail(404, 'этого сообщения уже нет в очереди — агент его получил');
      const item = s.queue[i];
      if (item.clientMessageId) {
        cancelDelivery(s, item.clientMessageId, i);
        return s;
      }
      s.queue.splice(i, 1);
      s.queued = s.queue.length;
      try { store.commitDb(); } catch {
        s.queue.splice(i, 0, item);
        s.queued = s.queue.length;
        fail(503, 'Отмена пока не сохранена');
      }
      return emit(s);
    },

    /**
     * The queue goes now (POST /api/sessions/:id/queue/send): after a failed turn without a new message; with `interrupt`
     * the running turn is stopped and the queue starts the next one at once (the context stays: --resume).
     */
    sendQueue(sid, { interrupt = false, targetId, expectedTurn } = {}) {
      const s = get(sid);
      if (userInputRestriction(s)) fail(409, userInputRestriction(s));
      if (s.plan && hooks.frozenPlanAttempt?.(s)) fail(409, 'Ход узла завершён. Новый запуск требует допуска плана');
      if (externalCli(s) || providerReserved(s)) fail(409, 'Владение CLI не подтверждено. Очередь сохранена', { wait: 'cli_ownership' });
      const r = runtime(sid);
      const targeted = targetId != null;
      if (targeted && !interrupt) fail(400, 'targetId требует interrupt');
      const target = targeted ? s.queue?.find(item => item.id === targetId && item.from === 'user' && item.deliveryMode === 'steer') : null;
      if (targeted && (!target || (expectedTurn != null && expectedTurn !== r.turn))) fail(409, 'Уточнение больше не ожидает в этом ходе');
      if (target?.interruptTurn === r.turn) return s;
      if (!s.queue?.length) fail(409, 'очередь пуста');
      if (s.acpRecovery) fail(409, 'Очередь сохранена. Сначала завершите сверку ACP.', { wait: 'recovery' });
      if (s.interrupted?.reason === 'unknown_result' || s.startBlocked === 'reconciliation') fail(409, 'Очередь сохранена. Сначала сверьте результат предыдущего хода.', { wait: 'review' });
      if (s.waitingFor) fail(409, 'Очередь сохранена. Сначала завершите ожидаемое действие.', { wait: s.waitingFor });
      if (s.startRetryAt > Date.now()) fail(409, 'Очередь сохранена. Ожидается повтор запуска.', { wait: 'retry' });
      if (r.stopRequested) fail(409, 'Очередь сохранена. Дождитесь остановки.', { wait: 'stop' });
      if (s.continuedTo && find(s.continuedTo)) fail(409, 'Работа перенесена в другой чат');
      if (target) {
        if (!r.running || r.closedEarly || r.selfTurn || r.compressing) fail(409, 'Текущий ход уже заканчивается или не принимает прерывание');
        if (s.queue.some(item => item.interruptTurn === r.turn) ||
            (r.cutTimer && s.queue.some(item => item.id === r.cutTarget))) fail(409, 'Другое сообщение уже ждёт безопасной границы');
        const before = s.queue;
        const previousCut = target.cut;
        target.cut = true;
        target.interruptTurn = r.turn;
        s.queue = [target, ...before.filter(item => item !== target)];
        try { store.commitDb(); } catch {
          target.cut = previousCut;
          delete target.interruptTurn;
          s.queue = before;
          fail(503, 'Не удалось сохранить выбранное уточнение');
        }
      }
      if (r.running) {
        if (!interrupt) return emit(s); // it goes by itself after the current step
        if (!r.compressing && !r.closedEarly) hooks.personWrote?.(s);
        cutStep(sid, (target ?? s.queue[0]).id);
        return emit(s);
      }
      if (compressionPaused(s)) {
        s.compression = null;
        s.compressedAtHighUsage = true; // explicit send: skip the failed automatic compression
      }
      s.modelBlocked = false;
      s.rejectedLaunchModel = null;
      s.sandboxBlocked = false;
      s.startBlocked = null;
      delete s.sandboxFailure;
      startTurn(s);
      return emit(s);
    },

    stop(sid, { shutdown = false } = {}) {
      const s = get(sid);
      if (externalCli(s) && !runtime(sid).running) fail(409, 'Внешний CLI можно остановить только из его терминала');
      if (s.virtual) fail(409, 'внутренний субагент останавливается вместе с родительским чатом');
      const r = runtime(sid);
      r.shutdownStop = shutdown && r.running;
      const queuedExecution = admission.cancel(sid);
      if (queuedExecution && !r.running) { s.status = 'stopped'; store.commitDb(); }
      hooks.stopRequested?.(s);
      revokeMcpAttempt(s, r);
      r.resumeAfterStop = false;
      if (s.interrupted?.reason !== 'unknown_result') s.interrupted = null;
      r.cancelPrepared = false;
      if (r.running && r.compressing) {
        s.compression.state = 'stopped';
        s.stopping = true;
        try { store.commitDb(); } catch { store.save(); }
      }
      if (s.workerMcpRequest) {
        s.workerMcpResult = { ...s.workerMcpRequest, state: 'limited', reason: 'Исполнитель остановлен.',
          assignmentRevision: s.mcpAssignmentRevision ?? 0 };
        s.workerMcpRequest = null;
        addMessage(s, { kind: 'system', text: 'Остановка исполнителя отменила ожидающее назначение MCP.' });
      }
      if (s.kind === 'terminal') {
        killPty(r.pty);
        return s;
      }
      if (s.acpRecovery) {
        s.acpRecovery.cancelled = true;
        s.acpRecovery.resumePreparing = false;
        try { store.commitDb(); } catch { store.save(); }
      }
      s.queued = s.queue.length;
      s.startRetryAt = null; // nothing left to start: no «повтор через …» countdown either
      // a scheduled continue fires on `revive.due`: dropping it is what actually stops the automatic attempt
      if (s.revive) s.revive = null;
      // its background sub-agents of the CLI stop with it: their rows leave «в работе» (the process goes, if still there)
      if (liveBackgrounds(sid).length) {
        endBackgrounds(s, 'Остановлено пользователем', 'stopped');
        if (r.closedEarly) r.handle?.terminate?.('post_result_linger');
      }
      if (r.selfTurn) { acp.cancelIdle(sid); endSelfTurn(sid); } // a turn it took by itself: cancelled too
      for (const h of r.bgHosts || []) h.terminate?.('post_result_linger'); // the processes kept for them go too
      hooks.waitAbandoned?.(s);
      if (!r.running) {
        if (s.interrupted?.reason !== 'unknown_result') s.interrupted = null;
        s.status = 'stopped';
        if (s.waitingFor === 'answer') cancelPending(s, { keepOptional: true });
      }
      if (r.running && r.closedEarly) {
        r.stopRequested = true;
        s.stopping = true;
        s.status = 'stopped';
        emit(s);
        store.flush();
        r.handle?.terminate?.('post_result_linger');
        return s;
      }
      if (r.running) {
        r.stopRequested = true;
        if (s.waitingFor === 'answer') cancelPending(s, { keepOptional: true });
        hooks.cancelWaits?.(s);
        r.cutAt = null;
        r.reviveKill = null;
        r.pausedForAnswer = false;
        clearInterval(r.cutTimer);
        r.cutTimer = null;
        s.stopping = true;
        store.flush(); // record Stop before an interrupted shutdown can offer the turn again
        r.handle?.stop();
        if (r.handle && !r.handle.pid) acp.drop(sid); // an ACP process still starting cannot be cancelled: it goes
        r.slotWake?.();
        if (sessionTransport(s) !== 'acp') s.status = 'stopped';
      }
      emit(s);
      store.flush();
      return s;
    },

    mcpAttempt(sid) {
      const session = typeof sid === 'string' && find(sid);
      if (!session || session.archived || session.virtual || session.continuityRootId) return null;
      const r = rt.get(sid);
      if (!r?.mcpActive || r.stopRequested) return null;
      if (r.mcpLegacy) return { legacy: true };
      if (!validMcpLease(session.mcpLease)) return null;
      return { id: session.mcpLease.id, processId: r.mcpProcess };
    },
    reserveSteerReply,

    workerLiveness: (sid) => reconcileWorker(get(sid)),

    /** harness-mcp of this session asked for its tools: GigaCode connected the harness's MCP server. */
    mcpSeen(sid) {
      if (sid && find(sid)) {
        const s = find(sid);
        runtime(sid).mcpAt = Date.now();
        const harness = s.mcpStatus?.find((item) => item.name === 'harness');
        if (harness) harness.status = 'connected';
        if (harnessLink(s, 'connected', 'scoped_mcp_call')) {
          void Promise.allSettled(api.children(sid).filter((child) => !child.virtual).map(reconcileWorker));
        }
      }
    },

    cancelRetry(sid) {
      const s = get(sid);
      const scheduled = !!(s.startRetryAt || s.revive?.due);
      if (scheduled) {
        s.startRetryAt = null;
        s.startRetryNotBefore = null;
        s.revive = null;
        s.startBlocked = 'cancelled';
        emit(s);
        store.flush();
      }
      return { ...s, retryCancellation: scheduled ? 'cancelled' : 'not_scheduled' };
    },

    async continueInNewChat(sid, { branch = false } = {}) {
      const s = get(sid);
      if (s.kind !== 'chat' || s.virtual) fail(400, 'Выберите самостоятельный чат агента');
      if (!branch) {
        if (externalCli(s)) fail(409, 'Владение CLI не подтверждено. Можно создать независимое ответвление');
        if (s.acpRecovery) beginAcpRecovery(s);
        else if (!runtime(s.id).running && s.status === 'error') api.revive(sid);
        return s;
      }
      if (s.parentId || s.readOnly || s.role === 'reviewer') fail(400, 'Выберите самостоятельный чат агента');
      if (s.orchestrationPlan && !s.orchestrationPlan.settledAt) fail(409, 'План нужно продолжить в чате его координатора');
      const r = runtime(sid);
      if (r.running || r.continuing || s.bgShells?.length || liveBackgrounds(sid).length) {
        fail(409, 'Дождитесь окончания хода и фоновых операций');
      }
      r.continuing = true;
      try {
        const transcript = store.messages(sid);
        if (!transcript.length && !s.queue.length) fail(400, 'В чате пока нет сообщений для ответвления');
        const tree = await inspectContinuationTree(s.cwd);
        if (find(sid) !== s || r.running || s.bgShells?.length || liveBackgrounds(sid).length) fail(409, 'Исходный чат изменился во время подготовки');
        const checkpoint = continuationCheckpoint(s, transcript, tree);
        const evidence = redactHistory(continuationEvidence(checkpoint, s, transcript));
        const next = await api.create({
          kind: 'chat', agent: s.agent, cwd: s.cwd, workspaceId: s.workspaceId, includeDirs: s.includeDirs,
          branch: tree.branch, autoIncludeDirs: true, model: s.model, approvalMode: s.approvalMode, title: `Ответвление · ${s.title}`,
        });
        next.continuation = checkpoint;
        next.branchedFrom = { sessionId: s.id, turn: checkpoint.sourceTurn };
        addMessage(next, { kind: 'system', text: evidence });
        store.flush();
        return emit(next);
      } finally {
        r.continuing = false;
      }
    },

    async restart(sid, { keepContext = false } = {}) {
      const s = get(sid);
      if (externalCli(s)) fail(409, 'Владение CLI не подтверждено. Можно создать независимое ответвление');
      checkWorktreeReservation(s);
      const r = runtime(sid);
      if (r.running && r.compressing) fail(409, 'Дождитесь окончания сжатия контекста или остановите его');
      if (s.acpRecovery) return beginAcpRecovery(s);
      if (keepContext && s.kind === 'chat') {
        // «Переподключить MCP»: a new agent process (its MCP servers start again) on the SAME CLI session — ACP loads it
        // with session/load, headless resumes it with --resume. A running turn is cut and continued in the new process.
        if (s.virtual) fail(409, 'внутренний субагент перезапускается вместе с родительским чатом');
        // a turn still waiting for its start slot has no process yet: it starts a fresh one anyway
        if (r.running && r.handle) {
          revokeMcpAttempt(s, r);
          r.reviveKill = 'перезапуск агента: MCP-серверы подключаются заново';
          r.handle.stop();
          if (!(s.queue || []).some(isContinue)) s.queue.push({ id: newId('q'), from: 'harness', at: Date.now(), text: CONTINUE('агент перезапущен, MCP-серверы подключены заново') });
        }
        acp.drop(sid);
        addMessage(s, { kind: 'system', text: '↻ Агент перезапущен: MCP-серверы подключаются заново, контекст чата и сессии CLI сохранён.' });
        return emit(s);
      }
      if (s.kind === 'terminal') {
        const pty = await loadPty();
        const old = r.pty;
        r.pty = null; // detach the old onExit handler before killing
        killPty(old);
        spawnPty(s, pty);
      } else if (!r.running) {
        // a fresh CLI session rather than --resume: the next turn's process reads settings.json and the MCP servers
        // again (the person has just changed them). The chat keeps its transcript; the old CLI record is not adopted.
        if (s.externalSessionId) ignoreCli(s);
        s.externalSessionId = null;
        delete s.acpEvicted;
        s.status = 'idle';
        acp.drop(sid);
        emit(s);
      }
      return s;
    },

    /** Archive a chat without deleting its transcript or worktree. */
    archiveSettled(sid, { source = 'inactivity', held = retainedWorkSessions(db) } = {}) {
      const s = find(sid);
      if (!s || s.archived || !settledWorkSession(s) || runtime(sid).running || runtime(sid).pty || held.has(sid)) return false;
      api.archive(sid, true, { source });
      return true;
    },

    archive(sid, archived = true, { stop = false, source = 'manual' } = {}) {
      const s = get(sid);
      const r = runtime(sid);
      const live = (r.running && !r.closedEarly) || !!r.pty;
      if (archived && live && !stop) fail(409, 'сессия работает — остановите её или передайте stop: true');
      if (archived && (live || r.closedEarly)) api.stop(sid); // a process lingering after result is ended
      if (!!s.archived !== archived) {
        const settledParent = settledWorkSession(s) || (s.status === 'idle' && !!s.finishedAt);
        const held = archived && source !== 'parent' && settledParent && !s.waitingFor && !s.queue?.length && !s.openQuestionCount
          ? retainedWorkSessions(db) : null;
        Object.assign(s, { archived, archivedAt: archived ? Date.now() : null, archiveSource: archived ? source : null });
        if (archived) {
          cancelPending(s);
          hooks.sessionGone?.(s, 'archived');
          ignoreCli(s);
        }
        emit(s);
        if (held) for (const child of db.sessions) {
          const owners = workParents(child);
          if (owners.length === 1 && owners[0] === sid) api.archiveSettled(child.id, { source: 'parent', held });
        }
      }
      return s;
    },

    /**
     * sessions.purgeArchivedDays (default 0, off): chats archived longer ago are deleted with their transcript and
     * run folder — never a pinned one or one a task that is not done still names. Run folders of sessions that no longer
     * exist (a crash between the two writes) go too, once a day old.
     */
    purge(now = Date.now()) {
      const days = Number(config.sessions?.purgeArchivedDays ?? 0);
      if (!(days > 0)) return { sessions: 0, orphans: 0 };
      const held = retainedWorkSessions(db);
      const cutoff = now - days * 86400000;
      let n = 0;
      for (const s of db.sessions.filter((x) => x.archived && !x.virtual && !x.pinnedAt && (x.archivedAt || x.lastActivityAt || 0) < cutoff)) {
        if (!find(s.id) || externalCli(s) || runtime(s.id).running || runtime(s.id).pty || held.has(s.id) || hooks.claimHeldOnRemoval?.(s)) continue;
        api.remove(s.id, { force: true });
        n++;
      }
      const known = new Set(db.sessions.map((x) => x.id));
      let orphans = 0;
      try {
        for (const name of fs.readdirSync(path.join(store.dataDir, 'runs'))) {
          const dir = path.join(store.dataDir, 'runs', name);
          if (known.has(name) || held.has(name) || !/^s_\w+$/.test(name) || now - fs.statSync(dir).mtimeMs < 86400000) continue;
          fs.rmSync(dir, { recursive: true, force: true });
          orphans++;
        }
      } catch {} // no runs folder yet
      if (n || orphans) console.log(`[harness] purged ${n} archived session(s), ${orphans} leftover run folder(s)`);
      return { sessions: n, orphans };
    },

    /**
     * sessions.autoArchiveDays (0 = off): idle chats with nothing pending and exited terminals older than N days are
     * archived; never one that runs, waits for an answer, was interrupted, owns an in-progress task or leads live workers.
     */
    autoArchive(now = Date.now()) {
      const days = Number(config.sessions?.autoArchiveDays ?? 7);
      if (!(days > 0)) return 0;
      const cutoff = now - days * 86400000;
      const held = retainedWorkSessions(db);
      let n = 0;
      for (const s of db.sessions.filter((x) => !x.archived && !x.virtual && (x.lastActivityAt || 0) < cutoff)) {
        const r = runtime(s.id);
        const idle = s.kind === 'terminal' ? s.status === 'exited' && !r.pty : !r.running && s.status !== 'running';
        if (!idle || held.has(s.id) || workParents(s).some(id => find(id) && !find(id).archived)) continue;
        api.archive(s.id, true, { source: 'inactivity' });
        n++;
      }
      if (n) console.log(`[harness] auto-archived ${n} inactive session(s)`);
      return n;
    },

    remove(sid, { force = false } = {}) {
      const s = get(sid);
      if (externalCli(s)) fail(409, 'Сессия принадлежит внешнему CLI');
      const r0 = runtime(sid);
      if (hooks.claimHeldOnRemoval?.(s)) fail(409, 'Сначала завершите фоновую запись или сверьте исход попытки');
      if (!force && ((r0.running && !r0.closedEarly) || r0.pty)) fail(409, 'сессия работает — остановите её или удалите с ?force=1');
      for (const v of db.sessions.filter((x) => x.virtual && x.parentId === sid)) api.remove(v.id, { force: true });
      admission.cancel(s.id);
      hooks.sessionGone?.(s, 'removed');
      ignoreCli(s);
      const r = runtime(sid);
      clearInterval(r.registryTimer);
      clearInterval(r.bgTimer); // a removed chat watches nothing
      r.bgTimer = null;
      r.handle?.stop();
      const p = r.pty;
      r.pty = null;
      killPty(p);
      acp.drop(sid);
      db.sessions = db.sessions.filter((x) => x.id !== sid);
      if (db.deliveryBySession) delete db.deliveryBySession[sid];
      if (db.acpInFlight) delete db.acpInFlight[sid];
      rt.delete(sid);
      store.removeSessionFiles(sid);
      // the process may still hold stderr.log for a moment; settings.json goes first
      for (const f of ['settings.json', 'mcp.json']) fs.rmSync(path.join(runDir(sid), f), { force: true });
      git.removeDir(runDir(sid));
      store.save();
      bus.send({ t: 'session.del', id: s.id });
    },

    /** strict false (internal callers): an includeDirs entry that no longer exists is dropped, not a 400. */
    patch(sid, p, { strict = true } = {}) {
      const s = get(sid);
      if ('autonomy' in p) {
        if (s.kind !== 'chat' || s.parentId || s.virtual) fail(403, 'Самостоятельность задаётся в ведущем чате');
        if (!autonomyModes.has(p.autonomy)) fail(400, 'Самостоятельность: consult, independent или no_questions');
      }
      for (const k of ['title', 'approvalMode', 'model']) if (k in p && p[k] !== null && typeof p[k] !== 'string') fail(400, `${k}: нужна строка`);
      for (const k of ['autoReport', 'archived', 'stop', 'dismissed', 'pinned']) if (k in p && typeof p[k] !== 'boolean') fail(400, `${k}: нужно true или false`);
      if ('approvalMode' in p) {
        const cfg = config.agents[s.agent] ?? {};
        const policy = approvalPolicy(s);
        const requested = p.approvalMode || cfg.approvalMode || 'default';
        const delegated = policy.scope === 'delegated';
        checkMode(cfg, delegated ? requested : p.approvalMode);
        if (policy.scope === 'restricted' && !policy.options.includes(p.approvalMode)) {
          fail(409, 'Доступ ограничен ролью или профилем этого агента.');
        }
        const effective = routedApprovalMode(requested);
        if (delegated && cfg.approvalModes?.length && !policy.options.includes(requested)) {
          fail(409, `Профиль агента не поддерживает режим «${effective}», необходимый координатору.`);
        }
        const prior = { approvalMode: s.approvalMode, delegatedApprovalMode: s.delegatedApprovalMode };
        s.approvalMode = delegated ? effective : p.approvalMode || null;
        if (delegated) s.delegatedApprovalMode = requested;
        try { store.commitDb(); } catch (error) { Object.assign(s, prior); throw error; }
      }
      // «Убрать из «Ждут вас»»: its error / cut turn is seen; a newer one brings it back (lastActivityAt moves past it)
      if ('dismissed' in p) s.dismissedAt = p.dismissed ? Date.now() : null;
      // «Закрепить вверху»: the sidebar's «Закреплённые», in the order they were pinned
      if ('pinned' in p) s.pinnedAt = p.pinned ? Date.now() : null;
      if ('archived' in p) api.archive(sid, p.archived, { stop: p.stop === true });
      if (p.title?.trim()) {
        s.title = p.title.trim();
        if (s.plan) s.planTitleAuto = false;
        delete s.autoTitle;
      }
      if ('model' in p) {
        s.model = p.model || null;
        s.userModelOverride = s.model;
        s.modelGrade = null;
        s.adaptiveModel = false;
        s.modelBlocked = false;
        s.modelBlockedBeforePrompt = false;
        s.rejectedLaunchModel = null;
        s.startRetryAt = s.startRetryNotBefore > Date.now() ? s.startRetryNotBefore : null;
        for (const item of s.queue ?? []) delete item.modelTried;
        s.contextLimit = contextLimit(s);
      }
      if ('autoReport' in p) s.autoReport = p.autoReport;
      if ('autonomy' in p) Object.assign(s, { autonomy: p.autonomy, autonomySetAt: Date.now() });
      if ('includeDirs' in p) s.includeDirs = normalizeIncludeDirs(p.includeDirs, s.cwd, strict); // applies from the next turn
      if ('allowedTools' in p) {
        if (!Array.isArray(p.allowedTools) || p.allowedTools.some((x) => typeof x !== 'string' || !x.trim())) fail(400, 'allowedTools: нужен массив непустых строк');
        s.allowedTools = [...new Set(p.allowedTools.map((x) => x.trim()))];
      }
      emit(s);
      // messages left queued by a turn that could not start (e.g. unknown model) go once another model is picked
      if ('model' in p && s.kind === 'chat' && s.queue?.length && !runtime(sid).running) {
        if (s.startRetryAt > Date.now()) armStartRetry(s);
        else startTurn(s);
      }
      return s;
    },

    logTail(sid) {
      const s = get(sid);
      if (s.kind === 'terminal') return { text: store.termLog(sid).slice(-64 * 1024) };
      try {
        const isAcp = sessionTransport(s) === 'acp';
        const acpFile = path.join(runDir(sid), 'acp.err.txt');
        const file = isAcp && fs.existsSync(acpFile) ? acpFile : path.join(runDir(sid), 'stderr.log');
        const size = fs.statSync(file).size;
        const fd = fs.openSync(file, 'r');
        const len = Math.min(size, 64 * 1024);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        fs.closeSync(fd);
        return { text: stripVTControlCharacters(buf.toString('utf8')) };
      } catch {
        return { text: '' };
      }
    },

    termInput(sid, data) {
      if (typeof data === 'string') runtime(sid).pty?.write(data);
    },
    termResize(sid, cols, rows) {
      const r = runtime(sid);
      if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) return;
      r.cols = cols;
      r.rows = rows;
      try { r.pty?.resize(cols, rows); } catch {}
    },
    termReplay: (sid) => store.termLog(sid),

    /**
     * After a restart (once hooks are installed): re-attach turns whose pid is still the same process, drain the
     * others from their files, send persisted deliveries of idle chats, respawn terminals.
     */
    async resumeRuns() {
      try { migrateLegacyContinuity(); } catch (e) { console.error('[sessions] legacy continuity:', e.message); }
      const runs = toReattach.splice(0);
      const identity = await Promise.all(runs.map((s) => processIdentity(s.pid, s.pidStartedAt).catch(() => 'unverifiable')));
      const ours = identity.map((state) => state === 'verified_running');
      for (let i = 0; i < runs.length; i++) {
        const s = runs[i];
        if (!s.pid) continue;
        s.workerLiveness = { state: identity[i], reason: 'reattach_pid', attemptId: attemptIdentity(s) };
      }
      const drains = runs.map((s, i) => (find(s.id) ? reattach(s, ours[i]) : null));
      await Promise.all(drains.filter((d, i) => d && !ours[i])); // not adopted: only the file is read, at once
      const cut = db.sessions.filter((s) => !recoveringPlanChats.has(s.id) && s.interrupted && s.interrupted.at >= startupAt && !s.interrupted.queued);
      const protectedLeads = new Set(db.sessions.filter((s) => !recoveringPlanChats.has(s.id) &&
        (s.interrupted?.reason === 'unknown_result' || s.acpRecovery?.reason === 'unknown_delivery'))
        .map((s) => leadOf(s).id));
      if (cut.length) {
        // counted as the recovery dialog lists them: one per lead agent, its cut sub-agents with it
        const groups = recoveryGroups(cut.filter((s) => !s.virtual));
        const subs = groups.reduce((n, g) => n + g.subs.length, 0);
        hooks.notify?.({ kind: 'recovery', text: `Прервано агентов: ${groups.length}${subs ? ` (и их субагентов: ${subs})` : ''}` });
        if (config.recovery?.autoResume) api.recoveryResume(cut.filter((s) => !protectedLeads.has(leadOf(s).id)).map((s) => s.id));
      }
      // messages queued before the restart (the person's, or the harness's own «продолжи» after a broken turn) start by
      // themselves only with recovery.autoResume; otherwise the chat is in the recovery dialog: nothing starts unasked
      for (const s of db.sessions) {
        if (recoveringPlanChats.has(s.id)) continue;
        if (s.continuityRootId || (s.continuedTo && find(s.continuedTo))) continue;
        if (s.acpRecovery) {
          if (s.acpRecovery.state === 'running') {
            const rearm = s.acpRecovery.stage === 'preparing' && !s.acpRecovery.cancelled;
            s.acpRecovery = { ...s.acpRecovery, state: rearm ? 'required' : 'exhausted', resumePreparing: rearm };
            s.status = 'error';
            s.interrupted = null;
            retireProvider(s);
            emit(s);
          }
          if (s.acpRecovery.resumePreparing || config.recovery?.autoResume) beginAcpRecovery(s, { automatic: true });
          continue;
        }
        if (s.kind !== 'chat' || s.virtual || s.archived || s.modelBlocked || s.sandboxBlocked || s.startBlocked ||
            s.status === 'stopped' || runtime(s.id).running) continue;
        if (compressionPaused(s) || protectedLeads.has(leadOf(s).id) || s.waitingFor || s.pendingQuestion || s.openQuestionCount) continue;
        if (s.startRetryAt && s.queue.length) { armStartRetry(s); continue; }
        if (s.revive?.due) { armRevive(s); continue; }
        if (!s.queue?.length) continue;
        if (s.compression?.state === 'completed' || config.recovery?.autoResume) startTurn(s);
        else if (!s.interrupted) {
          s.interrupted = { at: Date.now(), reason: 'harness_restart', lastActivity: `в очереди: ${s.queue.length}`, queued: true };
          emit(s);
        }
      }
      for (const s of db.sessions) {
        if (s.archived && !db.writeClaims?.[s.id]) continue;
        if (s.bgShells?.length) {
          const tracked = new Set(s.bgShells);
          for (const m of store.messages(s.id)) {
            if (tracked.has(m.id) && m.tool?.bgShell?.verifiedAt != null) {
              m.tool = { ...m.tool, bgShell: { ...m.tool.bgShell, verifiedAt: null } };
              updateMessage(s, m);
            }
          }
          watchShells(s);
        }
        if (s.shellWakes?.length) flushShellWakes(s);
      }
      await Promise.all(toRespawn.splice(0).filter((s) => find(s.id)).map(respawnTerminal));
      await hooks.reconcilePlanRecovery?.();
    },

    /** A prompt on a warm ACP process of `agent` in a hidden session (null when none is warm). */
    acpPrompt: (agent, text) => acp.helperPrompt(agent, text, undefined, true),

    /**
     * The agent's own «/context» answer as numbers (server/context-usage.js): a hidden session on a warm ACP process,
     * a `--print` run otherwise. Not a turn: no transcript message, no extra process of the chat's own.
     */
    contextUsage: (sid, options) => measureContext(get(sid), options),

    /** A CLI history transcript as the past of a harness chat (marked imported; turn 0). */
    importMessages(sid, msgs, turn = 0) {
      get(sid);
      for (const m of msgs) store.putMessage(sid, { from: null, tool: null, ...m, sessionId: sid, turn, imported: true });
    },
    async importCliRecord(agent, cwd, rec, msgs, title) {
      const key = JSON.stringify([agent, rec.id]);
      if (historyImports.has(key)) {
        const { session } = await historyImports.get(key);
        return { session, created: false };
      }
      const current = db.sessions.find((s) => !s.virtual && s.agent === agent && s.externalSessionId === rec.id);
      if (current) return { session: current, created: false };
      const run = (async () => {
        const s = await api.create({ kind: 'chat', agent, cwd, title, origin: 'cli' });
        api.importMessages(s.id, msgs);
        const updatedAt = rec.updatedAt || Date.now();
        Object.assign(s, { externalSessionId: rec.id, historyId: rec.id, createdAt: rec.startedAt || updatedAt,
          lastActivityAt: updatedAt, cliSyncedAt: Date.now(), cliRecordAt: updatedAt, cliRecordCount: rec.messages.length, cliLiveAt: rec.updatedAt || null });
        store.commitTranscript(s.id);
        store.commitDb();
        return { session: emit(s), created: true };
      })();
      historyImports.set(key, run);
      try { return await run; }
      finally { historyImports.delete(key); }
    },

    async releaseToCli(sid, readRecord) {
      const s = get(sid);
      const r = runtime(sid);
      const provider = s.externalSessionId;
      if (!provider || !/^[\w.-]+$/.test(provider) || s.kind !== 'chat' || s.virtual || s.parentId || s.readOnly || s.archived ||
          config.agents[s.agent]?.isolatedHome || s.orchestrationPlan && !s.orchestrationPlan.settledAt) fail(409, 'Нет самостоятельной сессии CLI для передачи');
      const result = () => ({ sessionId: sid, nativeSessionId: provider, cwd: s.cwd, queued: s.queue.length, resumeArgs: ['--resume', provider] });
      if (externalCli(s)) {
        if (s.cliReleasedAt) return result();
        fail(409, 'Сессия уже относится к внешнему CLI');
      }
      if (r.running || r.closedEarly || s.pid || r.continuing || s.waitingFor || s.acpRecovery || s.interrupted?.reason === 'unknown_result' ||
          s.bgShells?.length || liveBackgrounds(sid).length) fail(409, 'Завершите свой ход и фоновые операции перед передачей CLI');
      r.continuing = true;
      try {
        r.cliHandoff = true;
        emit(s);
        acp.retireForSettings(sid);
        await acp.waitForRetired(sid);
        const rec = await readRecord(s, provider);
        if (find(sid) !== s || r.running || s.externalSessionId !== provider || !rec || rec.raw || rec.id !== provider || providerReserved(s)) {
          fail(409, 'Не удалось подтвердить запись исходной CLI-сессии');
        }
        revokeMcpAttempt(s, r);
        r.mcpProcess = null;
        s.cliSyncAfter = null;
        const now = Date.now();
        const legacy = { origin: s.origin, historyId: s.historyId, cliReleasedAt: s.cliReleasedAt, cliImportedAt: s.cliImportedAt,
          cliRecordAt: s.cliRecordAt, cliRecordCount: s.cliRecordCount, cliLiveAt: s.cliLiveAt };
        Object.assign(s, { origin: 'cli', historyId: provider, cliReleasedAt: now, cliImportedAt: now,
          cliRecordAt: rec.updatedAt, cliRecordCount: rec.messages.length, cliLiveAt: null });
        try { store.commitDb(); }
        catch (error) { Object.assign(s, legacy); throw error; }
        emit(s);
        return result();
      } finally { r.cliHandoff = false; r.continuing = false; emit(s); }
    },

    /**
     * Startup, one pass over the cached worktree lists: sessions saved before the repo-first rule that sit in a
     * repository's worktree but are attached to a folder workspace merely containing it move to that repository.
     */
    async reresolveWorkspaces() {
      let moved = 0;
      for (const s of db.sessions.filter((x) => !x.virtual && x.cwd)) {
        const cur = db.workspaces.find((w) => w.id === s.workspaceId);
        const dormant = s.kind === 'chat' && s.role === 'solo' && s.status === 'idle' && !s.externalSessionId &&
          s.settingsPath && !fs.existsSync(s.settingsPath);
        const place = dormant ? idlePlacement(s.cwd, cur) : await placeFor(s.cwd, false, false);
        // a repository found for the worktree wins; a session outside any worktree keeps the folder it had
        const workspaceId = place.system ? null : place.worktreePath ? place.workspaceId : cur ? s.workspaceId : place.workspaceId;
        if (s.workspaceId !== workspaceId || (s.worktreePath ?? null) !== place.worktreePath || (s.worktreeKind ?? null) !== (place.worktreeKind ?? null) || !!s.system !== place.system) {
          Object.assign(s, { workspaceId, worktreePath: place.worktreePath, worktreeKind: place.worktreeKind ?? null, system: place.system });
          moved++;
        }
      }
      for (const v of db.sessions.filter((x) => x.virtual)) {
        const p = find(v.parentId);
        if (p) Object.assign(v, { workspaceId: p.workspaceId, worktreePath: p.worktreePath ?? null, worktreeKind: p.worktreeKind ?? null, system: !!p.system });
      }
      if (moved) {
        store.save();
        console.log(`[harness] ${moved} session(s) re-grouped (worktree / repository / harness system folder)`);
      }
      return moved;
    },

    // ---- recovery after a restart ----
    /**
     * The chats to bring back after an interruption, one row per LEAD: an interrupted sub-agent is not a row of its own —
     * it goes under its top-most live ancestor (the orchestrator), which decides whether it is still needed. Cut with the
     * lead: its own interrupted descendants and the running background sub-agents they started.
     */
    recoveryList() {
      const visible = (s) => s.interrupted && !s.interrupted.dismissedAt;
      const leadIds = new Set(recoveryGroups(db.sessions.filter((s) => visible(s) && !s.virtual), true).map((g) => g.lead.id));
      const groups = recoveryGroups(db.sessions.filter((s) => visible(s) || (s.background && s.status === 'running' && leadIds.has(leadOf(s).id))), true);
      return {
        sessions: groups.map(({ lead, subs }) => ({
          id: lead.id, title: lead.title, cwd: lead.cwd, taskId: lead.taskId, role: lead.role,
          interrupted: !!lead.interrupted,
          reason: [lead, ...subs].some((s) => s.interrupted?.reason === 'unknown_result') ? 'unknown_result'
            : (lead.interrupted || subs.find((x) => x.interrupted)?.interrupted)?.reason ?? 'crash',
          at: Math.max(...[lead, ...subs].filter((x) => x.interrupted).map((x) => x.interrupted.at), 0),
          lastActivity: lead.interrupted?.lastActivity ?? null,
          subagents: subs.map((x) => ({ id: x.id, title: x.title, role: x.role })),
        })),
        message: config.recovery?.message || '',
      };
    },
    resumePlanChat(s, { admit = false, acp = false, manual = false, continuation, confirmed = false } = {}) {
      recoveringPlanChats.delete(s.id);
      if (manual && !admit && s.queue?.length && !s.interrupted && !s.acpRecovery && !runtime(s.id).running &&
          !s.waitingFor && !s.pendingQuestion && !s.openQuestionCount) {
        s.interrupted = { at: Date.now(), reason: 'harness_restart', queued: true };
        emit(s);
      }
      if (!admit || s.archived || s.stopping || s.status === 'stopped' || s.waitingFor || s.pendingQuestion ||
          s.openQuestionCount || runtime(s.id).running || s.workerLiveness?.state === 'unverifiable' ||
          s.interrupted?.reason === 'unknown_result' && !confirmed) return false;
      if (s.acpRecovery) return acp && !!beginAcpRecovery(s, { automatic: true });
      s.queue = s.queue.filter((item) => {
        const receipt = item.clientMessageId && db.deliveryBySession?.[s.id]?.[deliveryKey(item.clientMessageId)];
        return !receipt || !['completed', 'cancelled', 'unknown_delivery'].includes(receipt.state);
      });
      s.queued = s.queue.length;
      if (compressionPaused(s) || s.modelBlocked || s.sandboxBlocked ||
          s.startBlocked && !(s.startBlocked === 'reconciliation' && s.queue[0]?.recoveryReadOnly)) return false;
      if (!s.queue.length && !s.revive && !s.startRetryAt && !s.startRetryNotBefore && continuation &&
          !api.readDelivery(s.id, continuation.id)) {
        const interrupted = s.interrupted;
        s.interrupted = null;
        try { api.deliver(s.id, { from: 'harness', internalDeliveryId: continuation.id, text: continuation.text }); }
        catch (error) { s.interrupted = interrupted; throw error; }
        return true;
      }
      if (!s.queue.length && !s.revive?.due) return false;
      s.interrupted = null;
      emit(s);
      store.commitDb();
      if (s.startRetryAt && s.queue.length) armStartRetry(s);
      else if (s.revive?.due) armRevive(s);
      else startTurn(s);
      return true;
    },
    /**
     * Continues each lead (ids may name sub-agents too: their lead is meant). The lead gets the message if it was cut
     * itself, plus the list of its cut sub-agents: they are NOT started here — the lead continues or stops each one.
     */
    recoveryResume(ids, message) {
      if (!Array.isArray(ids) || ids.some((x) => typeof x !== 'string')) fail(400, 'sessionIds: нужен массив id сессий');
      const text = (typeof message === 'string' && message.trim()) || config.recovery?.message;
      if (!text) fail(400, 'нужен текст сообщения (recovery.message пуст)');
      const selected = ids.map(get);
      if (selected.length === 1) {
        const [s] = selected;
        if (s.startBlocked === 'reconciliation' && s.queue[0]?.recoveryReadOnly && !s.acpRecovery && !s.interrupted && !s.archived &&
            !runtime(s.id).running && !admission.waiting(s.id)) {
          startTurn(s);
          if (runtime(s.id).running || admission.waiting(s.id)) return { resumed: [s.id] };
        }
      }
      const wanted = new Set(selected.map((s) => hooks.planRecoveryOwner?.(s) ? s.id : leadOf(s).id));
      // the lead's cut descendants, and a background sub-agent the crash left running (it has no result to wait for now)
      const managed = hooks.resumePlanRecovery?.(selected) ?? [];
      const cut = () => db.sessions.filter((s) => hooks.planRecoveryOwner?.(s)
        ? wanted.has(s.id) && s.status !== 'stopped' && s.interrupted?.reason === 'unknown_result' && hooks.planCanReconcile?.(s)
        : s.interrupted || (s.background && s.status === 'running'));
      const groups = recoveryGroups(cut(), true).filter(({ lead, subs }) => wanted.has(lead.id) &&
        (lead.interrupted || subs.some((s) => s.interrupted)) &&
        (lead.status !== 'stopped' || lead.interrupted?.reason === 'unknown_result') &&
        !lead.waitingFor && !lead.pendingQuestion && !lead.openQuestionCount);
      for (const { lead, subs } of groups) {
        const workers = subs.filter((x) => !x.virtual);
        const builtin = subs.filter((x) => x.virtual);
        const note = [
          workers.length ? `[harness] Работа прервалась, и эти твои субагенты остановились посреди хода: ${workers.map((x) => `${x.id} «${x.title}»`).join(', ')}. Сами они не продолжены. Нужен — send_message(to: <id>, body: "продолжай"); больше не нужен — worker_stop(session_id: <id>). Их чаты и рабочие деревья сохранены.` : '',
          // a built-in sub-agent lived inside the CLI process that is gone: it cannot be continued, only run again
          builtin.length ? `[harness] Встроенные субагенты оборвались вместе с процессом и ответа не дали: ${builtin.map((x) => `«${x.title}»`).join(', ')}. Продолжить их нельзя — если результат ещё нужен, запусти заново.` : '',
        ].filter(Boolean).join('\n\n');
        const uncertain = [lead, ...subs].some((s) => s.interrupted?.reason === 'unknown_result');
        const body = [uncertain ? RECOVERY_PROMPT : lead.interrupted && !lead.interrupted.queued ? text : '', note].filter(Boolean).join('\n\n');
        if (body) {
          if (uncertain) {
            if (runtime(lead.id).running) fail(409, 'Дождитесь окончания текущего хода перед сверкой');
            if (lead.startBlocked && lead.startBlocked !== 'reconciliation') fail(409, 'Сначала устраните причину блокировки запуска.');
            const previous = { interrupted: lead.interrupted, investigationOnly: lead.investigationOnly,
              startBlocked: lead.startBlocked, queued: lead.queued, reconciliation: lead.reconciliation };
            const request = { id: newId('q'), from: 'user', text: body, at: Date.now(), recoveryReadOnly: true };
            lead.reconciliation = { id: request.id, investigationOnly: lead.reconciliation?.investigationOnly ?? !!lead.investigationOnly };
            lead.interrupted = null;
            lead.investigationOnly = true;
            lead.startBlocked = 'reconciliation';
            lead.queue.unshift(request);
            lead.queued = lead.queue.length;
            try { store.commitDb(); }
            catch {
              lead.queue.shift();
              Object.assign(lead, previous);
              fail(503, 'Не удалось сохранить запрос сверки');
            }
            startTurn(lead);
          } else api.deliver(lead.id, { from: 'user', text: body });
        }
        else {
          // only its queue waited: it goes now
          lead.interrupted = null;
          emit(lead);
          if (!runtime(lead.id).running && lead.queue?.length) startTurn(lead);
        }
        // Clear child recovery markers only after the parent has accepted the handoff.
        for (const x of subs) {
          x.interrupted = null;
          if (x.background && x.status === 'running') x.status = 'failed';
          emit(x);
        }
      }
      const resumed = [...new Set([...managed, ...groups.map((g) => g.lead.id)])];
      const blocked = selected.filter((s) => !resumed.includes(s.id) && !resumed.includes(leadOf(s).id) &&
        (s.acpRecovery || s.startBlocked === 'reconciliation' || s.interrupted?.reason === 'unknown_result'))
        .map((s) => ({ id: s.id, reason: s.waitingFor || s.pendingQuestion || s.openQuestionCount ? 'question' :
          runtime(s.id).running ? 'running' : s.acpRecovery ? 'acp_recovery' : 'reconciliation' }));
      return { resumed, ...(blocked.length ? { blocked } : {}) };
    },
    confirmReconciliation(sid, revision) {
      const s = get(sid);
      if (s.startBlocked !== 'reconciliation' || revision !== reconciliationRevision(s)) fail(409, 'Состояние сверки или очередь изменились. Проверьте текущий список сообщений.');
      const r = runtime(sid);
      if (s.kind !== 'chat' || s.virtual || s.archived || s.continuedTo || s.continuityRootId || s.acpRecovery ||
          db.headlessInFlight?.[sid] || db.acpInFlight?.[sid] || db.steerInFlight?.[sid] ||
          s.interrupted?.reason === 'unknown_result' || s.workerLiveness?.state === 'unverifiable' ||
          s.waitingFor || s.openQuestionCount || s.pendingQuestion || s.stopping || r.running || r.retryItems ||
          s.turnClosing || s.pid || s.bgShells?.length || liveBackgrounds(s.id).length || r.bgHosts?.size ||
          externalCli(s) || providerReserved(s) || s.plan && hooks.frozenPlanAttempt?.(s) ||
          hooks.planRecoveryOwner?.(s) && !hooks.planCanReconcile?.(s)) {
        fail(409, 'Сначала завершите текущий ход или ожидаемое действие и проверьте владельца работы.');
      }
      if (s.queue.some(item => item.recoveryReadOnly)) fail(409, 'Сверка ещё в очереди. Дождитесь отчёта или отмените запрос сверки.');
      if (s.queue.some(item => {
        const receipt = item.clientMessageId && db.deliveryBySession?.[s.id]?.[deliveryKey(item.clientMessageId)];
        return receipt && receipt.state !== 'queued';
      })) fail(409, 'В очереди есть сообщение с ранее зафиксированной доставкой. Проверьте его и уберите из очереди перед продолжением.');
      const previous = { startBlocked: s.startBlocked, investigationOnly: s.investigationOnly, reconciliation: s.reconciliation, interrupted: s.interrupted };
      s.interrupted = null;
      s.startBlocked = null;
      // Existing records without a saved mode retain their current read-only restriction.
      if (s.reconciliation) s.investigationOnly = s.reconciliation.investigationOnly;
      delete s.reconciliation;
      try { store.commitDb(); }
      catch { Object.assign(s, previous); fail(503, 'Не удалось сохранить подтверждение. Очередь сохранена.'); }
      emit(s);
      if (s.queue.length) startTurn(s);
      return sessionView(s);
    },
    recoveryDismiss(ids, acknowledgeUnknown = false) {
      if (!Array.isArray(ids) || ids.some((x) => typeof x !== 'string')) fail(400, 'sessionIds: нужен массив id сессий');
      const leads = new Set(ids.map(get).map(leadOf).map((x) => x.id));
      const list = db.sessions.filter((s) => s.interrupted && (hooks.planRecoveryOwner?.(s) ? ids.includes(s.id) : leads.has(leadOf(s).id)));
      for (const s of list) {
        if (s.interrupted.reason === 'unknown_result') {
          if (!acknowledgeUnknown || !ids.includes(s.id)) continue;
          s.interrupted.dismissedAt = Date.now();
        } else s.interrupted = null;
        emit(s);
      }
      store.flush();
      return { dismissed: [...leads].filter((id) => !list.some((s) => leadOf(s).id === id && s.interrupted && !s.interrupted.dismissedAt)) };
    },

    /** Harness shutdown: agent turns keep running (re-attached on the next start); terminals are closed. */
    /**
     * Resolves once every killed terminal has really exited (at most 3 s): a process that exits while Windows is still
     * closing a pseudo console hangs in its exit for good (ConPTY waits for its output to be read by nobody).
     */
    async close() {
      closed = true; // nothing starts after this: a woken slot waiter or a retry timer would spawn an agent nobody follows
      for (const probe of contextProbes.values()) probe.cancel?.();
      admission.wake();
      clearInterval(stallTimer);
      clearInterval(archiveTimer);
      acp.close();
      const gone = [];
      for (const r of rt.values()) {
        clearInterval(r.registryTimer);
        clearInterval(r.shellTimer);
        clearTimeout(r.shellWakeTimer);
        clearInterval(r.peek);
        clearInterval(r.cutTimer);
        clearTimeout(r.steerTimer);
        r.slotWake?.();
        r.handle?.detach();
        for (const h of r.bgHosts || []) h.detach?.(); // kept for background sub-agents: left running, like the turn's
        const p = r.pty;
        r.pty = null;
        if (p) {
          gone.push(new Promise((done) => {
            const t = setTimeout(done, 3000);
            t.unref?.();
            try { p.onExit(() => { clearTimeout(t); done(); }); } catch { done(); }
          }));
        }
        killPty(p);
      }
      await Promise.all(gone);
    },
  };
  return api;
}
