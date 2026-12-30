/**
 * ============================================================================================
 *  INTEGRATION SEAM: external task tracker (onework / sbertrack) <-> board tasks
 * ============================================================================================
 *
 *  Contract (all throw an Error with status 501 when not enabled/configured):
 *    importTasks({ config, mcp, tasks }) -> { imported, updated }
 *    getExternal({ config, mcp, tasks, task }) -> { key, title, fields, description, attributes, links, attachments }   (lazy details)
 *    importChildren({ config, mcp, tasks, task }) -> { imported, updated, failed? }   decomposition children as subtasks
 *    getTransitions({ config, mcp, tasks, task }) -> { current, transitions: [{ id, label }] }
 *    transitionTask({ config, mcp, tasks, task, transition?, status?, comment? }) -> Task       (explicit user action)
 *    syncColumn({ config, mcp, tasks, task, status }) -> { transition }   board move -> tracker (board.moveSyncsTracker):
 *      board.columnTransitions[status] if available, else the first transition whose TARGET status is in that column's
 *      trackerStatuses; throws (status 409) when none fits
 *      config  full harness config; reads config.integrations.tasks
 *      mcp     MCP manager (server/mcp-client.js): mcp.callTool(server, tool, args) -> raw MCP result
 *      tasks   task store (server/tasks.js): all(), create(fields, by), update(id, fields, by)
 *
 *  Board semantics (docs/ARCHITECTURE.md "Board <-> tracker semantics"): dedupe by source + externalId, nothing is
 *  ever deleted, new closed items are not added, the column follows statusMap(externalStatus) unless the user
 *  moved the card (statusManual), hidden tasks stay hidden, only changed tasks are updated.
 *
 *  Two modes, chosen by integrations.tasks.format:
 *   - "onework-markdown" (default config): the onework MCP tools answer MARKDOWN (docs/GIGACODE-FACTS.md §5).
 *       find: tools.find {space_code: <space>, assignee: "me", page_size: 100, page_number: n} while has_next
 *             lines "N. **<KEY>** — <summary> [<status> | <priority>] @<assignee>" (no description in the list)
 *       get:  tools.get {key} -> "- **Field**: value" list, description, "### Attributes"
 *       meta: tools.meta {key, include_fields: false, include_transitions: true} -> current status + transitions
 *       transition: tools.transition {key, transition, comment?}
       links: tools.links {key, page_size: 100, page_number: n} while has_next (<= 5 pages) -> "<SRC> **<type>** -> <DST>";
             `decomposition` links from this key point at its children
 *       Tool errors arrive as text ("... reported tool error ...", {"error":"..."}) and are raised as errors.
 *       externalUrl = urlTemplate with {key} (empty template -> null).
 *   - "json" (any other value): declarative mapping of a JSON tool result: itemsPath, map, statusMap, closedStatuses,
 *       priorityMap, transition.args template with {key} {status} {comment}.
 *
 *  To switch providers: usually config only (`node scripts/mcp-call.js <server> --list` shows the tools). Edit THIS
 *  file when the provider needs pagination of another kind, several calls per item or subtasks from links.
 * ============================================================================================
 */
import { createHash } from 'node:crypto';
import { redactHistory } from '../acp-recovery.js';
import { bindingTaskKey, configuredTaskKey } from '../task-intent.js';
import { toolResultValue } from '../mcp-client.js';
import { STATUSES, PRIORITIES, managedDelivery, watchTaskBinding } from '../tasks.js';
import { fillTemplate } from './pr.js';
import { jobStep } from '../jobs.js';
import { runMutation } from './mutations.js';

export const getPath = (obj, p) => (!p ? obj : String(p).split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj));

const MAX_PAGES = 20;
export const ONEWORK_STATUS_MAP = {
  todo: 'todo', created: 'todo', new: 'todo', open: 'todo', development: 'in_progress', to_code_review: 'review', code_review: 'review', qa: 'review',
  ready_for_ift: 'review', ift: 'review', ready_for_uat: 'review', done: 'done',
};
export const ONEWORK_PRIORITY_MAP = { low: 'low', mid: 'medium', medium: 'medium', high: 'high' };
/** Tracker statuses that mean «closed» when integrations.tasks.closedStatuses is not set (onework uses `closed`). */
export const DEFAULT_CLOSED_STATUSES = ['done', 'closed', 'cancelled', 'canceled', 'declined', 'resolved', 'rejected'];
const closedSet = (cfg) => new Set((cfg?.closedStatuses ?? DEFAULT_CLOSED_STATUSES).map((x) => String(x).toLowerCase()));

/**
 * A task closed in the tracker: never taken into work (no takenAt, no assignee, no worktrees) → hidden from the board
 * (once, with a log line); taken into work → done, even from a hand-placed column (closing in the tracker wins). Never
 * auto-hidden once taken.
 */
function settleClosed(tasks, t) {
  const taken = t.takenAt || t.assigneeSessionId || t.worktrees?.length;
  if (!taken) {
    if (t.hidden) return null;
    tasks.update(t.id, { hidden: true }, 'harness');
    tasks.addLog(t.id, 'harness', 'Закрыта в трекере — скрыта с доски', 'status', { externalStatus: t.externalStatus });
    return 'updated';
  }
  if (t.status === 'done' || managedDelivery(t)) return null;
  tasks.update(t.id, { status: 'done' }, 'harness');
  tasks.addLog(t.id, 'harness', 'Закрыта в трекере — перенесена в «Готово»', 'status', { externalStatus: t.externalStatus });
  return 'updated';
}

