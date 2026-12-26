// Loads the config file (HARNESS_CONFIG or <root>/harness.config.json), deep-merges its ".local" sibling
// (harness.config.local.json) and programmatic overrides on top.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { executionLimits, validMemoryBudget } from './execution-admission.js';

export const CODE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const effectiveTransport = (agent) => (agent?.transport ?? agent?.defaultTransport) === 'acp' ? 'acp' : 'headless';
export const ACP_POOL_DEFAULTS = { acpMaxLoaded: 8, acpMaxWarm: 2 };
export function validAcpLimit(key, value) {
  return Number.isInteger(value) && value >= (key === 'acpMaxLoaded' ? 1 : 0) && value <= 50;
}

/**
 * The harness version a person sees in the status bar: the package version `npm run build` bumps, plus the build
 * time. Both come from files that change with each edit, so the label tells one build from another.
 */
export function appVersion(root = CODE_ROOT) {
  const read = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8').replace(/^﻿/, ''));
  let version = '0.0.0';
  try { version = read('package.json').version || version } catch { /* no manifest: only the stamp below */ }
  try {
    const { version: stamped, builtAt } = read('web/dist/build.json');
    return { version: stamped || version, build: builtAt ? new Date(builtAt).toLocaleString('ru-RU') : null, builtAt: builtAt ?? null };
  } catch { return { version, build: null, builtAt: null } }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Objects merge recursively; arrays and scalars from `b` replace those in `a`. */
export function deepMerge(a, b) {
  if (!isObj(a) || !isObj(b)) return b === undefined ? a : b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = deepMerge(a[k], v);
  return out;
}

export function expandHome(p) {
  return typeof p === 'string' && (p === '~' || p.startsWith('~/') || p.startsWith('~\\'))
    ? path.join(os.homedir(), p.slice(1))
    : p;
}

export function readJsonFile(file) {
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (e) {
    throw new Error(`Invalid JSON in ${file}: ${e.message}`);
  }
}

export const localFileFor = (file) => file.replace(/(\.json)?$/i, '.local.json');

/** @returns {object} config with absolute `root`, `dataDir`, `configFile`, `localConfigFile` */
export function loadConfig({ root = CODE_ROOT, overrides = {}, dataDir, configFile, localConfigFile } = {}) {
  const profile = !configFile && !process.env.HARNESS_CONFIG && !fs.existsSync(path.join(root, 'harness.config.json'))
    ? readJsonFile(path.join(root, 'harness.profile.local.json')) : {};
  const asked = configFile || process.env.HARNESS_CONFIG || profile.configFile;
  let file = path.resolve(root, expandHome(asked || 'harness.config.json'));
  if (profile.configFile && (!path.isAbsolute(profile.configFile) || !fs.existsSync(file)))
    throw new Error('Не найден исходный файл настроек профиля Harness.');
  // the stock config is part of the product, the person's own is not: a copy that lost it (the folder was rebuilt, the
  // file was never brought along) is served by the tracked one — with no agents and no MCP list the app only shows
  // «Проверяем…» forever. An explicitly asked file is never substituted
  if (!asked && !fs.existsSync(file)) {
    const stock = path.join(CODE_ROOT, 'harness.config.json');
    if (fs.existsSync(stock)) {
      console.warn(`[harness] ${file} нет — беру заводской ${stock}`);
      file = stock;
    }
  }
  const localFile = localConfigFile ?? localFileFor(file);
  let cfg = readJsonFile(file);
  cfg = deepMerge(cfg, readJsonFile(localFile));
  cfg = deepMerge(cfg, overrides);
  cfg.root = root;
  cfg.configFile = file;
  cfg.configSource = configFile ? 'explicit-file' : process.env.HARNESS_CONFIG ? 'environment' : 'bundled';
  cfg.localConfigFile = localFile;
  cfg.dataDir = path.resolve(profile.configFile ? path.dirname(file) : root, expandHome(dataDir || cfg.dataDir || './data'));
  cfg.host ||= '127.0.0.1';
  cfg.agents ||= {};
  const limits = executionLimits();
  for (const [id, profile] of Object.entries(cfg.agents)) {
    if (profile?.launcher === 'gigacode') {
      // A waiting parent keeps its ACP process even when it yields the only worker slot.
      if (profile.acpMaxLoaded === undefined) profile.acpMaxLoaded = limits.global * 2;
      // Allow the last chat to stay connected even on a one-worker machine.
      // Memory pressure and a new chat may still reclaim an idle, reloadable connection.
      if (profile.acpMaxWarm === undefined) profile.acpMaxWarm = Math.max(1, Math.floor(limits.global / 2));
      profile.maxStarting ??= limits.global === 4 ? 2 : 1;
    }
    if (profile) {
      const idleMin = 'acpIdleMin' in profile ? profile.acpIdleMin : profile.acpIdleTimeoutMin;
      profile.acpIdleMin = idleMin === undefined ? 30 : idleMin ?? 0;
      for (const [key, fallback] of Object.entries(ACP_POOL_DEFAULTS)) {
        if (profile[key] === undefined) profile[key] = fallback;
        if (!validAcpLimit(key, profile[key])) throw new Error(`agents.${id}.${key}: недопустимый лимит ACP`);
      }
      // Old active chats without transport evidence used the pre-ACP default unless explicitly configured.
      profile.legacyTransport = effectiveTransport({ transport: profile.transport });
      profile.transport = effectiveTransport(profile);
    }
  }
  cfg.agentMcpServers ||= {};
  cfg.mcpDisabled ||= [];
  cfg.mcpServers ||= {};
  cfg.integrations ||= {};
  cfg.git = { defaultBase: 'main', excludeFromCommit: ['.superpowers/', '.gigacode/tmp/', '.openai-logs-cleanup-*', '.tmp-logs-cleanup-*', '*.class', '*.log'], networkTimeoutSec: 120, generateMessages: true, generateTimeoutSec: 120, via: 'agent', ...cfg.git };
  cfg.session = { idleWindowSec: 90, stallSec: 300, ...cfg.session };
  cfg.sessions = { autoArchiveDays: 7, purgeArchivedDays: 0, ...cfg.sessions };
  cfg.history = { adopt: true, adoptDays: 14, ...cfg.history }; // CLI chats become ordinary chats (server/adopt.js)
  cfg.terminal = { autoRespawn: true, ...cfg.terminal };
  cfg.recovery = { autoResume: false, message: 'Был перезапуск, твой предыдущий ход прервался. Продолжи с того места, где остановился — сначала проверь текущее состояние рабочего дерева.', ...cfg.recovery };
  cfg.orchestration = { workerMayCommit: false, reviewMode: 'builtin', subagents: 'harness', subagentRetention: 'archive', maxSubagentDepth: 1,
    defaultAutonomy: 'independent', strategy: 'adaptive', depthPreference: 'auto', reviewPreference: 'auto', maxActiveWorkers: limits.global,
    maxWorkersPerTask: limits.task, maxConcurrentChecks: limits.checks, minFreeMemoryMiB: 0, memoryBudgetMiB: 0, ...cfg.orchestration };
  if (!validMemoryBudget(cfg.orchestration.memoryBudgetMiB)) throw new Error('orchestration.memoryBudgetMiB: 0 (авто) или целое число 512–262144 МиБ');
  cfg.orchestration.review = { grade: 'review', maxRounds: 2, agent: null, ...cfg.orchestration.review };
  cfg.board = {
    columns: [
      { status: 'todo', label: 'To do', trackerStatuses: [] },
      { status: 'in_progress', label: 'In progress', trackerStatuses: [] },
      { status: 'review', label: 'Review', trackerStatuses: [] },
    ],
    onWorkerDone: 'stay',
    moveSyncsTracker: false,
    columnTransitions: {},
    ...cfg.board,
  };
  for (const a of Object.values(cfg.agents)) if (a && a.models !== undefined) a.models = normalizeModels(a.models);
  // a person's message does not wait for a step that only waits for sub-agents: after `steerAfterMs` those calls end
  // (the sub-agents go on in the background, their results come as messages). 0 = off
  cfg.chat = { steerAfterMs: 30000, ...cfg.chat };
  // ACP: how long the agent may start one MCP server before it goes on without it (mcp.acpStartTimeoutMs), and the
  // harness server's own — it starts slower and `worker_run` waits for a whole sub-agent run
  cfg.mcp = { acpStartTimeoutMs: 30000, harnessTimeoutMs: 3600000, ...cfg.mcp };
  cfg.shell = resolveShell(cfg.shell);
  return cfg;
}

/** shell null = auto: Windows PowerShell with a UTF-8 console, else $SHELL (bash, sh) as a login shell. */
export function resolveShell(shell, platform = process.platform, env = process.env) {
  // a PowerShell setting copied to Linux/macOS means "auto" there
  if (shell?.command && !(platform !== 'win32' && /powershell(\.exe)?$/i.test(shell.command))) {
    return { command: shell.command, args: shell.args || [], reason: 'configured' };
  }
  if (platform === 'win32') {
    return { command: 'powershell.exe', args: ['-NoLogo', '-NoExit', '-Command', '[Console]::InputEncoding=[Console]::OutputEncoding=[System.Text.Encoding]::UTF8'], reason: 'auto: Windows PowerShell, UTF-8 console' };
  }
  const command = env.SHELL || ['/bin/bash', '/bin/sh'].find((p) => fs.existsSync(p)) || '/bin/sh';
  return { command, args: ['-l'], reason: `auto: ${env.SHELL ? '$SHELL' : command} as a login shell` };
}

/** Model catalogue entries are objects { id, label?, context?, description? }; a plain string means { id }. */
export function normalizeModels(list) {
  if (!Array.isArray(list)) throw Object.assign(new Error('models: нужен массив'), { status: 400 });
  return list.map((m) => {
    const entry = typeof m === 'string' ? { id: m } : m;
    if (!isObj(entry) || typeof entry.id !== 'string' || !entry.id.trim()) throw Object.assign(new Error('у каждой модели нужен непустой строковый id'), { status: 400 });
    const out = { id: entry.id.trim() };
    for (const k of ['label', 'context', 'description']) {
      if (entry[k] == null) continue;
      if (typeof entry[k] !== 'string') throw Object.assign(new Error(`модель ${out.id}: ${k} — нужна строка`), { status: 400 });
      out[k] = entry[k];
    }
    return out;
  });
}

const SECRET_KEY =/token|secret|password|passwd|authorization|api[-_]?key/i;

/** Config strings that look like a literal credential (they belong in the secrets file). */
export function findLiteralSecrets(obj, prefix = '') {
  const hits = [];
  for (const [k, v] of Object.entries(obj || {})) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (isObj(v)) hits.push(...findLiteralSecrets(v, p));
    else if (typeof v === 'string' && SECRET_KEY.test(k) && v.length >= 16 && !v.includes('$') && /^[\w+/=.:-]+(\s[\w+/=.:-]+)?$/.test(v) && new Set(v).size >= 10) hits.push(p);
  }
  return hits;
}
