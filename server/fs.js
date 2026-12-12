// Workspace file browser: list/read/write; every path is resolved against cwd and must stay inside it.
import { insidePath } from './workspace-paths.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from './git.js';

export const MAX_TEXT = 2 * 1024 * 1024;
const SKIP = new Set(['.git', 'node_modules']);
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const versionOf = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fileConflict = () => {
  throw Object.assign(new Error('Файл на диске изменился'), { status: 409, details: { fileConflict: true } });
};



/** Resolves `rel` inside `cwd`; also checks the real path so symlinks cannot escape. */
export function resolveInside(cwd, rel = '') {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !fs.existsSync(cwd)) fail(400, 'cwd должен быть существующей абсолютной папкой');
  if (typeof rel !== 'string') fail(400, 'path: нужна строка');
  const root = fs.realpathSync(cwd);
  const abs = path.resolve(root, rel);
  if (!insidePath(root, abs)) fail(400, 'путь выходит за пределы папки');
  // the real path of the deepest existing ancestor + the parts still missing: a junction/symlink anywhere above is seen
  let real = abs;
  const missing = [];
  for (;;) {
    try {
      real = path.join(fs.realpathSync(real), ...missing);
      break;
    } catch {
      const up = path.dirname(real);
      if (up === real) break;
      missing.unshift(path.basename(real));
      real = up;
    }
  }
  if (!insidePath(root, real)) fail(400, 'путь выходит за пределы папки');
  return { root, abs, real };
}

const relPosix = (root, abs) => path.relative(root, abs).split(path.sep).join('/');

export function list(cwd, rel = '') {
  const { root, abs } = resolveInside(cwd, rel);
  let entries;
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch (e) {
    fail(e.code === 'ENOENT' ? 404 : 400, e.message);
  }
  return entries
    .filter((e) => !SKIP.has(e.name))
    .map((e) => {
      const p = path.join(abs, e.name);
      let size = 0;
      let dir = e.isDirectory();
      try {
        const st = fs.statSync(p);
        dir = st.isDirectory();
        size = dir ? 0 : st.size;
      } catch {}
      return { name: e.name, path: relPosix(root, p), dir, size };
    })
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}

export function readFile(cwd, rel, ifVersion) {
  const { root, abs } = resolveInside(cwd, rel);
  let st;
  try {
    st = fs.statSync(abs);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') fail(404, `файл не найден: ${rel}`);
    throw e;
  }
  if (!st.isFile()) fail(400, 'путь не указывает на обычный файл');
  const res = { path: relPosix(root, abs), content: '', size: st.size, binary: false };
  if (st.size > MAX_TEXT) return { ...res, binary: true }; // too large to show as text
  const buf = fs.readFileSync(abs);
  if (buf.length > MAX_TEXT || buf.subarray(0, 8000).includes(0)) return { ...res, size: buf.length, binary: true };
  const version = versionOf(buf);
  if (version === ifVersion) return { unchanged: true, version };
  return { ...res, size: buf.length, content: buf.toString('utf8'), version };
}

export function writeFile(cwd, rel, content, version) {
  if (typeof content !== 'string') fail(400, 'content: нужна строка');
  if (!rel) fail(400, 'нужен путь (path)');
  const { abs } = resolveInside(cwd, rel);
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > MAX_TEXT) fail(413, 'Файл превышает лимит текстового редактора (2 МБ)');
  if (version === undefined) {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    try {
      fs.writeFileSync(abs, bytes, { flag: 'wx' });
    } catch (e) {
      if (e.code === 'EEXIST') fileConflict();
      throw e;
    }
  } else {
    if (typeof version !== 'string' || !/^[0-9a-f]{64}$/.test(version)) fail(400, 'version: нужен хеш исходного файла');
    let current;
    try {
      current = readFile(cwd, rel);
    } catch (e) {
      if (e.status === 404 || e.status === 400) fileConflict();
      throw e;
    }
    if (current.version !== version) fileConflict();
    // Both operations are synchronous for Harness requests. External writers can still race the write.
    fs.writeFileSync(abs, bytes);
  }
  return { ok: true, version: versionOf(bytes) };
}

// ---- @-mention search ----

const SEARCH_TTL_MS = 10000;
const WALK_CAP = 50000;
const fileCache = new Map();

async function walk(root) {
  // A common folder may contain many services. Visit siblings first so a
  // single large checkout cannot crowd out every other project's root files.
  const files = [];
  const dirs = [''];
  for (let cursor = 0; cursor < dirs.length && files.length < WALK_CAP; ) {
    const batch = dirs.slice(cursor, cursor + 4);
    const lists = await Promise.all(batch.map(rel =>
      fs.promises.readdir(path.join(root, rel), { withFileTypes: true }).catch(() => [])));
    for (const [i, entries] of lists.entries()) {
      const rel = batch[i];
      for (const entry of entries) {
        if (SKIP.has(entry.name) || entry.isSymbolicLink()) continue;
        const p = rel ? rel + '/' + entry.name : entry.name;
        if (entry.isDirectory()) dirs.push(p);
        else if (entry.isFile()) files.push(p);
        if (files.length >= WALK_CAP) return files;
      }
    }
    cursor += batch.length;
  }
  return files;
}