/** Startup pass: the closed rule applied to tasks imported before it existed. → number changed */
export function settleClosedTasks(config, tasks) {
  const closed = closedSet(config.integrations?.tasks);
  let n = 0;
  for (const t of tasks.all()) {
    if (t.source && t.externalId && t.externalStatus && closed.has(String(t.externalStatus).toLowerCase()) && settleClosed(tasks, t)) n++;
  }
  return n;
}

/** Board column of a tracker status: board.columns[].trackerStatuses first, statusMap as the fallback. */
export function statusFor(config, ext) {
  if (ext == null) return null;
  const col = (config.board?.columns || []).find((c) => (c.trackerStatuses || []).includes(ext));
  if (col) return col.status;
  const cfg = config.integrations?.tasks || {};
  return (cfg.statusMap || (markdown(cfg) ? ONEWORK_STATUS_MAP : {}))[ext] ?? null;
}

const asStr = (v) => (v == null ? null : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v));
const disabled = (what) => Object.assign(new Error(what), { status: 501 });
const markdown = (cfg) => cfg.format === 'onework-markdown';

// Scope for a correction message in the same live turn's context. Never use
// this as a permission, an operation receipt or evidence for crash recovery.
export function taskLookup(tool, cfg, calls) {
  const match = /^mcp__([\w.-]{1,96}?)__([\w.-]{1,128})$/.exec(tool.mcpCall ?? '');
  if (!match || tool.mcpIdentityConflict || tool.name !== tool.mcpCall && tool.name !== match[2]) return false;
  const [, server, name] = match;
  if (server === cfg?.server && [cfg.tools?.get, cfg.tools?.find].includes(name)) return true;
  // Only the paired search and context tools of the same provider. A tool
  // whose name simply contains "search" is not sufficient.
  const reader = server + '_getTaskContext';
  return (name === reader || name === server + '_search') && calls.some(({ tool: other }) =>
    other.mcpCall === 'mcp__' + server + '__' + reader && !other.mcpIdentityConflict && other.status === 'ok');
}

function settings(config) {
  const cfg = config.integrations?.tasks;
  if (!cfg?.enabled) throw disabled('Интеграция с трекером выключена (integrations.tasks.enabled)');
  return cfg;
}

// ---- markdown parsing (onework) ----

/** Tool errors come back as text; raise them with the inner message. */
export function checkToolError(text) {
  if (!/reported tool error/i.test(text) && !/^\s*[[{][\s\S]*"error"\s*:\s*"/.test(text)) return;
  const inner = text.match(/"error"\s*:\s*"((?:[^"\\]|\\.)*)"/)?.[1];
  let message = text.slice(0, 300);
  try { if (inner) message = JSON.parse(`"${inner}"`); } catch {}
  throw Object.assign(new Error(`трекер: ${message}`), { status: 502 });
}

export function parseFindIssues(text) {
  const items = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*\d+\.\s+\*\*([^*]+)\*\*\s+[—–-]\s+(.*?)\s+\[([^|\]]*?)\s*\|\s*([^\]]*?)\]\s*(?:@(\S*))?\s*$/);
    if (m) items.push({ key: m[1].trim(), summary: m[2].trim(), status: m[3].trim(), priority: m[4].trim(), assignee: m[5] ?? null });
  }
  return { items, hasNext: /has_next:\s*true/i.test(text) };
}

const fieldLine = (line) => line.match(/^\s*-\s+\*\*([^*]+)\*\*:\s*(.*)$/);
// an attribute of sbertrack_getIssue: "**БТ Сбертрек** (`br_st`, text)" — the value on the next, indented line(s)
const attributeLine = (line) => line.match(/^\s*\*\*(.+?)\*\*\s*(?:\(`([^`]+)`[^)]*\))?\s*$/);

export function parseIssue(text) {
  const lines = text.split(/\r?\n/);
  // Only the card heading identifies the issue. The description can contain other issue headings.
  const head = lines.find(line => line.trim())?.trim().match(/^#{1,2}\s+([A-Z][A-Z0-9_]+-\d+)(?:\s+[—–-]\s+|:\s*)(.*)$/);
  const fields = {};
  const attributes = {};
  const desc = [];
  let section = 'top'; // top -> fields -> description -> attributes
  let attribute = null; // the attribute whose indented lines are being read
  for (const line of lines) {
    if (/^#{1,2}\s/.test(line) && section === 'top') continue;
    if (/^###\s+Attributes/i.test(line)) {
      section = 'attributes';
      continue;
    }
    if (section === 'attributes') {
      const f = fieldLine(line); // a listing in the bullet shape ("- **Sprint**: S54") reads the same
      const a = f ? [null, f[1].trim()] : attributeLine(line);
      if (a) {
        attribute = a[1].trim();
        attributes[attribute] = f ? f[2].trim() : '';
        continue;
      }
      // its value: the lines indented under it (code blocks inside keep their own indentation)
      if (attribute && line.trim() && /^\s/.test(line)) attributes[attribute] = attributes[attribute] ? `${attributes[attribute]}\n${line.trim()}` : line.trim();
      continue;
    }
    const f = fieldLine(line);
    if (f && (section === 'top' || section === 'fields')) {
      section = 'fields';
      fields[f[1].trim()] = f[2].trim();
    } else if (section === 'fields' || section === 'description') {
      if (section === 'fields' && !line.trim()) continue;
      section = 'description';
      desc.push(line);
    }
  }
  return { key: head?.[1] ?? null, title: head?.[2]?.trim() ?? null, fields, description: desc.join('\n').trim(), attributes,
    attachments: issueAttachments(lines, attributes) };
}

export function parseLinks(text) {
  const links = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:\d+\.\s+)?(\S+)\s+\*\*([^*]+)\*\*\s*(?:->|→)\s*(\S+)\s*$/);
    if (m) links.push({ type: m[2].trim(), from: m[1], to: m[3] });
  }
  return { links, hasNext: /has_next:\s*true/i.test(text) };
}

export function parseIssueMeta(text) {
  const cur = text.match(/Current Status:\s*(.*?)\s*(?:\(`([^`]+)`\))?\s*$/m);
  const transitions = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*-\s+`([^`]+)`\s*(?:→|->)\s*(.*?)\s*(?:\(`([^`]+)`\))?\s*$/);
    if (m) transitions.push({ id: m[1], label: m[2] || m[1], target: m[3] ?? null });
  }
  return { current: cur ? cur[2] || cur[1] : null, transitions };
}

