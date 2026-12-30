// Model catalogue that survives renames (docs/ARCHITECTURE.md): ids are DISCOVERED by asking the agent CLI itself
// (agents.<id>.modelsDiscovery.prompt, gigacode "/models"; a CLI without that command answers "/model <bogus>" with the
// whole list — modelsDiscovery.fallbackPrompt, on by default), merged with ids seen in system/init events and with the
// config catalogue (labels/descriptions/order only). Discovery runs headless in <dataDir>/chats/helper/discovery/<agent>,
// one at a time per agent, in the background; failures are stored, never fatal.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { expandHome } from './config.js';
import { launchers } from './launchers.js';
import { runHelper } from './helper.js';
import { connectionKey } from './agent-connection.js';
import { parseContextWindow } from './context-usage.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9.-]{3,79}/g;
const CONTEXT_RE = /^\d{1,4}(?:\.\d+)?[kKmM]$/;
const RETRY_MS = 3600000; // a failed discovery is tried again after an hour (or maxAgeHours, if shorter)
const LOAD_TTL_MS = 5 * 60000;
const UNKNOWN_MODEL_ID = 'harness-catalogue-probe'; // never a real id: only a bogus one makes /model print the list
const windowObservations = (entry) => Array.isArray(entry) ? entry : entry ? [entry] : [];
const METRIC_LEVELS = new Map([['GREEN', 'low'], ['YELLOW', 'elevated'], ['RED', 'high']]);
const LOAD_LEVELS = new Set(METRIC_LEVELS.values());

/** Only structured observations from a catalogue adapter. GigaCode 26.11.141 ACP supplies no such metrics. */
function catalogueMetrics(rows, ids) {
  const readings = new Map();
  if (!Array.isArray(rows) || rows.length > 256) return readings;
  const listed = new Set(ids);
  for (const row of rows) {
    if (!listed.has(row?.id)) continue;
    // Missing rows leave their TTL alone. An invalid or duplicate row revokes that ID's previous reading.
    const invalid = readings.has(row.id) || typeof row.status !== 'string';
    readings.set(row.id, invalid ? null : METRIC_LEVELS.get(row.status) ?? 'unknown');
  }
  return readings;
}

/**
 * Model ids in a free-form answer (markdown table, list or plain lines). A model id has letters and digits and a
 * dash (Qwen3.6-35B-262k); dates (no letters), codes and words are skipped; a bare "262k" on the line is its context.
 * With \`pattern\` (a regex with one capture group) only its matches count.
 */
export function parseModelIds(text, pattern = null) {
  const found = new Map();
  const add = (id, context) => {
    if (!found.has(id)) found.set(id, context ? { id, context } : { id });
  };
  if (pattern) {
    for (const m of String(text).matchAll(new RegExp(pattern, 'gm'))) if (m[1]) add(m[1].trim());
    return [...found.values()];
  }
  for (const line of String(text).split(/\r?\n/)) {
    if (/https?:\/\//i.test(line)) continue;
    const tokens = line.match(TOKEN_RE) || [];
    const context = tokens.find((t) => CONTEXT_RE.test(t)) || null;
    for (const t of tokens) {
      const id = t.replace(/[.-]+$/, '');
      if (id.length >= 4 && /[A-Za-z]/.test(id) && /\d/.test(id) && id.includes('-')) add(id, context);
    }
  }
  return [...found.values()];
}

/**
 * The catalogue from what the CLI prints for `/model <unknown-id>`: «Available models: Qwen-Demo-4, GLM-5.3-Flash, …».
 * Since CLI 26.11 /models is not a command (the text reached the model as a prompt), and /model only prints the current
 * one — a bogus id is answered with the whole list. Context suffix: a catalogue the CLI itself supplied carries none,
 * the backend model is known with or without it.
 */
export function parseCatalogue(text) {
  const lines = String(text).split(/\r?\n/u);
  const heading = /^(?:Available models|Доступные модели):\s*(.*)$/iu;
  const start = lines.findIndex(line => heading.test(line.trim()));
  if (start < 0) return null;
  const answer = heading.exec(lines[start].trim())[1];
  // This parser is confined to the CLI's explicit catalogue list or ID column.
  const valid = (id) => /^[\p{L}\p{N}][\p{L}\p{N}._:/-]*$/u.test(id) && !id.includes('://');
  if (answer) {
    const ids = answer.split(/[,;]/).map(s => s.trim().replace(/\.$/, ''));
    return ids.every(valid) ? ids.map(id => ({ id })) : null;
  }
  const table = lines.slice(start + 1).filter(line => line.trim());
  if (!/^\s*\|\s*ID\s*\|\s*(?:context|контекст(?:ное окно)?)\s*\|\s*$/iu.test(table[0] ?? '') ||
      !/^\s*\|\s*:?-+:?\s*\|\s*:?-+:?\s*\|\s*$/.test(table[1] ?? '')) return null;
  const models = [];
  for (const line of table.slice(2)) {
    if (!line.trimStart().startsWith('|')) break;
    const row = /^\s*\|\s*([\w./-]+)\s*\|\s*([^|]*?)\s*\|\s*$/u.exec(line);
    if (!row || !valid(row[1])) return null;
    const reportedWindow = parseContextWindow(row[2]);
    models.push({ id: row[1], ...(reportedWindow ? { reportedWindow } : {}) });
  }
  return models.length ? models : null;
}

/** The model `/models` marks as current: a `*` on its line (table row or list item), or the one named as default. */
export function parseCurrentModel(text) {
  const answer = String(text);
  const marked = answer.split(/\r?\n/).find((l) => /^\s*(?:\||\*\s)[^|]*\*?[^|]*/.test(l) && /\*/.test(l) && !/^\s*[\w.]*-/.test(l));
  const row = marked ? parseModelIds(marked)[0]?.id ?? null : null;
  if (row) return row;
  const named = answer.match(/(?:current|default|selected)\s*(?:model)?\s*[:=—–-]\s*([\w.-]+)/i)
    ?? answer.match(/\(([\w.-]+)[^)]*\)\s*[—–-]{1,2}\s*(?:default|current)/i);
  return named ? parseModelIds(named[1])[0]?.id ?? null : null;
}