async function listWorkspace(cwd) {
  try {
    const { stdout } = await git(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
    return [...new Set(stdout.split('\0').filter(Boolean))];
  } catch {
    return walk(cwd);
  }
}

/** Share concurrent lookups while typing and bound memory across worktrees. */
function workspaceFiles(cwd) {
  const hit = fileCache.get(cwd);
  if (hit && Date.now() - hit.at < SEARCH_TTL_MS) return hit.files;
  const files = listWorkspace(cwd);
  fileCache.delete(cwd);
  if (fileCache.size >= 16) fileCache.delete(fileCache.keys().next().value);
  fileCache.set(cwd, { at: Date.now(), files });
  return files;
}

/** Subsequence match of q in text (both lower case): null or a score favouring consecutive and word-start hits. */
function subsequence(text, q) {
  let score = 0;
  let from = 0;
  let prev = -2;
  for (const ch of q) {
    const i = text.indexOf(ch, from);
    if (i < 0) return null;
    score += 1;
    if (i === prev + 1) score += 5;
    if (i === 0 || '/_-. '.includes(text[i - 1])) score += 3;
    prev = i;
    from = i + 1;
  }
  return score;
}

/** Fuzzy score of `query` in a path (null = no match): the better of a whole-path match and a file-name-only match. */
export function fuzzyScore(file, query) {
  const p = file.toLowerCase();
  const q = query.toLowerCase().replace(/\s+/g, '');
  if (!q) return 0;
  const base = p.slice(p.lastIndexOf('/') + 1);
  const whole = subsequence(p, q);
  if (whole === null) return null;
  const inBase = subsequence(base, q);
  const best = Math.max(whole, inBase === null ? -Infinity : inBase + 10 + (base.includes(q) ? 20 : 0));
  return Math.round((best - p.length * 0.01) * 100) / 100;
}

export async function searchFiles(cwd, query = '', limit = 30) {
  resolveInside(cwd, '');
  const n = Math.min(Math.max(Number(limit) || 30, 1), 100);
  const files = await workspaceFiles(path.resolve(cwd));
  if (!query.trim()) return files.slice().sort().slice(0, n).map((p) => ({ path: p, score: 0 }));
  const hits = [];
  for (const p of files) {
    const score = fuzzyScore(p, query);
    if (score !== null) hits.push({ path: p, score });
  }
  return hits.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path)).slice(0, n);
}

// ---- folder browser (GET /api/fs/dirs): any folder on the machine, directories only ----
let rootsCache;

/** Keep drive discovery asynchronous and reuse one scan for simultaneous requests. */
function fsRoots() {
  if (process.platform !== 'win32') return ['/', os.homedir()];
  if (!rootsCache || Date.now() - rootsCache.at >= 60000) {
    const drives = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((letter) => `${letter}:${path.sep}`);
    const roots = Promise.all(drives.map((drive) => fs.promises.access(drive).then(() => drive, () => null)))
      .then((list) => list.filter(Boolean));
    rootsCache = { at: Date.now(), roots };
  }
  return rootsCache.roots;
}

export async function listDirs(dir, { hidden = false } = {}) {
  const p = path.resolve(dir || os.homedir());
  if (!path.isAbsolute(dir || p)) throw Object.assign(new Error('путь должен быть абсолютным'), { status: 400 });
  let entries;
  try {
    entries = await fs.promises.readdir(p, { withFileTypes: true });
  } catch (e) {
    throw Object.assign(new Error(`не удалось открыть ${p}: ${e.code || e.message}`), { status: e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 404 : 400 });
  }
  const parent = path.dirname(p);
  return {
    path: p,
    parent: parent === p ? null : parent,
    entries: entries
      .filter((d) => d.isDirectory() && (hidden || !/^[.$]/.test(d.name)))
      .map((d) => ({ name: d.name, path: path.join(p, d.name) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    roots: await fsRoots(),
  };
}

// ---- images for chat thumbnails (GET /api/fs/raw) ----
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
export const RAW_MAX = 10 * 1024 * 1024;

/** An image inside one of `bases` (the session cwd, then its includeDirs); same guard as every fs route. */
export function rawImage(bases, rel) {
  if (typeof rel !== 'string' || !rel) fail(400, 'нужен путь (path)');
  const type = IMAGE_TYPES[path.extname(rel).toLowerCase()] || fail(400, 'отдаются только картинки png, jpg, jpeg, gif, webp и svg');
  let abs = null;
  for (const base of bases) {
    try {
      abs = resolveInside(base, rel).abs;
      break;
    } catch {}
  }
  if (!abs) fail(400, 'путь вне папки сессии и её дополнительных папок');
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    fail(404, `не найдено: ${rel}`);
  }
  if (!st.isFile()) fail(404, `не файл: ${rel}`);
  if (st.size > RAW_MAX) fail(413, 'картинка больше 10 МБ');
  return { abs, type, size: st.size, mtimeMs: st.mtimeMs };
}
