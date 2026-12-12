// Read-only project conventions. Only fixed vocabulary and placeholders survive inference.
import fs from 'node:fs/promises';
import path from 'node:path';
import * as git from './git.js';
import { samePath } from './workspace-paths.js';
import { fail, render, truncateBytes } from './orchestration-common.js';
import { smartEnabled } from './smart-features.js';

const defaults = { branchTemplate: 'feature/{key}', commitTitleTemplate: '{key} {title}', prTitleTemplate: '{key} {title}' };
const titleFields = ['key', 'id', 'title', 'branch', 'target'];
const bodyFields = [...titleFields, 'summary', 'description', 'files'];
const fields = {
  branchTemplate: ['key', 'id'], commitTitleTemplate: titleFields, commitBodyTemplate: bodyFields,
  prTitleTemplate: titleFields, prBodyTemplate: bodyFields,
};

function validTemplate(field, text) {
  const branch = field === 'branchTemplate';
  const body = field.endsWith('BodyTemplate');
  if (typeof text !== 'string' || !text.trim() || text.length > (branch ? 160 : body ? 2000 : 240)) return false;
  const literal = text.replace(/\{(\w+)\}/g, (match, name) => fields[field].includes(name) ? 'X' : match);
  if (/[{}$\x60|;&<>\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(literal) || (!body && /[\r\n\t\u2028\u2029]/.test(literal))) return false;
  if (branch) return /\{(key|id)\}/.test(text) && /^[a-z0-9_][a-z0-9_./-]*$/i.test(literal) &&
    git.sanitizeBranch(literal) === literal && literal.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock'));
  return body || /\{(title|key|id)\}/.test(text);
}

export function mergeGitConventions(db, changes) {
  const object = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
  if (!object(changes)) fail(400, 'Ожидаются настройки Git по проектам');
  const next = { ...db.prefs?.conventionsByWorkspace };
  for (const [id, patch] of Object.entries(changes)) {
    if (!db.workspaces.some(w => w.isGit && !w.kind && w.id === id)) fail(400, 'Выберите существующий Git-проект');
    if (patch === null) { delete next[id]; continue; }
    if (!object(patch)) fail(400, 'Ожидаются правила проекта');
    const saved = { ...next[id] };
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'mode' && (value === 'auto' || value === 'manual') ||
          key === 'commitAdvice' && typeof value === 'boolean') saved[key] = value;
      else if (Object.hasOwn(fields, key)) {
        if (value === null || value === '') delete saved[key];
        else if (validTemplate(key, value)) saved[key] = value;
        else fail(400, 'Проверьте длину шаблона, символы и поля ' + fields[key].map(k => '{' + k + '}').join(', '));
      } else fail(400, 'Неизвестный параметр или значение в правилах Git');
    }
    next[id] = saved;
  }
  return next;
}

