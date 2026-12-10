// Model catalogue that survives renames (docs/ARCHITECTURE.md): ids are DISCOVERED by asking the agent CLI itself
// (agents.<id>.modelsDiscovery.prompt, gigacode "/models"; a CLI without that command answers "/model <bogus>" with the
// whole list — modelsDiscovery.fallbackPrompt, on by default), merged with ids seen in system/init events and with the
// config catalogue (labels/descriptions/order only). Discovery runs headless in <dataDir>/chats/helper/discovery/<agent>,
// one at a time per agent, in the background; failures are stored, never fatal.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from './config.js';
import { launchers } from './launchers.js';
import { runHelper } from './helper.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9.-]{3,79}/g;
const CONTEXT_RE = /^\d{2,4}[kKmM]$/;
const RETRY_MS = 3600000; // a failed discovery is tried again after an hour (or maxAgeHours, if shorter)
const UNKNOWN_MODEL_ID = 'harness-catalogue-probe'; // never a real id: only a bogus one makes /model print the list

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
export function parseCatalogue(text, context = null) {
  const answer = String(text).match(/Available models:\s*([^\n]+)/i)?.[1];
  if (!answer) return null;
  const ids = answer.split(/[,;]/).map(s => s.trim().replace(/\.$/, ''));
  if (ids.some(id => !/^[\w./-]+$/.test(id) || !/[A-Za-z]/.test(id) || !/\d/.test(id) || !id.includes('-'))) return null;
  return ids.map(id => context ? { id, context } : { id });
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

export function acpModelCatalogue(value) {
  const { availableModels, currentModelId } = value || {};
  if (!Array.isArray(availableModels) || !availableModels.length) return null;
  const models = availableModels.map(m => ({ id: m?.modelId ?? m?.id }));
  if (models.some(m => typeof m.id !== 'string' || !m.id.trim())) return null;
  if (typeof currentModelId !== 'string' || !catalogueHit(models.map(m => m.id), currentModelId)) return null;
  return { models, current: currentModelId ?? null };
}

/** Grades the harness knows (the review loop, the UI, agents.<id>.settings.agents.modelGrades). */
export const GRADES = ['default', 'fast', 'strong', 'review', 'explore'];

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

/**
 * Picks the model for a sub-agent: one place for worker_run / the `agent` tool, worker_start and the harness review.
 * `wanted` is what the caller asked for — empty, a grade name or a model id:
 *   - a grade takes its model from the catalogue; a grade whose model is gone runs with no model (the CLI default),
 *     never as an error;
 *   - an explicit id keeps the catalogue's own spelling (context suffixes do not make another model), else stays as typed;
 *   - empty: the grade of the (agent) profile (a reviewer `review`), else `fallback` — the session's own model, i.e. the
 *     orchestrator's; then a grade that is there, else the CLI default — a sub-agent always starts.
 * Without a discovered catalogue (`known` empty) nothing is checked and grades resolve by their config alone.
 */
export function resolveSubagentModel({ agentCfg = {}, wanted = null, grade = null, known = new Set(), fallback = null, profileModel = null }) {
  const grades = agentCfg.settings?.agents?.modelGrades || {};
  // the agent file's own `model:` (a grade or an id) when the caller named none; an id the fresh catalogue no longer
  // lists would kill the CLI — then the role grade / the caller's model, with a note: renamed models need no file edits
  const own = String(profileModel ?? '').trim();
  if (!String(wanted ?? '').trim() && own && own.toLowerCase() !== 'inherit') {
    if (Object.hasOwn(grades, own) || !known.size || catalogueHit(known, own)) return resolveSubagentModel({ agentCfg, wanted: own, grade, known, fallback });
    const r = resolveSubagentModel({ agentCfg, grade, known, fallback });
    return { ...r, note: `Модели «${own}» из файла агента нет в каталоге — ${r.model ? `запуск на ${r.model}` : 'запуск с моделью по умолчанию'}` };
  }
  const model = (g) => catalogueHit(known, grades[g] ?? null);
  const name = String(wanted ?? '').trim();
  // «inherit» is not a model id but «take mine»: GigaCode kills the process on a foreign id ("not present in the current
  // backend catalogue"), so such a value goes the way of an empty one — the profile's grade, then the caller's model
  if (name && name.toLowerCase() !== 'inherit') {
    if (Object.hasOwn(grades, name)) {
      // a grade the caller asked for is obeyed literally: its model or, when that model left the catalogue, the CLI
      // default and a note — never silently another family
      const id = grades[name] || null;
      if (!id) return { model: null, grade: name, note: `Уровень «${name}» не настроен — запуск с моделью по умолчанию` };
      const hit = model(name);
      if (hit) return { model: hit, grade: name, note: null };
      if (!known.size) return { model: id, grade: name, note: null }; // never discovered: the CLI decides
      return { model: null, grade: name, note: `Модель уровня «${name}» (${id}) не найдена в каталоге — запуск с моделью по умолчанию` };
    }
    return { model: catalogueHit(known, name) ?? name, grade: null, note: null };
  }
  // the profile's role grade; then the caller's own model (the orchestrator's) — the harness has no one default model:
  // a renamed catalogue must not quietly move a sub-agent to another workhorse; then any grade that is there
  if (grade && grades[grade]) {
    const hit = model(grade);
    if (hit) return { model: hit, grade, note: null };
    if (!known.size) return { model: grades[grade], grade, note: null };
  }
  if (fallback && (!known.size || catalogueHit(known, fallback))) return { model: catalogueHit(known, fallback) ?? fallback, grade: null, note: null };
  for (const g of GRADES) {
    if (!grades[g]) continue;
    const hit = model(g);
    if (hit) return { model: hit, grade: g, note: null };
  }
  return { model: null, grade: null, note: null };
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

  function accept(agent, ticket, { models, current }, source = 'new') {
    if (!Array.isArray(models) || !models.length || models.some(m => typeof m?.id !== 'string' || !m.id.trim())) return false;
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
      const previousWindows = new Map(old.map(m => [m.id, m.context ?? suffix(m.id)]));
      return {
        models: models.map(m => {
          const previousId = matches(m.id, list, oldList) ? catalogueHit(oldList, m.id) : null;
          const context = m.context ?? suffix(m.id) ?? previousWindows.get(previousId);
          return context ? { ...m, context } : m;
        }),
        at, current: catalogueHit(list, current ?? previous?.current), providerDefault: fallback, change, missingAssignments: missing,
        retired: [...new Set([...(previous?.retired || []), ...removed])].filter(id => !catalogueHit(list, id)).slice(-256),
      };
    });
  }

  function assess(agent) {
    const previous = meta(agent).catalog;
    if (!previous?.at || !previous.models?.length) return;
    const missing = missingAssignments(agent, previous.models.map(m => m.id));
    if (JSON.stringify(previous.missingAssignments || []) === JSON.stringify(missing)) return;
    save(agent, applied.get(agent) ?? 0, (current, revision) => ({ ...current, missingAssignments: missing,
      change: catalogueChange(agent, revision, current, missing, current.providerDefault, Date.now()) }));
  }

  function observe(agent, source) {
    const ticket = ++sequence;
    return (catalogue) => {
      const observed = acpModelCatalogue(catalogue);
      return !!observed && accept(agent, ticket, observed, source);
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
    const failed = (error, timedOut = false) => save(agent, ticket, previous => ({
      ...previous, models: previous?.models || [], at: previous?.at ?? null, error, timedOut, errorAt: Date.now(),
    }));
    try {
      const launcher = launchers[agentCfg.launcher] || fail(400, `неизвестный лаунчер «${agentCfg.launcher}»`);
      const known = (catalog) => accept(agent, ticket, catalog);
      if (acpPrompt) {
        // a warm ACP process answers in a hidden session: no extra cold start of the CLI and its MCP servers, and its
        // session/new already names the catalogue (acpPrompt gives that list without any ask; null — no warm process).
        // An ask that comes back as prose (26.11 has no /models) keeps the catalogue the session named.
        const answer = await acpPrompt(agent, prompt).catch(() => null);
        if (ticket < (applied.get(agent) ?? 0)) return;
        if (answer) {
          const found = answer.models?.length ? answer.models : parseList(answer);
          if (found?.length) return known({ models: found, current: answer.current ?? parseCurrentModel(answer) });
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
    return !!c?.at && Date.now() - c.at < maxAgeMs(agent);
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
    const last = Math.max(c?.at || 0, c?.errorAt || 0);
    const wait = c?.error ? Math.min(maxAgeMs(agent), RETRY_MS) : maxAgeMs(agent); // «повторю позже»
    if (!c || Date.now() - last > wait) return discover(agent).catch(() => {});
  }

  /** Config entries (order, labels) + discovered + seen, deduped; available = in a successful discovery (null = unknown). */
  /**
   * One entry per base id (the /models answer says DeepSeek-V4.1-Flash-1017-262k, the CLI and the config
   * DeepSeek-V4.1-Flash-1017): id = the config id if any, else the discovered one; label from the config; context from
   * the discovered id's suffix; available = the base id is in a successful discovery (null = unknown).
   */
  function merged(agent) {
    const a = config.agents[agent] || {};
    const m = meta(agent);
    const discovered = m.catalog?.at ? m.catalog.models : null;
    const known = discovered && new Set(discovered.map(x => x.id));
    const entries = new Map();
    const add = (entry, configured = false) => {
      const hit = known && catalogueHit(known, entry.id);
      const id = hit || entry.id;
      const key = id.toLowerCase();
      const current = entries.get(key);
      const reported = hit && discovered.find(m => m.id === hit);
      const knownContext = reported?.context ?? (hit ? suffix(id) : null);
      const configuredContext = configured ? entry.context ?? suffix(entry.id) : null;
      const context = knownContext ?? configuredContext ?? suffix(id);
      const contextSource = knownContext || (!configuredContext && context) ? 'known' : context ? 'configured' : null;
      if (!current) {
        const { context: _context, ...fields } = entry;
        entries.set(key, { ...fields, id, ...(context ? { context, contextSource } : {}), available: known ? !!hit : null });
      } else if (context && !current.context) {
        current.context = context;
        current.contextSource = contextSource;
      }
    };
    for (const e of a.models || []) add(e, true);
    for (const e of m.catalog?.models || []) add(e);
    for (const id of m.catalog?.retired || []) add({ id });
    for (const id of m.models || []) add({ id });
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
    assess,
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