async function callText(mcp, cfg, tool, args, { mutation = false } = {}) {
  const call = mutation ? mcp.callTool : mcp.callReadTool || mcp.callTool;
  const value = toolResultValue(await call.call(mcp, cfg.server, tool, args));
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  checkToolError(text);
  return text;
}

const toolOf = (cfg, name) => cfg.tools?.[name] || (name === 'find' ? cfg.tool : null) || (() => { throw disabled(`не настроен integrations.tasks.tools.${name}`); })();

// ---- import ----

const priorIssue = task => ({
  id: task.id, current: watchTaskBinding(task), status: task.externalStatus, title: task.title,
  priority: task.priority, description: task.description, parentId: task.parentId,
});
const priorIssues = (tasks, source) => new Map(tasks.all().filter(t => t.source === source).map(t => [t.externalId, priorIssue(t)]));

/** closed (sync only): a new closed issue is not imported; a known one gets the closed rule (settleClosed). */
function upsert(config, tasks, source, externalId, fields, closed, { createExtra = {}, before } = {}) {
  // A previous page can predate a transition, rebind or first import of this key.
  if (before && !before.current()) return null;
  const mapped = statusFor(config, fields.externalStatus);
  const existing = tasks.all().find((t) => t.source === source && t.externalId === externalId);
  if (before?.id !== existing?.id) return null;
  if (existing) {
    if (before.status !== existing.externalStatus) return null;
    const patch = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    if (before.title !== existing.title) delete patch.title;
    if (before.priority !== existing.priority) delete patch.priority;
    if (before.description !== existing.description) delete patch.description;
    if (patch.attachments && JSON.stringify(existing.attachments ?? []) === JSON.stringify(patch.attachments)) delete patch.attachments;
    if (!existing.statusManual && STATUSES.includes(mapped) && !(mapped === 'done' && managedDelivery(existing))) patch.status = mapped;
    let changed = null;
    if (Object.entries(patch).some(([k, v]) => existing[k] !== v)) {
      tasks.update(existing.id, patch, 'harness');
      changed = 'updated';
    }
    return (closed && settleClosed(tasks, tasks.find(existing.id))) || changed;
  }
  if (closed) return null;
  tasks.create({ ...fields, ...createExtra, status: STATUSES.includes(mapped) ? mapped : 'todo', externalId, source }, 'harness');
  return 'imported';
}