/** shortcut: `<dir>/<name with *>` only (no ** or wildcard folders); enough for agents/*.md, upgrade if configs need more. */
function globFiles(pattern) {
  const p = expandHome(pattern);
  const re = new RegExp(`^${path.basename(p).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i');
  try {
    return fs.readdirSync(path.dirname(p), { withFileTypes: true }).filter((d) => d.isFile() && re.test(d.name)).map((d) => path.join(path.dirname(p), d.name)).sort();
  } catch {
    return [];
  }
}

const family = (id) => id.match(/^[A-Za-z]+/)?.[0].toLowerCase();
export const baseId = (id) => String(id).toLowerCase().replace(/-\d+[km]$/i, ''); // "-262k" context suffix is optional
const suffix = (id) => String(id).match(/-(\d+[km])$/i)?.[1] ?? null;

/** Exact IDs win. A legacy bare/suffixed alias is safe only when the catalogue has one candidate. */
export const catalogueHit = (ids, id) => {
  if (typeof id !== 'string' || !id) return null;
  const entries = [...ids].filter(candidate => typeof candidate === 'string' && candidate);
  const exact = entries.find(candidate => candidate.toLowerCase() === id.toLowerCase());
  if (exact) return exact;
  const want = baseId(id);
  const candidates = entries.filter(candidate => baseId(candidate) === want);
  return candidates.length === 1 && (!suffix(id) || !suffix(candidates[0])) ? candidates[0] : null;
};

// A select option is scoped to the session. Never carry unrelated config options
// (or arbitrary provider metadata) into the catalogue or a later session.
export function acpModelOption(configOptions) {
  if (!Array.isArray(configOptions)) return null;
  const rows = configOptions.filter(row => row?.id === 'model');
  if (!rows.some(row => row.type === 'select')) return null;
  const { currentValue, options } = rows[0];
  const ids = Array.isArray(options) ? options.flatMap(row =>
    Array.isArray(row?.options) ? row.options.map(item => item?.value) : [row?.value]) : [];
  // Distinguish a broken advertisement from a legacy client. Falling back to
  // set_model on a broken option could write the user's default.
  if (rows.length !== 1 || ids.some(id => typeof id !== 'string' || !id.trim()) ||
      new Set(ids).size !== ids.length || !ids.includes(currentValue)) return { ids: [], current: null };
  return { ids, current: currentValue };
}

export function acpSessionModels(reply) {
  const option = acpModelOption(reply?.configOptions);
  const models = reply?.models;
  if (!option) return models ? { currentModelId: models.currentModelId, availableModels: models.availableModels } : null;
  const currentModelId = models?.currentModelId == null || models.currentModelId === option.current ? option.current : null;
  return { currentModelId, optionIds: currentModelId ? option.ids : [],
    availableModels: models?.availableModels ?? option.ids.map(modelId => ({ modelId })) };
}

export function acpModelCatalogue(value) {
  const { availableModels, currentModelId } = value || {};
  if (!Array.isArray(availableModels) || !availableModels.length) return null;
  const models = availableModels.map(m => {
    const nominal = m?._meta?.contextLimit;
    return { id: m?.modelId ?? m?.id,
      ...(Number.isSafeInteger(nominal) && nominal > 0 && { acpNominal: nominal }) };
  });
  if (models.some(m => typeof m.id !== 'string' || !m.id.trim())) return null;
  if (typeof currentModelId !== 'string' || !catalogueHit(models.map(m => m.id), currentModelId)) return null;
  return { models, current: currentModelId ?? null };
}

/** Grades the harness knows (the review loop, the UI, agents.<id>.settings.agents.modelGrades). */
export const GRADES = ['default', 'fast', 'strong', 'review', 'explore'];

export function isModelGrade(cfg, value) {
  if (typeof value !== 'string' || !value) return false;
  const agents = cfg.settings?.agents;
  return GRADES.includes(value) || agents?.allowedGrades?.includes(value) ||
    Object.hasOwn(agents?.modelGrades ?? {}, value) || Object.hasOwn(agents?.modelGradeFallbacks ?? {}, value);
}

/** Configured order is authoritative. Discovery can narrow this set, never enlarge it. */
export function gradeChoices(cfg, known = new Set()) {
  const { modelGrades = {}, modelGradeFallbacks = {}, allowedGrades } = cfg.settings?.agents ?? {};
  const choices = new Map();
  for (const grade of allowedGrades ?? new Set([...Object.keys(modelGrades), ...Object.keys(modelGradeFallbacks)])) {
    const ids = [modelGrades[grade], ...(Array.isArray(modelGradeFallbacks[grade]) ? modelGradeFallbacks[grade] : [])];
    choices.set(grade, [...new Set(ids.filter(id => typeof id === 'string' && id.trim())
      .map(id => known.size ? catalogueHit(known, id) : id).filter(Boolean))]);
  }
  return choices;
}

export const constrainedModels = cfg => cfg.launcher === 'gigacode' || !!cfg.modelsDiscovery || !!cfg.model || !!cfg.models?.length || !!cfg.settings?.agents?.modelGradeFallbacks ||
  !!cfg.settings?.agents?.modelGrades || Array.isArray(cfg.settings?.agents?.allowedGrades);

/** The model the CLI's own settings name (model.name): what a chat with no choice runs when nothing else says so. */
function defaultModelOf(agentCfg) {
  const file = agentCfg.userSettingsPath || process.env.HARNESS_USER_SETTINGS || path.join(os.homedir(), '.gigacode', 'settings.json');
  try {
    const name = JSON.parse(fs.readFileSync(expandHome(file), 'utf8').replace(/^\uFEFF/, ''))?.model?.name;
    return typeof name === 'string' && name.trim() ? name.trim() : null;
  } catch {
    return null;
  }
}

/**
 * The model grade of an agent profile by its role: reviewers get `review`, search/exploration helpers `fast` and only a
 * profile that merely explores (`explore`, read-only) `explore`, file workers `fast`. The name and the description
 * decide; the tools help only for a profile with a read-only `plan` approval and no writing tools. A profile that names
 * no role is null: nothing to derive, the caller's model decides.
 */
export function profileGrade(meta = {}) {
  const name = String(meta.name || '').toLowerCase();
  const description = String(meta.description || '').toLowerCase();
  const tools = (meta.tools || []).map((t) => String(t).toLowerCase());
  const readOnly = tools.length > 0 && !tools.some((t) => !/^(read|grep|glob|search|find|list|fetch|web|mcp__)/.test(t));
  const explore = /explor|разведк/.test(name) || /explor|разведк/.test(description);
  if (/review|ревью|реценз|аудит|audit/.test(name) || /review|ревью|реценз|аудит|audit/.test(description)) return 'review';
  if (explore) return meta.approvalMode === 'plan' || (readOnly && meta.approvalMode !== 'auto') ? 'explore' : 'fast';
  if (/file-worker|file_worker/.test(name)) return 'fast';
  if (meta.approvalMode === 'plan' && readOnly) return 'review';
  return null;
}

/** Select one authorized wire ID before allocating the worker's resources. */
export function resolveSubagentModel({ agentCfg = {}, wanted = null, grade = null, known = new Set(), fallback = null, profileModel = null }) {
  const grades = agentCfg.settings?.agents?.modelGrades ?? {};
  const request = String(wanted ?? '').trim();
  const profile = String(profileModel ?? '').trim();
  const named = [request, profile].find(id => id && id.toLowerCase() !== 'inherit');
  if (!constrainedModels(agentCfg) && !agentCfg.model && !agentCfg.modelsDiscovery && !agentCfg.models?.length && !named) {
    return { model: null, grade: null, note: null };
  }
  const choices = gradeChoices(agentCfg, known);
  const scope = [...choices.values()].flat();
  const find = id => known.size ? catalogueHit(known, id) : catalogueHit(scope, id);
  const namedGrade = isModelGrade(agentCfg, named);
  if (!namedGrade && (named || !grade && fallback)) {
    const id = find(named || fallback);
    const match = [...choices].find(([, list]) => list.includes(id));
    if (match) return { model: id, grade: match[0], note: null };
    if (named && named === request) throw Object.assign(new Error('Модель не разрешена для автоматического назначения или недоступна: ' + request), { status: 409, action: 'pick-model' });
  }
  const order = namedGrade ? [named] : [...new Set([grade, 'default', ...choices.keys()].filter(Boolean))];
  for (const key of order) {
    const model = choices.get(key)?.[0];
    if (!model) continue;
    const skipped = named && !namedGrade ? named : grades[key] && !catalogueHit([model], grades[key]) ? grades[key] : null;
    return { model, grade: key, note: skipped ? `Модель «${skipped}» недоступна для назначения. Уровень «${key}»: ${model}.` : null };
  }
  throw Object.assign(new Error('Нет доступной разрешённой модели для исполнителя' + (named ? ': ' + named : '')), { status: 409, action: 'pick-model' });
}

/**
 * Model ids referenced by agent/command files (agents.<id>.modelRefsScan): frontmatter `model:` values that look like ids
 * and tokens of a catalogue model family (Qwen, GLM, ...). available: in the discovered catalogue, null = not discovered.
 */
export function scanModelRefs(patterns, models) {
  const families = new Set(models.map((m) => family(m.id)).filter(Boolean));
  const discovered = models.some((m) => m.available !== null) ? new Set(models.filter((m) => m.available).map((m) => m.id)) : null;
  const refs = [];
  for (const file of (Array.isArray(patterns) ? patterns : []).flatMap(globFiles)) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] || '';
    const declared = front.match(/^model:\s*["']?([^"'\r\n#]+?)["']?\s*$/m)?.[1];
    const ids = new Set(declared && /\d/.test(declared) ? [declared] : []);
    for (const { id } of parseModelIds(text)) if (families.has(family(id))) ids.add(id);
    for (const model of ids) refs.push({ file, model, available: discovered ? !!catalogueHit(discovered, model) : null });
  }
  return refs;
}

export function createModelCatalog({ config, store, getUrl, onChange = () => {} }) {
  const db = store.db;
  const inflight = new Map(); // agentId -> { promise, handle }
  const applied = new Map();
  let sequence = 0;
  const meta = (agent) => db.agentMeta[agent] || {}; // reads never create entries
  const maxAgeMs = (agent) => (config.agents[agent]?.modelsDiscovery?.maxAgeHours ?? 24) * 3600000;
  const profileCache = new Map();
  function windowProfile(agent, refresh = false) {
    const cfg = config.agents[agent] ?? {};
    const userSettings = expandHome(cfg.userSettingsPath || process.env.HARNESS_USER_SETTINGS || path.join(os.homedir(), '.gigacode', 'settings.json'));
    const key = JSON.stringify([userSettings, cfg.launcher, cfg.command, cfg.node, cfg.cliEntry, cfg.env,
      cfg.settings?.model, cfg.settings?.provider, cfg.settings?.providers, meta(agent).version, meta(agent).connection?.probe?.version]);
    const cached = profileCache.get(agent);
    const now = Date.now();
    if (!refresh && cached?.key === key && cached.at <= now && now - cached.at < 1000) return cached.profile;
    let exe = null;
    let settings = null;
    try {
      const command = launchers[cfg.launcher].resolve(cfg);
      const executableArgs = command.args.filter(arg => !path.isAbsolute(arg) || /\.(?:[cm]?js|cmd|exe|bat|sh|py)$/iu.test(arg));
      exe = connectionKey({ ...command, args: executableArgs }, cfg);
    } catch {}
    try {
      const { mtimeMs, size, ino } = fs.statSync(userSettings);
      settings = [mtimeMs, size, ino];
    } catch {}
    const profile = createHash('sha256').update(JSON.stringify([key, exe, settings])).digest('hex');
    profileCache.set(agent, { key, at: now, profile });
    return profile;
  }

  function setWindow(windows, entry) {
    const key = entry.id.toLowerCase();
    const sameSource = (other) => other.source === entry.source && !!other.detail === !!entry.detail && other.precision === entry.precision;
    const observations = windowObservations(windows.get(key)).filter(other => other.profile === entry.profile && !sameSource(other));
    windows.delete(key);
    windows.set(key, [...observations, entry]);
  }

  function rememberWindow(agent, id, { limit, precision, detail = false, ...report }, profile) {
    if (!id || !Number.isSafeInteger(limit) || limit <= 0 || !['exact', 'approximate'].includes(precision) ||
        profile !== windowProfile(agent, true)) return false;
    const at = Date.now();
    const windows = new Map(Object.entries(meta(agent).catalog?.windows ?? {}));
    const { effective, reserve, thresholds, tier, policyPrecision } = report;
    setWindow(windows, { id, limit, precision, detail, source: 'context-command', at, profile,
      effective, reserve, thresholds, tier, policyPrecision, policyScope: 'estimate' });
    return save(agent, applied.get(agent) ?? 0, (current) => ({ ...current,
      windows: Object.fromEntries([...windows].slice(-256)),
    }));
  }

  function fallbackWindow(agent) {
    const limit = config.agents[agent]?.contextFallbackTokens;
    return Number.isSafeInteger(limit) && limit > 0 ? { limit, precision: 'approximate', source: 'global-fallback' } : null;
  }
  /** Discovery's own wait for the CLI's first word, longer than a chat's: a cold start with every user MCP server on a
   *  machine busy with other agents (modelsDiscovery.timeoutMs; default 2× firstEventTimeoutMs, at least 5 min). */
  const discoveryTimeoutMs = (agent) => {
    const a = config.agents[agent] || {};
    return a.modelsDiscovery?.timeoutMs || Math.max(300000, 2 * (a.firstEventTimeoutMs || launchers[a.launcher]?.defaults.firstEventTimeoutMs || 30000));
  };

  function save(agent, ticket, update) {
    if (ticket < (applied.get(agent) ?? 0)) return false;
    applied.set(agent, ticket);
    const previous = meta(agent).catalog;
    const revision = Math.max(Date.now(), (previous?.revision || 0) + 1);
    const next = { ...update(previous, revision), revision };
    db.agentMeta[agent] = { ...db.agentMeta[agent], catalog: next };
    store.save();
    onChange(agent, next.change?.id !== previous?.change?.id ? next.change : null);
    return true;
  }

  function refreshLoadIdentity(agent, discard = false) {
    const catalog = meta(agent).catalog;
    const readings = Object.entries(catalog?.loads ?? {});
    const ticket = discard ? ++sequence : applied.get(agent) ?? 0;
    if (discard) applied.set(agent, ticket);
    const profile = !discard && readings.length ? windowProfile(agent, true) : null;
    const retained = discard ? [] : readings.filter(([, entry]) => entry.profile === profile);
    // Clients keep the first model list for a revision, including its availability flags.
    const expired = !!catalog?.at && !isFresh(agent);
    if (retained.length !== readings.length || expired !== !!catalog?.availabilityExpired) {
      save(agent, ticket, current => ({ ...current, availabilityExpired: expired,
        loads: retained.length ? Object.fromEntries(retained) : undefined }));
    }
  }

  function missingAssignments(agent, ids) {
    const cfg = config.agents[agent];
    const assignments = Object.entries(cfg?.settings?.agents?.modelGrades || {});
    if (cfg?.model && cfg.model !== cfg.settings?.agents?.modelGrades?.default) assignments.push(['default', cfg.model]);
    return assignments.flatMap(([grade, id]) => id && !catalogueHit(ids, id) ? [{ grade, id }] : []);
  }

  function catalogueChange(agent, revision, previous, missing, fallback, at, added = [], removed = []) {
    const unreported = missing.filter(entry => !(previous?.missingAssignments || [])
      .some(old => old.grade === entry.grade && old.id === entry.id));
    if (!added.length && !removed.length && !unreported.length) return previous?.change;
    return { id: `${agent}:${revision}`, added, removed, affectedGrades: [...new Set(unreported.map(entry => entry.grade))],
      ...(unreported.length ? { missing: unreported } : {}), ...(fallback ? { fallback } : {}), at };
  }

  function accept(agent, ticket, { models, current, metrics }, source = 'new', observedProfile = null) {
    if (!Array.isArray(models) || !models.length || models.some(m => typeof m?.id !== 'string' || !m.id.trim())) return false;
    const profile = windowProfile(agent, !!observedProfile);
    if (observedProfile && profile !== observedProfile) return false;
    return save(agent, ticket, (previous, revision) => {
      const list = models.map(m => m.id);
      const old = previous?.models || [];
      const oldList = old.map(m => m.id);
      const matches = (id, from, to) => {
        const other = catalogueHit(to, id);
        return other && catalogueHit(from, other)?.toLowerCase() === id.toLowerCase();
      };
      const added = old.length ? list.filter(id => !matches(id, list, oldList)) : [];
      const removed = oldList.filter(id => !matches(id, oldList, list));
      const missing = missingAssignments(agent, list);
      const fallback = catalogueHit(list, source === 'new' && current ? current : previous?.providerDefault);
      const at = Date.now();
      const change = catalogueChange(agent, revision, previous, missing, fallback, at, added, removed);
      const windows = new Map(Object.entries(previous?.windows ?? {}));
      const loads = new Map(Object.entries(previous?.loads ?? {}).filter(([, entry]) => entry.profile === profile));
      for (const { id, reportedWindow } of models) {
        if (Number.isSafeInteger(reportedWindow?.limit) && reportedWindow.limit > 0 && ['exact', 'approximate'].includes(reportedWindow.precision)) {
          setWindow(windows, { limit: reportedWindow.limit, precision: reportedWindow.precision, id, source: 'catalogue', at, profile });
        }
      }
      for (const [id, level] of catalogueMetrics(metrics, list)) {
        loads.delete(id);
        if (level) loads.set(id, { level, source: 'catalogue', at, expiresAt: at + Math.min(maxAgeMs(agent), LOAD_TTL_MS), profile });
      }
      const previousWindows = new Map((previous?.profile === profile ? old : [])
        .filter(m => m.contextSource === 'known').map(m => [m.id, m.context]));
      return {
        models: models.map(({ reportedWindow: _reportedWindow, ...m }) => {
          const context = m.context ?? previousWindows.get(m.id);
          return context ? { ...m, context, contextSource: 'known' } : m;
        }),
        at, current: catalogueHit(list, current ?? previous?.current), providerDefault: fallback, change, missingAssignments: missing,
        profile, ...(windows.size ? { windows: Object.fromEntries([...windows].slice(-256)) } : {}),
        ...(loads.size ? { loads: Object.fromEntries([...loads].slice(-256)) } : {}),
        retired: [...new Set([...(previous?.retired || []), ...removed])].filter(id => !catalogueHit(list, id)).slice(-256),
      };
    });
  }

  function assess(agent) {
    refreshLoadIdentity(agent);
    const previous = meta(agent).catalog;
    if (!previous?.at || !previous.models?.length) return;
    const missing = missingAssignments(agent, previous.models.map(m => m.id));
    if (JSON.stringify(previous.missingAssignments || []) === JSON.stringify(missing)) return;
    save(agent, applied.get(agent) ?? 0, (current, revision) => ({ ...current, missingAssignments: missing,
      change: catalogueChange(agent, revision, current, missing, current.providerDefault, Date.now()) }));
  }

  function observe(agent, source) {
    const ticket = ++sequence;
    const profile = windowProfile(agent, true);
    return (catalogue) => {
      const observed = acpModelCatalogue(catalogue);
      return !!observed && accept(agent, ticket, observed, source, profile);
    };
  }

  async function run(agent, entry) {
    const agentCfg = config.agents[agent] || fail(404, `агент ${agent} не найден`);
    const md = agentCfg.modelsDiscovery;
    if (!md?.prompt) fail(400, `не настроен agents.${agent}.modelsDiscovery.prompt`);
    const giga = agentCfg.launcher === 'gigacode';
    const prompt = giga ? `/model ${UNKNOWN_MODEL_ID}` : md.prompt;
    const parseList = (text) => parseCatalogue(text) ?? (giga ? [] : parseModelIds(text, md.pattern));
    const { ticket } = entry;
    const observedProfile = windowProfile(agent, true);
    const failed = (error, timedOut = false) => save(agent, ticket, previous => ({
      ...previous, models: previous?.models || [], at: previous?.at ?? null, error, timedOut, errorAt: Date.now(),
    }));
    try {
      const launcher = launchers[agentCfg.launcher] || fail(400, `неизвестный лаунчер «${agentCfg.launcher}»`);
      const known = (catalog) => accept(agent, ticket, catalog, 'new', observedProfile);
      if (acpPrompt) {
        // a warm ACP process answers in a hidden session: no extra cold start of the CLI and its MCP servers, and its
        // session/new already names the catalogue (acpPrompt gives that list without any ask; null — no warm process).
        // An ask that comes back as prose (26.11 has no /models) keeps the catalogue the session named.
        const answer = await acpPrompt(agent, prompt).catch(() => null);
        if (ticket < (applied.get(agent) ?? 0)) return;
        if (answer) {
          const found = answer.models?.length ? answer.models : parseList(answer);
          if (found?.length) return known({ models: found, current: answer.current ?? parseCurrentModel(answer),
            ...(Array.isArray(answer.models) ? { metrics: answer.metrics } : {}) });
        }
      }
      // /models needs no MCP servers: the light run first (quickArgs, e.g. --safe-mode), the full one only if it answered
      // without ids — never after a timeout: a start too slow without the MCP servers is slower still with all of them
      const quick = db.agentMeta?.[agent]?.quickArgsBroken ? [] : agentCfg.quickArgs ?? launcher.defaults?.quickArgs ?? [];
      const approval = md.approvalMode ? { approvalMode: md.approvalMode } : {};
      const timeoutMs = discoveryTimeoutMs(agent);
      let res = null;
      for (const extraArgs of quick.length ? [quick, []] : [[]]) {
        const out = await runHelper({
          config, store, getUrl, agent, kind: 'discovery', prompt, extraArgs, ...approval, firstEventTimeoutMs: timeoutMs, onHandle: (handle) => { entry.handle = handle; },
        });
        // a CLI where /models is not a command handed the text to the model: its answer names no catalogue (26.11+)
        const text = out.resultText || out.text;
        res = out.res;
        if (res.timedOut) break;
        const models = parseList(text);
        if (models.length) return known({ models, current: parseCurrentModel(text) });
      }
      // a timeout is a busy machine, not a broken CLI: said as such, and tried again sooner (ensureFresh)
      if (res.timedOut) return failed(`CLI не ответил за ${Math.round(timeoutMs / 1000)} с`, true);
      // stderr warnings («MCP server(s) failed to start: java-lsp») are not why no model ids came back
      const stderr = res.stderrTail.trim().split('\n').filter((l) => l.trim() && !/^\s*Warning:/i.test(l)).slice(-3).join(' ');
      const why = (res.error && !/^\s*Warning:/i.test(res.error) ? res.error : null) || stderr || 'в ответе нет id моделей';
      failed(why.slice(0, 500));
    } catch (e) {
      failed(e.message);
    }
  }

  let acpPrompt = null; // set by the server once sessions exist (warm ACP processes)

  function discover(agent) {
    if (!inflight.has(agent)) {
      const entry = { handle: null, ticket: ++sequence };
      inflight.set(agent, entry); // before run(): it records its process handle synchronously
      entry.promise = run(agent, entry).finally(() => inflight.delete(agent));
    }
    return inflight.get(agent).promise.then(() => meta(agent).catalog);
  }

  const isFresh = (agent) => {
    const c = meta(agent).catalog;
    const now = Date.now();
    return c?.at > 0 && c.at <= now && now - c.at < maxAgeMs(agent);
  };

  /** Lazy refresh: starts a background discovery when the catalogue is missing/stale (failures wait maxAge too). */
  function ensureFresh(agent) {
    const a = config.agents[agent];
    if (!a || a.enabled === false || !a.modelsDiscovery?.prompt) return;
    // tests (test/helpers.js): never start a real CLI in the background — on a machine with GigaCode installed every
    // test server opened a browser login for it
    if (process.env.HARNESS_TEST_NO_REAL_CLI && a.launcher !== 'mock') return;
    if (inflight.has(agent)) return inflight.get(agent).promise.catch(() => {});
    const c = meta(agent).catalog;
    const now = Date.now();
    const last = Math.max(c?.at <= now ? c.at : 0, c?.errorAt <= now ? c.errorAt : 0);
    const wait = c?.error ? Math.min(maxAgeMs(agent), RETRY_MS) : maxAgeMs(agent); // «повторю позже»
    if (!last || now - last >= wait) return discover(agent).catch(() => {});
  }

  /** Config entries (order, labels) + discovered + seen, deduped; available = in a successful discovery (null = unknown). */
  /** Keep exact wire IDs and attach explicit CLI or configured window sizes. */
  function merged(agent) {
    refreshLoadIdentity(agent);
    const a = config.agents[agent] || {};
    const m = meta(agent);
    const discovered = m.catalog?.at ? m.catalog.models : null;
    const known = discovered && new Set(discovered.map(x => x.id));
    // Keep the first case-insensitive match, as catalogueHit does, without rescanning all models per row.
    const exact = new Map();
    for (const id of known ?? []) {
      const key = id.toLowerCase();
      if (!exact.has(key)) exact.set(key, id);
    }
    const confirmedAvailability = !!known?.size && isFresh(agent);
    const listedModels = new Map((discovered ?? []).map(entry => [entry.id, entry]));
    const entries = new Map();
    const manual = new Map();
    const add = (entry, configured = false) => {
      const hit = known && (exact.get(entry.id.toLowerCase()) ?? catalogueHit(known, entry.id));
      const id = hit || entry.id;
      const key = id.toLowerCase();
      if (configured && entry.context != null && !manual.has(key)) manual.set(key, entry.context);
      const current = entries.get(key);
      const reported = hit && listedModels.get(hit);
      const knownContext = reported?.contextSource === 'known' ? reported.context : null;
      const context = knownContext ?? (configured ? entry.context : null);
      const contextSource = knownContext ? 'known' : 'configured';
      if (!current) {
        const { context: _context, load: _load, acpNominal: _nominal, ...fields } = entry;
        entries.set(key, { ...fields, id, ...(context ? { context, contextSource } : {}), available: confirmedAvailability ? !!hit : null });
      } else if (context && !current.context) {
        current.context = context;
        current.contextSource = contextSource;
      }
    };
    for (const e of a.models || []) add(e, true);
    for (const e of m.catalog?.models || []) add(e);
    for (const id of m.catalog?.retired || []) add({ id });
    const policy = a.settings?.agents;
    for (const id of [...Object.values(policy?.modelGrades ?? {}), ...Object.values(policy?.modelGradeFallbacks ?? {}).flat()]) {
      if (typeof id === 'string' && id.trim()) add({ id });
    }
    for (const id of m.models || []) add({ id });
    const windows = m.catalog?.windows;
    const loads = m.catalog?.loads;
    const profile = (windows || loads || m.catalog?.profile) && windowProfile(agent);
    const catalogueStale = !isFresh(agent) || m.catalog?.profile !== profile;
    const scopedWindows = new Map();
    for (const [id, observations] of Object.entries(windows ?? {})) {
      const measurements = windowObservations(observations).filter(window => window.profile === profile);
      if (!measurements.length) continue;
      scopedWindows.set(id, measurements);
      const measuredId = measurements[0].id;
      if (measuredId && !entries.has(id)) add({ id: measuredId });
    }
    const windowAliases = new Map();
    for (const id of scopedWindows.keys()) {
      if (entries.has(id)) continue;
      // Discovery can add or remove a display suffix. Reuse an observation only when
      // both the current IDs and the measured IDs identify the same unique pair.
      const alias = catalogueHit(entries.keys(), id);
      if (alias && catalogueHit(scopedWindows.keys(), alias) === id) windowAliases.set(alias, id);
    }
    const now = Date.now();
    const ttl = maxAgeMs(agent);
    const isCurrent = (observation) => observation.at > 0 && observation.at <= now && now - observation.at < ttl;
    const rank = (observation) => !isCurrent(observation) ? 3 : observation.source === 'catalogue' ? 0 : observation.detail ? 1 : 2;
    for (const model of entries.values()) {
      const id = model.id.toLowerCase();
      const reading = loads && Object.hasOwn(loads, model.id) ? loads[model.id] : null;
      const scoped = reading && reading.profile === profile && Number.isFinite(reading.at) && Number.isFinite(reading.expiresAt);
      model.load = scoped ? { level: reading.at <= now && now < reading.expiresAt && LOAD_LEVELS.has(reading.level) ? reading.level : 'unknown',
        source: reading.source, at: reading.at, expiresAt: reading.expiresAt } : { level: 'unknown', source: null, at: null, expiresAt: null };
      const measurements = (scopedWindows.get(id) ?? scopedWindows.get(windowAliases.get(id)) ?? [])
        .sort((a, b) => rank(a) - rank(b) || Number(b.precision === 'exact') - Number(a.precision === 'exact') || b.at - a.at);
      const observed = measurements[0];
      const policy = measurements.find(entry => entry.policyPrecision || entry.tier);
      const listed = listedModels.get(model.id);
      const labelWindow = parseContextWindow(listed && suffix(listed.id));
      const configured = parseContextWindow(manual.get(id));
      // The ACP value can be a CLI default. Keep it on this exact catalogue
      // row only, outside measured windows, aliases and compaction policy.
      const nominal = listed?.acpNominal;
      const acpWindow = m.catalog?.profile === profile && Number.isSafeInteger(nominal) && nominal > 0
        ? { limit: nominal, source: 'acp', precision: 'exact', at: m.catalog.at, stale: catalogueStale } : null;
      const measured = observed && { ...observed, stale: !isCurrent(observed) };
      const preferAcp = acpWindow && !acpWindow.stale && (!measured || measured.stale || measured.precision !== 'exact');
      const contextWindow = (preferAcp ? acpWindow : measured)
        || (configured && { ...configured, source: 'configured' })
        || fallbackWindow(agent)
        || acpWindow
        || (labelWindow && { ...labelWindow, source: 'catalogue-label', at: m.catalog.at, stale: catalogueStale });
      if (contextWindow) {
        const { id: _id, profile: _profile, ...view } = contextWindow;
        model.contextWindow = { ...view, nominal: view.limit, ...(policy ? {
          effective: policy.effective, reserve: policy.reserve, thresholds: policy.thresholds, tier: policy.tier,
          policyScope: 'estimate', policyPrecision: policy.policyPrecision, policyAt: policy.at,
          policyStale: !isCurrent(policy),
        } : {}) };
      }
    }
    return [...entries.values()];
  }

  /** Models known to be unavailable (fresh successful discovery only), with or without the context suffix. */
  function unavailable(agent) {
    const available = known(agent);
    return { has: (id) => !!id && !!available.size && !catalogueHit(available, id),
      size: available.size ? merged(agent).filter(e => e.available === false).length : 0 };
  }

  /** Ids a fresh successful discovery lists (empty: never discovered — nothing can be called missing). */
  function known(agent) {
    const m = meta(agent);
    return isFresh(agent) ? new Set((m.catalog?.models || []).map((x) => x.id)) : new Set();
  }

  /** The model a chat starts on when it names none: the harness's own settings (a grade resolved to a real id), else the
   *  one the CLI's settings start with (`model.name`). This is NOT what a chat runs now — that only the agent says. */
  function configured(agent, sessionModel) {
    const cfg = config.agents[agent] || {};
    const grades = cfg.settings?.agents?.modelGrades || {};
    const chosen = sessionModel ? (GRADES.includes(sessionModel) ? grades[sessionModel] : sessionModel) : null;
    const requested = chosen || cfg.model || grades.default || defaultModelOf(cfg) || null;
    const ids = known(agent);
    return catalogueHit(ids, requested) || (sessionModel || !ids.size ? requested :
      catalogueHit(ids, grades.default) || catalogueHit(ids, meta(agent).catalog?.providerDefault));
  }

  return {
    observe,
    windowProfile,
    rememberWindow,
    fallbackWindow,
    assess,
    refreshLoadIdentity,
    current: (agent) => meta(agent).catalog?.providerDefault ?? null,
    useAcp(fn) {
      acpPrompt = fn;
    },
    discover,
    ensureFresh,
    running: configured,
    merged,
    unavailable,
    known,
    isFresh,
    info: (agent) => {
      refreshLoadIdentity(agent);
      const c = meta(agent).catalog;
      return { at: c?.at ?? null, revision: c?.revision ?? 0, change: c?.change ?? null, error: c?.error ?? null, timedOut: !!(c?.error && c.timedOut), running: inflight.has(agent) };
    },
    /** Stops discovery runs (they are ours, not user turns) and waits for them, so the data dir is released. */
    async close() {
      const runs = [...inflight.values()];
      for (const { handle } of runs) handle?.stop(); // the runner never signals an exited child (reused pid)
      if (!runs.length) return;
      let timer;
      await Promise.race([Promise.all(runs.map((r) => r.promise.catch(() => {}))), new Promise((r) => { timer = setTimeout(r, 5000); })]);
      clearTimeout(timer);
    },
  };
}

// Use an existing catalogue only. An explicit chat model, a worker profile and a
// manual execution strategy take priority over automatic coordinator selection.
export function coordinatorGrade(session, cfg, known) {
  const route = session.workRoute;
  if (!route || route.preference !== 'adaptive' || route.state !== 'ready' || route.assessmentPending ||
      session.parentId || session.model || session.userModelOverride || session.modelGrade || !known?.size ||
      route.executionMode === 'plan') return null;
  const order = route.strategy === 'direct' ? ['fast'] : session.investigationOnly ? ['explore', 'fast']
    : route.executionMode === 'team' ? ['strong', 'senior'] : [];
  const allowed = gradeChoices(cfg, known);
  return order.find(key => allowed.get(key)?.length) ?? null;
}