// Count independent tasks, not multiple commits on one branch or local/remote copies of a ref.
const ticket = /(?<![A-Z0-9])[A-Z][A-Z0-9_]{0,20}-\d{1,12}(?![a-zA-Z0-9])/g;
const verbs = new Set('feat fix docs style refactor perf test build ci chore revert'.split(' '));
const categories = new Set('feature feat features fix fixes hotfix bugfix bug task tasks chore story dev work refactor support'.split(' '));
function shape(example, branch) {
  if (example.length > 240) return null;
  const ids = example.match(ticket) ?? [];
  if (ids.length > 1) return null;
  if (branch) {
    if (!ids.length) return null;
    const prefix = example.slice(0, example.indexOf(ids[0]));
    if (prefix && (!categories.has(prefix.slice(0, -1)) || !'/_-'.includes(prefix.at(-1)))) return null;
    const suffix = example.slice(prefix.length + ids[0].length);
    if (suffix && !/^[-_/][a-z][a-z0-9_-]*$/i.test(suffix)) return null;
    return prefix + '{key}' + (suffix ? suffix[0] + '{slug}' : '');
  }
  const type = example.split(':', 1)[0];
  const prefix = verbs.has(type) && example.startsWith(type + ': ') ? type + ': ' : '';
  const text = example.slice(prefix.length);
  if (!ids.length) return prefix && text ? prefix + '{title}' : null;
  const [before, after] = text.split(ids[0]);
  // Learn the separators on either side of the variable subject, never a literal phrase.
  const left = before.match(/[ [(:#–—-]*$/u)[0];
  const right = after.match(/^[ \]):#–—-]*/u)[0];
  if (left.length + right.length > 10 || (left === before) === (right === after)) return null;
  return prefix + (left === before ? '' : '{title}') + left + '{key}' + right + (right === after ? '' : '{title}');
}

function consensus(samples, pattern, identities = samples) {
  const byTask = new Map();
  for (const [i, item] of samples.entries()) {
    const identity = identities[i];
    const id = identity.match(ticket)?.[0] ?? identity;
    if (!byTask.has(id)) byTask.set(id, pattern(item));
  }
  const votes = new Map();
  for (const form of byTask.values()) if (form) votes.set(form, (votes.get(form) ?? 0) + 1);
  for (const [form, count] of votes) if (count >= 3 && count * 3 >= byTask.size * 2) return form;
}

const sections = new Map([
  ['summary', '{summary}'], ['changes', '{summary}'], ['что изменилось', '{summary}'], ['что сделано', '{summary}'],
  ['изменения', '{summary}'], ['description', '{description}'], ['описание', '{description}'],
  ['задача', '{key}'], ['issue', '{key}'], ['task', '{key}'], ['файлы', '{files}'], ['files', '{files}'],
  ['tests', ''], ['testing', ''], ['проверки', ''], ['как проверить', ''], ['тестирование', ''],
]);
function outline(body) {
  const rows = new Map();
  for (const line of body.split('\n')) {
    const heading = line.trim().replace(/^#{1,4}\s+/, '').replace(/:$/, '');
    const key = heading.toLowerCase();
    if (sections.has(key)) rows.set(key, '## ' + heading + '\n' + sections.get(key));
  }
  if (rows.size && rows.size <= 6 && [...rows.values()].some(s => s.includes('{'))) return [...rows.values()].join('\n\n').trim();
}

// Templates must be short, regular files inside the checkout, including commit.template.
async function textFile(root, name) {
  if (!name || /^(?:[\\/]{2}|~)/.test(name)) return '';
  const file = path.resolve(root, name);
  const relative = path.relative(root, file);
  if (path.isAbsolute(relative) || relative.split(path.sep).some(p => p === '..' || p === '.git' || p.includes(':'))) return '';
  try {
    let current = root;
    for (const part of relative.split(path.sep)) {
      current = path.join(current, part);
      if ((await fs.lstat(current)).isSymbolicLink()) return '';
    }
    if (!samePath(await fs.realpath(file), file)) return '';
    const info = await fs.stat(file);
    if (!info.isFile() || info.size > 16384) return '';
    const handle = await fs.open(file, 'r');
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(16385));
      return bytesRead <= 16384 ? buffer.toString('utf8', 0, bytesRead) : '';
    } finally { await handle.close(); }
  } catch { return ''; }
}

const local = (cwd, args) => git.git(cwd, ['--no-lazy-fetch', '-c', 'log.showSignature=false', ...args],
  { maxBuffer: 128 * 1024 }).then(r => r.stdout, () => '');

async function history(root, branches) {
  if (branches) {
    const refs = await local(root, ['for-each-ref', '--count=48', '--sort=-committerdate', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
    const examples = refs.trim().split('\n').map(r => r.replace(/^refs\/(?:heads|remotes\/[^/]+)\//, '')).filter(r => r.match(ticket));
    return { branchTemplate: consensus(examples, s => shape(s, true)) };
  }
  const log = await local(root, ['log', '-24', '--no-merges', '--format=%s%x00%b', '-z', 'HEAD', '--']);
  const parts = log.split('\0');
  const subjects = [], bodies = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (!parts[i] || /^(?:fixup!|squash!|Revert "|Merge )/.test(parts[i])) continue;
    subjects.push(parts[i]);
    bodies.push(parts[i + 1]);
  }
  return { commitTitleTemplate: consensus(subjects, s => shape(s, false)), commitBodyTemplate: consensus(bodies, outline, subjects) };
}

// Repository instructions may opt into a literal pattern. Only a recognised structure
// is carried forward, never instructions, example task numbers or arbitrary Markdown.
async function discover(root, branches) {
  const found = {};
  const rules = await textFile(root, 'AGENTS.md');
  for (const line of rules.split(/\r?\n/)) {
    const [, key, value] = /^\s*(\w+Template)\s*[:=]\s*(.+?)\s*$/.exec(line) || [];
    if (!value || !Object.hasOwn(fields, key) || !validTemplate(key, value)) continue;
    const pattern = shape(render(value, { key: 'EX-1', title: 'Subject' }), key === 'branchTemplate');
    if (pattern === value && (key === 'branchTemplate' || key.endsWith('TitleTemplate'))) found[key] = pattern;
  }
  if (branches) return found.branchTemplate ? found : history(root, true);
  const detected = await history(root, false);
  for (const file of ['.github/pull_request_template.md', '.github/PULL_REQUEST_TEMPLATE.md', 'PULL_REQUEST_TEMPLATE.md',
    'docs/pull_request_template.md', '.gitlab/merge_request_templates/Default.md']) {
    const template = outline(await textFile(root, file));
    if (template) { found.prBodyTemplate = template; break; }
  }
  const configured = await local(root, ['config', '--local', '--no-includes', '--get', 'commit.template']);
  const message = await textFile(root, configured.trim() || '.gitmessage');
  const first = message.split(/\r?\n/, 1)[0].trim();
  if (!found.commitTitleTemplate && shape(render(first, { key: 'EX-1', title: 'Subject' }), false) === first) found.commitTitleTemplate = first;
  const body = outline(message);
  if (body) found.commitBodyTemplate = body;
  return { ...detected, ...found };
}

function pullPatterns(db, workspaceId) {
  const examples = new Map();
  for (const task of db.tasks.slice(-250).reverse()) {
    const saved = task.ports?.slice(-24).filter(row => row.workspaceId === workspaceId).map(row => row.pull) ?? [];
    if (task.workspaceId === workspaceId) saved.push(task.pr);
    for (const pr of saved) {
      if (typeof pr?.title !== 'string' || !pr.title.trim()) continue;
      examples.set(pr.index ?? pr.url ?? pr.title, pr);
    }
    if (examples.size >= 24) break;
  }
  const list = [...examples.values()].slice(0, 24);
  const titles = list.map(pr => pr.title.slice(0, 512));
  const bodies = list.map(pr => pr.description ?? pr.body).map(v => typeof v === 'string' ? v.slice(0, 4000) : '');
  return { prTitleTemplate: consensus(titles, s => shape(s, false)), prBodyTemplate: consensus(bodies, outline, titles) };
}

export function createGitConventions(config, db) {
  // At most one short-lived sample per checkout and operation, including concurrent suggestions.
  const cache = new Map();
  function projectFor(cwd, tree = git.localWorktree(cwd)) {
    return tree && db.workspaces.find(w => w.isGit && !w.kind &&
      (samePath(w.path, tree.root) || samePath(path.join(w.path, '.git'), tree.commonDir)));
  }
  async function sample(root, branches) {
    const key = root + '\0' + branches;
    const entry = cache.get(key);
    if (!entry || entry.expires < Date.now()) {
      if (cache.size >= 64) cache.delete(cache.keys().next().value);
      cache.set(key, { expires: Date.now() + 15000, data: discover(root, branches).catch(() => ({})) });
    }
    return cache.get(key).data;
  }
  async function get(cwd, purpose = 'all') {
    const tree = git.localWorktree(cwd);
    const ws = projectFor(cwd, tree);
    const prefs = ws && db.prefs?.conventionsByWorkspace?.[ws.id];
    const manual = prefs?.mode === 'manual';
    const result = { ...defaults, mode: manual ? 'manual' : 'auto',
      commitAdvice: smartEnabled(config, 'advice') && prefs?.commitAdvice !== false };
    const explicit = {};
    for (const [key, fallback] of Object.entries(defaults)) {
      if (config.git[key] && config.git[key] !== fallback) explicit[key] = config.git[key];
    }
    if (manual) {
      for (const key of Object.keys(fields)) if (validTemplate(key, prefs[key])) explicit[key] = prefs[key];
    }
    const root = !manual && ws && tree.root;
    if (root && purpose !== 'messages' && !explicit.branchTemplate) {
      result.branchTemplate = (await sample(root, true)).branchTemplate || defaults.branchTemplate;
    }
    if (root && purpose !== 'branch') {
      const detected = await sample(root, false);
      const prs = pullPatterns(db, ws.id);
      result.commitTitleTemplate = detected.commitTitleTemplate || defaults.commitTitleTemplate;
      result.prTitleTemplate = detected.prTitleTemplate || prs.prTitleTemplate || detected.commitTitleTemplate || defaults.prTitleTemplate;
      result.commitBodyTemplate = detected.commitBodyTemplate;
      result.prBodyTemplate = detected.prBodyTemplate || prs.prBodyTemplate;
    }
    return { ...result, ...explicit };
  }
  async function branch(cwd, task, key) {
    const rules = await get(cwd, 'branch');
    let pattern = rules.branchTemplate || defaults.branchTemplate;
    const slug = task.title?.replace(ticket, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60).replace(/^-|-$/g, '');
    if (!slug) pattern = pattern.replace(/[-_/]\{slug\}$/, '');
    return git.sanitizeBranch(render(pattern, { key, id: task.id, slug })).slice(0, 240);
  }
  async function commit(cwd, task, key, branch, files) {
    const rules = await get(cwd, 'messages');
    const vars = { key, id: task.id, title: task.title, branch, target: task.targets?.[0], description: task.description,
      summary: task.title, files: fileList(files) };
    const { title, body } = formatMessage('commit', rules, vars, key + ' ' + task.title, '');
    return [title, body].filter(Boolean).join('\n\n');
  }
  return { get, projectFor, branch, commit };
}

export const fileList = files => files.slice(0, 50).map(file => '- ' + file).join('\n');

export function formatMessage(kind, rules, vars, defaultTitle, defaultBody, limits = {}) {
  const titleRule = rules[kind + 'TitleTemplate'];
  const bodyRule = rules[kind + 'BodyTemplate'];
  const apply = (template, fallback) => {
    if (!template || !vars.key && /\{(?:key|id)\}/.test(template)) return fallback;
    return render(template, vars).trim() || fallback;
  };
  const title = apply(titleRule, defaultTitle).replace(/[\r\n\x00]+/g, ' ').trim();
  const body = apply(bodyRule, defaultBody).replace(/\0/g, '').trim();
  return kind === 'commit'
    ? { title: Array.from(title).slice(0, 72).join('').trimEnd(), body: truncateBytes(body, 4000) }
    : { title: truncateBytes(title, limits.titleBytes || 100), body: truncateBytes(body, limits.bodyBytes || 512) };
}