export async function importTasks({ config, mcp, tasks }) {
  const cfg = settings(config);
  const source = cfg.source || cfg.server;
  const closed = closedSet(cfg);
  const counts = { imported: 0, updated: 0 };
  const before = priorIssues(tasks, source);
  const merge = (key, fields) => {
    const r = upsert(config, tasks, source, key, fields, closed.has(String(fields.externalStatus).toLowerCase()), { before: before.get(key) });
    if (r) counts[r]++;
  };

  if (markdown(cfg)) {
    const spaces = [cfg.space].flat().filter(Boolean); // one space code or several
    if (!spaces.length) throw Object.assign(new Error('не задан integrations.tasks.space (код пространства трекера)'), { status: 400 });
    const find = toolOf(cfg, 'find');
    const limit = cfg.limit > 0 ? cfg.limit : Infinity;
    const found = new Map();
    const completeSpaces = new Set();
    for (const space of spaces) {
      for (let page = 0; page < MAX_PAGES && found.size < limit; page++) {
        jobStep(`Трекер ${space}: страница ${page + 1}`);
        const pageText = await callText(mcp, cfg, find, { ...cfg.args, space_code: space, assignee: 'me', page_size: 100, page_number: page });
        const { items, hasNext } = parseFindIssues(pageText);
        const pageCount = pageText.match(/^\s*(?:#+\s+)?(?:\*\*)?Found\s+(\d+)\s+issues?\b/im);
        const rows = pageText.match(/^\s*\d+\.\s+/gm) ?? [];
        if ((pageCount && Number(pageCount[1]) !== items.length) || rows.length !== items.length ||
            items.some(item => !item.key) || (!items.length && (hasNext || !/\bFound\s+0\s+issues?\b/i.test(pageText)))) {
          throw Object.assign(new Error('Трекер не вернул распознаваемый список назначенных задач.'), { status: 502 });
        }
        for (const it of items) if (!found.has(it.key)) found.set(it.key, { ...it, space });
        if (!hasNext) {
          if (/has_next:\s*false/i.test(pageText)) completeSpaces.add(space);
          break;
        }
      }
    }
    const priorities = cfg.priorityMap || ONEWORK_PRIORITY_MAP;
    for (const it of [...found.values()].slice(0, Number.isFinite(limit) ? limit : undefined)) {
      const fields = {
        title: it.summary || it.key,
        trackerMine: true,
        trackerSpace: it.space,
        externalStatus: it.status,
        priority: priorities[it.priority?.toLowerCase()] ?? null,
        externalUrl: cfg.urlTemplate ? fillTemplate(cfg.urlTemplate, { key: it.key }) : undefined,
      };
      merge(it.key, fields);
    }
    // A partial/limited scan cannot establish who owns a missing issue. An unsuccessful read returns before this point.
    for (const old of tasks.all()) {
      if (old.source !== source || old.trackerMine !== true || !before.get(old.externalId)?.current() ||
          !completeSpaces.has(old.trackerSpace) || found.has(old.externalId)) continue;
      tasks.update(old.id, { trackerMine: false }, 'harness');
      counts.updated++;
    }
    return counts;
  }

  const tool = toolOf(cfg, 'find');
  const args = { ...cfg.args, ...(cfg.limit ? { limit: cfg.limit } : {}) };
  const value = toolResultValue(await (mcp.callReadTool || mcp.callTool).call(mcp, cfg.server, tool, args));
  const items = getPath(value, cfg.itemsPath);
  if (!Array.isArray(items)) throw Object.assign(new Error(`integrations.tasks.itemsPath «${cfg.itemsPath}» — не массив в ответе ${tool}`), { status: 502 });
  const map = { externalId: 'key', title: 'summary', description: 'description', externalUrl: 'url', status: 'status', priority: 'priority', ...cfg.map };
  for (const item of items) {
    const externalId = asStr(getPath(item, map.externalId));
    if (!externalId) continue;
    const externalStatus = asStr(getPath(item, map.status));
    const rawPriority = asStr(getPath(item, map.priority));
    const priority = cfg.priorityMap?.[rawPriority] ?? rawPriority?.toLowerCase();
    const fields = {
      title: asStr(getPath(item, map.title))?.trim() || externalId,
      description: asStr(getPath(item, map.description)) || '',
      externalUrl: asStr(getPath(item, map.externalUrl)),
      externalStatus,
      priority: PRIORITIES.includes(priority) ? priority : null,
    };
    merge(externalId, fields);
  }
  return counts;
}

/**
 * One issue by key or tracker link (even if not assigned to me): getIssue -> upsert as an imported task (deduped by
 * externalId, status via the board columns / statusMap); returns the task.
 */
export async function importIssue({ config, mcp, tasks, ref }) {
  const cfg = settings(config);
  if (!markdown(cfg)) throw disabled('Импорт по ключу доступен только для трекера onework-markdown');
  const text = String(ref ?? '').trim();
  const key = bindingTaskKey(text, cfg.urlTemplate);
  if (!key) throw Object.assign(new Error('нужен ключ задачи (PROJ-1234) или ссылка на неё в трекере'), { status: 400 });
  const source = cfg.source || cfg.server;
  const existing = tasks.all().find(t => t.source === source && t.externalId === key);
  const before = existing && priorIssue(existing);
  const issue = await verifiedIssue(mcp, cfg, key);
  if (before && (!before.current() || before.status !== existing.externalStatus)) {
    throw Object.assign(new Error('Карточка изменилась во время импорта. Проверьте её перед повтором.'), { status: 409 });
  }
  const priorities = cfg.priorityMap || ONEWORK_PRIORITY_MAP;
  upsert(config, tasks, source, key, {
    title: issue.title || key,
    description: issue.description,
    attachments: issue.attachments,
    externalStatus: issue.fields.Status ?? null,
    priority: priorities[String(issue.fields.Priority ?? '').toLowerCase()] ?? null,
    externalUrl: cfg.urlTemplate ? fillTemplate(cfg.urlTemplate, { key }) : /^https?:\/\//i.test(text) ? text : undefined,
  }, false, { before });
  return tasks.all().find((t) => t.source === source && t.externalId === key);
}

// ---- issue details and status changes ----

function trackerKey(task) {
  if (!task.externalId) throw Object.assign(new Error(`задача ${task.id} не из трекера`), { status: 400 });
  return task.externalId;
}

function trackerBinding(config, task) {
  const key = trackerKey(task);
  const cfg = settings(config);
  const server = cfg.server;
  const source = cfg.source || server;
  const current = watchTaskBinding(task);
  function verify(sent = false) {
    const active = config.integrations?.tasks;
    if (!current() || !active?.enabled || active.server !== server || (active.source || active.server) !== source ||
        (task.source && task.source !== source)) {
      throw Object.assign(new Error(sent
        ? `Привязка изменилась после отправки перехода для ${key}. Проверьте статус в трекере.`
        : 'Привязка задачи изменилась. Проверьте источник и ключ задачи.'), { status: 409 });
    }
  }
  verify();
  return { key, verify };
}

async function fetchLinks(mcp, cfg, key) {
  if (!cfg.tools?.links) return [];
  const found = [];
  let retried = false;
  for (let page = 0; page < 5; page++) {
    const args = { key, page_size: 100, page_number: page };
    const read = () => callText(mcp, cfg, cfg.tools.links, args);
    const text = await read().catch((error) => {
      if (retried || (error.status < 500 && ![408, 429].includes(error.status))) throw error;
      retried = true;
      return read();
    });
    const { links, hasNext } = parseLinks(text);
    if (!links.length && (hasNext || (text.trim() && !/has_next:\s*false/i.test(text)))) break;
    found.push(...links.filter(({ from, to }) => from !== to && (from === key || to === key)));
    if (!hasNext) return found;
  }
  throw Object.assign(new Error('OneWork не вернул полный список связей'), { status: 502 });
}

function displayLinks(links, key) {
  const seen = new Map();
  for (const link of links) {
    const other = link.from === key ? link.to : link.from;
    const previous = seen.get(other);
    if (!previous || (link.type === 'decomposition' && previous.type !== 'decomposition')) seen.set(other, link);
  }
  return [...seen.values()];
}

/** Every http(s) address in a text, in order, once — whatever shape the tracker's answer has. */
export const urlsIn = (text) => [...new Set([...String(text ?? '').matchAll(/https?:\/\/[^\s)>\]"',;]+/g)].map((m) => m[0].replace(/[.:]+$/, '')))];

/**
 * The task's «Внешние ссылки» (attribute `external_link` of sbertrack_getIssue; onework has no tool of its own for them —
 * docs/GIGACODE-FACTS.md «Внешние ссылки в onework»): integrations.tasks.tools.externalLinks, else the answer has none.
 * Its addresses, whatever shape the answer has.
 */
async function fetchExternalLinks(mcp, cfg, key) {
  const tool = cfg.tools?.externalLinks;
  if (!tool || tool === false) return [];
  return urlsIn(await callText(mcp, cfg, tool, { key }).catch(() => '')).map((url) => ({ name: 'Внешние ссылки', url }));
}

/**
 * Addresses in an issue's fields and attributes (e.g. «Внешние ссылки» → a repository with the specification), and those
 * the description links to: a task that names its own specification there needs nothing fetched.
 */
export function fieldLinks(issue) {
  const out = [];
  const entries = [...Object.entries(issue.fields ?? {}), ...Object.entries(issue.attributes ?? {}), ['Описание', issue.description]];
  const seen = new Set();
  for (const [name, value] of entries) {
    for (const url of urlsIn(value)) {
      if (seen.has(url)) continue;
      seen.add(url);
      out.push({ name, url });
    }
  }
  return out;
}

function sourceKind(label) {
  const name = label.trim().replace(/^\*+|\*+$/g, '').trim();
  if (/^(?:(?:материалы|документ)\s+)?(?:СА|SA|системный анализ)$/iu.test(name)) return 'sa';
  if (/^(?:(?:материалы|документ)\s+)?(?:SDD|технический дизайн|спецификация проектирования)$/iu.test(name)) return 'sdd';
  return null;
}

const referenceLabels = new Set(['справочные ссылки', 'справочные материалы', 'reference links', 'reference material']);
const unrelatedLabels = new Set(['неприменимые ссылки', 'ссылки вне области', 'out of scope links']);
function linkDisposition(link, mentioned) {
  const label = link.name.trim().toLowerCase();
  if (referenceLabels.has(label)) return { status: 'reference', reason: 'OneWork явно помечает ссылку как справочную' };
  if (unrelatedLabels.has(label)) return { status: 'not-applicable', reason: 'OneWork явно относит ссылку за пределы задачи' };
  if (label === 'описание' || mentioned.has(link.url)) return { status: 'potential', reason: 'Ссылка упомянута в описании задачи' };
  return { status: 'unknown', reason: 'Назначение ссылки ещё не подтверждено' };
}

function safeAddress(address) {
  try {
    const url = new URL(address);
    return !url.username && !url.password && ![...url.searchParams.keys()].some((key) =>
      /token|password|credential|secret|^api[_-]?key$/iu.test(key)) && redactHistory(address) === address;
  } catch { return false; }
}

// Only explicit attachment fields and labelled description lines. No download or extra tracker call.
function issueAttachments(lines, attributes) {
  const label = /^(?:вложени[ея]|прикрепл[ёе]нные файлы|вложенные файлы|файлы|attachments?|attached files)$/iu;
  const files = new Map();
  function add(line) {
    line = line.trim().replace(/^[-*]\s+/, '');
    const addresses = urlsIn(line);
    if (!addresses.length) {
      if (/^[^\\/:*?"<>|\[\]\x00-\x1f]{1,240}\.[\p{L}\d]{1,12}$/u.test(line) && redactHistory(line) === line) {
        files.set(line, { name: line });
      }
      return;
    }
    for (const url of addresses) {
      if (files.has(url) || url.length > 2000 || url.includes('\\') || !safeAddress(url)) continue;
      const before = line.slice(0, line.indexOf(url));
      const caption = /\[([^\[\]]{1,240})\]\(<?$/.exec(before)?.[1].trim();
      let name = caption;
      if (!name) {
        try { name = decodeURIComponent(new URL(url).pathname.split('/').at(-1)); } catch { continue; }
      }
      if (!name || /^\d+$/.test(name)) name = 'Вложение';
      if (/[\\/\x00-\x1f\u202a-\u202e\u2066-\u2069]/u.test(name) || redactHistory(name) !== name) continue;
      files.set(url, { name: name.slice(0, 240), url });
    }
  }
  let section = false, fence = '';
  for (const line of lines) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = '';
      continue;
    }
    if (fence) continue;
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading) { section = label.test(heading[1].trim()); continue; }
    const field = /^\s*(?:[-*]\s+)?\*{0,2}([^:*]{1,50})\*{0,2}:\s*(.*)$/.exec(line);
    if (field && label.test(field[1].trim())) add(field[2]);
    else if (section) add(line);
  }
  for (const [field, value] of Object.entries(attributes)) {
    if (label.test(field.trim())) value.split(/\r?\n/).forEach(add);
  }
  return [...files.values()];
}

function discoveredSources(issue) {
  const sources = new Map();
  const add = (kind, sourcePath, label) => {
    if (!kind || !sourcePath || sourcePath.length > 2000 || (/^https?:/i.test(sourcePath) && !safeAddress(sourcePath))) return;
    sources.set(kind + ':' + sourcePath, { kind, path: sourcePath, label, ticket: issue.key, required: true, classification: 'required', status: 'discovered' });
  };
  const change = /(?:^|[/\\])openspec[/\\]changes[/\\][a-z0-9][a-z0-9_-]*[/\\][^\s?#]+\.md$/i;
  for (const [label, value] of [...Object.entries(issue.fields), ...Object.entries(issue.attributes), ['Описание', issue.description]]) {
    const kind = sourceKind(label);
    for (const address of urlsIn(value)) add(kind ?? (change.test(address) ? 'sdd' : null), address, label);
    for (const [, caption, address] of value.matchAll(/\[([^\]\n]+)\]\(<?([^<>\n]+?)>?\)/g)) {
      add(sourceKind(caption) ?? kind ?? (change.test(address) ? 'sdd' : null), address, caption);
    }
    for (const line of value.split(/\r?\n/)) {
      const explicit = /^\s*(?:[-*]\s+)?(.{1,50}?):\s+(.+)\s*$/.exec(line);
      const explicitKind = explicit && sourceKind(explicit[1]);
      const typed = kind ?? explicitKind;
      if (explicitKind) {
        for (const address of urlsIn(explicit[2])) add(explicitKind, address, explicit[1]);
      }
      const local = (explicit ? explicit[2] : line).trim().replace(/^[\x60"«]|[\x60"»]$/g, '');
      if (/\.(?:md|txt)$/i.test(local) && !local.includes('://') && !/^[#*[>]/.test(local)) {
        add(typed || (change.test(local) ? 'sdd' : null), local, label);
      }
    }
  }
  return [...sources.values()];
}

async function verifiedIssue(mcp, cfg, key) {
  const issue = parseIssue(await callText(mcp, cfg, toolOf(cfg, 'get'), { key }));
  if (issue.key !== key) throw Object.assign(new Error('OneWork не подтвердил точный ключ задачи'), { status: 502 });
  if (!issue.title) throw Object.assign(new Error('В ответе OneWork нет названия задачи'), { status: 502 });
  const clean = (data) => Object.fromEntries(Object.entries(data).map(([field, value]) => [field, redactHistory(value)]));
  return { ...issue, title: redactHistory(issue.title), description: redactHistory(issue.description),
    fields: clean(issue.fields), attributes: clean(issue.attributes) };
}

/** A single bound tracker item. This path never traverses related tasks or calls a configurable operation. */
export async function readBoundIssue({ config, mcp, task }) {
  const cfg = config.integrations?.tasks;
  if (cfg?.scopedRead !== true || !markdown(cfg) || !task.externalId || task.source !== (cfg.source || cfg.server) ||
      toolOf(cfg, 'get') !== 'sbertrack_getIssue') throw disabled('Для карточки нет настроенного чтения OneWork');
  const key = trackerKey(task);
  if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(key)) throw disabled('У карточки нет точного ключа OneWork');
  const issue = await verifiedIssue(mcp, cfg, key);
  return { key, title: issue.title, description: issue.description };
}

/** Read the tracker without importing a board card or changing a tracker status. */
export async function readIssueSnapshot({ config, mcp, ref }) {
  const cfg = settings(config);
  if (!markdown(cfg)) throw disabled('Подробности задачи доступны только для трекера onework-markdown');
  const input = String(ref ?? '').trim();
  const key = /^[A-Z][A-Z0-9_]+-\d+$/.test(input) ? input : configuredTaskKey(input, cfg.urlTemplate);
  if (!key) throw Object.assign(new Error('Нужен точный ключ OneWork'), { status: 400 });
  const issue = await verifiedIssue(mcp, cfg, key);
  const [external, links] = await Promise.all([
    fetchExternalLinks(mcp, cfg, key),
    fetchLinks(mcp, cfg, key).catch(() => null),
  ]);
  const externalLinks = [...new Map([...external, ...fieldLinks(issue)].filter(({ url }) => safeAddress(url)).map((item) => [item.url, item])).values()];
  const linksStatus = !cfg.tools?.links ? 'disabled' : links ? 'read' : 'unavailable';
  const documentSources = discoveredSources(issue);
  const requiredTasks = new Map();
  for (const { from, to, type } of links ?? []) {
    const kind = sourceKind(type);
    if (!kind) continue;
    const other = from === key ? to : from;
    if (!requiredTasks.has(other)) requiredTasks.set(other, new Set());
    requiredTasks.get(other).add(kind);
  }
  if (requiredTasks.size > 6) throw Object.assign(new Error('Слишком много непосредственно связанных задач СА или SDD'), { status: 409 });
  const related = (await Promise.all([...requiredTasks].map(async ([other, kinds]) => {
    const task = /^[A-Z][A-Z0-9_]+-\d+$/.test(other) ? await verifiedIssue(mcp, cfg, other).catch(() => null) : null;
    const result = task ? { status: 'read', sources: discoveredSources(task), title: task.title, description: task.description }
      : { status: 'unavailable' };
    return [...kinds].sort().map((kind) => ({ key: other, kind, ...result }));
  }))).flat();
  for (const item of related) if (item.sources) documentSources.push(...item.sources);
  const known = new Set(documentSources.map((item) => item.path));
  const mentioned = new Set(urlsIn(issue.description));
  const referenceLinks = externalLinks.filter(({ url }) => !known.has(url)).map((link) => {
    const recorded = linkDisposition(link, mentioned);
    return { ...link, ...recorded, classification: recorded.status };
  });
  const unique = [...new Map(documentSources.map((item) => [item.kind + ':' + item.path, item])).values()]
    .sort((a, b) => (a.kind + ':' + a.path).localeCompare(b.kind + ':' + b.path));
  const authorityDigest = createHash('sha256').update(JSON.stringify([issue.title, issue.description, Object.entries(issue.attributes).sort(), unique,
    linksStatus, related.map(({ key, kind, status, title, description }) => [key, kind, status, title, description])])).digest('hex');
  const digest = createHash('sha256').update(JSON.stringify([authorityDigest,
    referenceLinks.map(({ url, status }) => [url, status]).sort()])).digest('hex');
  return { ...issue, links: displayLinks(links ?? [], key), linksStatus, externalLinks,
    documentSources: unique, referenceLinks, related, readAt: Date.now(), digest, authorityDigest, status: 'read' };
}

export async function getExternal({ config, mcp, tasks, task }) {
  const { key: ref, verify } = trackerBinding(config, task);
  const before = priorIssue(task);
  const snapshot = await readIssueSnapshot({ config, mcp, ref });
  verify();
  const tracker = config.integrations.tasks;
  const imported = task.source === (tracker.source || tracker.server);
  const related = snapshot.linksStatus === 'unavailable' && task.sourceSnapshot?.related?.length
    ? task.sourceSnapshot.related.map(({ key, kind }) => ({ key, kind, status: 'unavailable' })) : snapshot.related;
  tasks.update(task.id, {
    ...(imported && task.title === before.title && { title: snapshot.title }),
    ...(task.description === before.description && (imported || (!task.description && snapshot.description)) &&
      { description: snapshot.description }),
    ...(imported && task.externalStatus === before.status && snapshot.fields.Status && { externalStatus: snapshot.fields.Status }),
    externalFields: { ...snapshot.attributes, ...snapshot.fields }, externalLinks: snapshot.externalLinks, documentSources: snapshot.documentSources,
    attachments: snapshot.attachments,
    sourceSnapshot: { digest: snapshot.digest, authorityDigest: snapshot.authorityDigest,
      readAt: snapshot.readAt, status: snapshot.status, linksStatus: snapshot.linksStatus, related, referenceLinks: snapshot.referenceLinks },
  }, 'harness');
  return { ...snapshot, related };
}

/** Children of a tracker task (decomposition links from it) as subtasks: same workspace and targets, deduped by key. */
export async function importChildren({ config, mcp, tasks, task }) {
  const cfg = settings(config);
  if (!markdown(cfg)) throw disabled('Импорт подзадач доступен только для трекера onework-markdown');
  const { key, verify } = trackerBinding(config, task);
  if (!cfg.tools?.links) throw disabled('не настроен integrations.tasks.tools.links');
  const source = task.source || cfg.source || cfg.server;
  // The key can be detached while the links or any earlier sibling are being read.
  const previous = priorIssues(tasks, source);
  const children = [...new Set((await fetchLinks(mcp, cfg, key)).filter((l) => l.type === 'decomposition' && l.from === key).map((l) => l.to))];
  verify();
  const priorities = cfg.priorityMap || ONEWORK_PRIORITY_MAP;
  const counts = { imported: 0, updated: 0 };
  const failed = [];
  for (const [i, child] of children.entries()) {
    jobStep(`Подзадача ${child}`, { done: i, total: children.length });
    let issue;
    try {
      issue = await verifiedIssue(mcp, cfg, child);
    } catch (e) {
      verify();
      failed.push({ key: child, error: e.message }); // one missing child must not block the others
      continue;
    }
    verify();
    const before = previous.get(child);
    const existing = tasks.all().find(t => t.source === source && t.externalId === child);
    if (before?.id !== existing?.id || (before && (!before.current() || before.status !== existing.externalStatus ||
        before.parentId !== existing.parentId))) {
      failed.push({ key: child, error: 'Подзадача изменилась во время импорта. Проверьте её перед повтором.' });
      continue;
    }
    if (existing?.parentId && existing.parentId !== task.id) {
      failed.push({ key: child, error: 'У подзадачи уже есть другой родитель на доске.' });
      continue;
    }
    const fields = {
      title: issue.title || child,
      description: issue.description,
      attachments: issue.attachments,
      externalStatus: issue.fields.Status ?? null,
      priority: priorities[String(issue.fields.Priority ?? '').toLowerCase()] ?? null,
      externalUrl: cfg.urlTemplate ? fillTemplate(cfg.urlTemplate, { key: child }) : undefined,
      parentId: task.id,
    };
    const r = upsert(config, tasks, source, child, fields, false, { before, createExtra: { workspaceId: task.workspaceId, targets: [...task.targets] } });
    if (r) counts[r]++;
  }
  return failed.length ? { ...counts, failed } : counts;
}

export async function getTransitions({ config, mcp, tasks, task, updateColumn = true }) {
  const cfg = settings(config);
  if (!markdown(cfg)) throw disabled('Переходы доступны только для трекера onework-markdown');
  const { key, verify } = trackerBinding(config, task);
  const previous = task.externalStatus;
  const meta = parseIssueMeta(await callText(mcp, cfg, toolOf(cfg, 'meta'), { key, include_fields: false, include_transitions: true }));
  verify();
  if (task.externalStatus !== previous && task.externalStatus !== meta.current) {
    throw Object.assign(new Error('Статус изменился. Загрузите переходы ещё раз.'), { status: 409 });
  }
  if (meta.current && meta.current !== task.externalStatus) {
    const mapped = statusFor(config, meta.current);
    tasks.update(task.id, { externalStatus: meta.current, ...(updateColumn && !task.statusManual && STATUSES.includes(mapped) &&
      !(mapped === 'done' && managedDelivery(task)) ? { status: mapped } : {}) }, 'harness');
  }
  return meta;
}

export async function transitionTask({ config, mcp, tasks, task, transition, status, comment = '' }) {
  const cfg = settings(config);
  const { key, verify } = trackerBinding(config, task);
  if (markdown(cfg)) {
    const want = String(status ?? '').trim().toLowerCase();
    if (!transition && !want) throw Object.assign(new Error('Выберите переход'), { status: 400 });
    const tool = toolOf(cfg, 'transition');
    const submit = async () => {
      // Resolve a typed status under the same lock as an explicit transition.
      if (!transition) {
        try {
          const { transitions } = await getTransitions({ config, mcp, tasks, task });
          verify();
          const hit = transitions.find((t) => [t.label, t.target, t.id].some((x) => String(x ?? '').trim().toLowerCase() === want));
          if (!hit) throw Object.assign(new Error(`В трекере нет перехода в «${status}»${transitions.length ? `. Доступно: ${transitions.map((t) => t.label).join(', ')}` : ' (из текущего статуса переходов нет)'}`), { status: 400 });
          transition = hit.id;
          status = hit.target || hit.label;
        } catch (error) {
          error.mutationOutcome = 'rejected'; // Nothing sent yet.
          throw error;
        }
      }
      return callText(mcp, cfg, tool, { key, transition, ...(comment ? { comment } : {}) }, { mutation: true });
    };
    const afterSubmit = async () => {
      verify(true);
      tasks.addLog(task.id, 'user', `В трекер отправлен переход «${status || transition}»${comment ? ` (${comment})` : ''}`, 'tracker_transition', { transition, status: status ?? null });
      try {
        await getTransitions({ config, mcp, tasks, task });
      } catch (error) {
        verify(true);
        throw Object.assign(new Error(`Переход для ${key} отправлен. Не удалось проверить новый статус: ${error.message}`), { status: error.status || 502 });
      }
    };
    await runMutation(config, ['tracker-transition', cfg.server, key], submit, { afterSubmit });
    verify(true);
    return tasks.get(task.id);
  }
  const tool = cfg.tools?.transition;
  if (!tool || !cfg.transition) throw disabled('Смена статуса в трекере не настроена (integrations.tasks.transition, tools.transition)');
  const target = status || transition;
  if (!target) throw Object.assign(new Error('нужен статус'), { status: 400 });
  const args = fillTemplate(cfg.transition.args || { key: '{key}', status: '{status}' }, { key, id: task.id, status: target, comment });
  await runMutation(config, ['tracker-transition', cfg.server, key], () => mcp.callTool(cfg.server, tool, args));
  verify(true);
  const mapped = statusFor(config, target);
  return tasks.update(task.id, {
    externalStatus: target,
    ...(!task.statusManual && STATUSES.includes(mapped) && !(mapped === 'done' && managedDelivery(task)) ? { status: mapped } : {}),
    comment: `tracker status -> ${target}${comment ? `: ${comment}` : ''}`,
  }, 'user');
}

/** Board move -> tracker transition (opt-in board.moveSyncsTracker). Throws with the reason when nothing fits. */
export async function syncColumn({ config, mcp, tasks, task, status }) {
  const column = (config.board?.columns || []).find((c) => c.status === status);
  const { verify } = trackerBinding(config, task);
  // The current tracker column is the starting point for the move, not its destination.
  const meta = await getTransitions({ config, mcp, tasks, task, updateColumn: false });
  verify();
  if (task.status !== status) throw Object.assign(new Error('Колонка задачи изменилась во время загрузки переходов.'), { status: 409 });
  const explicit = config.board?.columnTransitions?.[status];
  const pick = (explicit && meta.transitions.find((t) => t.id === explicit))
    || meta.transitions.find((t) => t.target && (column?.trackerStatuses || []).includes(t.target));
  if (!pick) {
    throw Object.assign(new Error(`ни один переход трекера из «${meta.current}» не ведёт в колонку «${column?.label ?? status}» (доступны: ${meta.transitions.map((t) => `${t.id}→${t.target ?? '?'}`).join(', ') || 'none'})`), { status: 409 });
  }
  await transitionTask({ config, mcp, tasks, task: tasks.get(task.id), transition: pick.id, status: pick.target, comment: '' });
  return { transition: pick.id };
}
