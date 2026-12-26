// Workspace file browser: list/read/write; every path is resolved against cwd and must stay inside it.
import { insidePath, samePath } from './workspace-paths.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setImmediate } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearGitLocation, git } from './git.js';
import { spawnOptions } from './runner.js';
import { isPlainExcluded } from './plain-folder-evidence.js';
import { validArtifactPath, validationArtifact } from './required-mcp.js';
import { safeToolText } from './chat-diff.js';
import { searchPage } from './workspace-pages.js';
import { accessError, isSharingViolation } from './access-errors.js';

export const MAX_TEXT = 2 * 1024 * 1024;
const SKIP = new Set(['.git', 'node_modules']);
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const versionOf = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fileConflict = () => {
  throw Object.assign(new Error('Файл на диске изменился'), { status: 409, details: { fileConflict: true } });
};



/** Resolves `rel` inside `cwd`; also checks the real path so symlinks cannot escape. */
export function resolveInside(cwd, rel = '') {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) fail(400, 'cwd должен быть существующей абсолютной папкой');
  if (typeof rel !== 'string') fail(400, 'path: нужна строка');
  let root;
  try { root = fs.realpathSync(cwd); }
  catch (error) {
    if (accessError(error) || isSharingViolation(error)) throw Object.assign(error, { status: 400 });
    fail(400, 'cwd должен быть существующей абсолютной папкой');
  }
  const abs = path.resolve(root, rel);
  if (!insidePath(root, abs)) fail(400, 'путь выходит за пределы папки');
  // the real path of the deepest existing ancestor + the parts still missing: a junction/symlink anywhere above is seen
  let real = abs;
  const missing = [];
  for (;;) {
    try {
      real = path.join(fs.realpathSync(real), ...missing);
      break;
    } catch (e) {
      if (accessError(e) || isSharingViolation(e)) throw e;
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
    throw Object.assign(e, { status: e.code === 'ENOENT' ? 404 : 400 });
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
      if (!accessError(e) && !isSharingViolation(e) && (e.status === 404 || e.status === 400)) fileConflict();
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
const SEARCH_LIMIT = 100;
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
      fs.promises.readdir(path.join(root, rel), { withFileTypes: true }).catch(e => {
        if (!rel && (accessError(e) || isSharingViolation(e))) throw e;
        return [];
      })));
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
  } catch (e) {
    if (accessError(e) || isSharingViolation(e)) throw e;
    return walk(cwd);
  }
}

/** Share concurrent lookups while typing and bound memory across worktrees. */
function workspaceFiles(cwd) {
  const hit = fileCache.get(cwd);
  if (hit && Date.now() - hit.at < SEARCH_TTL_MS) return hit;
  const entry = { at: Date.now(), files: listWorkspace(cwd) };
  fileCache.delete(cwd);
  if (fileCache.size >= 16) fileCache.delete(fileCache.keys().next().value);
  fileCache.set(cwd, entry);
  return entry;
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

const normalizeQuery = query => query.toLowerCase().replace(/\s+/g, '');

/** Fuzzy score of `query` in a path (null = no match): the better of a whole-path match and a file-name-only match. */
export function fuzzyScore(file, query) {
  return scorePath(file.toLowerCase(), normalizeQuery(query));
}

function scorePath(p, q) {
  if (!q) return 0;
  const whole = subsequence(p, q);
  if (whole === null) return null;
  const base = p.slice(p.lastIndexOf('/') + 1);
  const inBase = base === p ? whole : subsequence(base, q);
  const best = Math.max(whole, inBase === null ? -Infinity : inBase + 10 + (base.includes(q) ? 20 : 0));
  return Math.round((best - p.length * 0.01) * 100) / 100;
}

function precedes(p, score, other, q) {
  if (!q) return p < other.path;
  if (score !== other.score) return score > other.score;
  if (p.length !== other.path.length) return p.length < other.path.length;
  return p.localeCompare(other.path) < 0;
}

// Keep at most the requested prefix, inserting after equal items just like a stable sort.
function bestFiles(files, q, n, lower) {
  const hits = [];
  // For the alphabetical prefix start from the smaller end. Scored ties must keep the original order.
  const backwards = !q && files[0] > files.at(-1);
  for (let i = 0; i < files.length; i++) {
    const p = files[backwards ? files.length - 1 - i : i];
    const score = q ? scorePath(lower[i], q) : 0;
    if (score === null || (hits.length === n && !precedes(p, score, hits[n - 1], q))) continue;
    let low = 0, high = hits.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (precedes(p, score, hits[mid], q)) high = mid;
      else low = mid + 1;
    }
    if (hits.length === n) hits.pop();
    hits.splice(low, 0, { path: p, score });
  }
  return hits;
}

export async function searchFiles(cwd, query = '', limit = 30) {
  resolveInside(cwd, '');
  const n = Math.trunc(Math.min(Math.max(Number(limit) || 30, 1), SEARCH_LIMIT));
  const entry = workspaceFiles(path.resolve(cwd));
  const files = await entry.files;
  const q = normalizeQuery(query);
  if (!q) {
    entry.first ??= bestFiles(files, '', SEARCH_LIMIT);
    return entry.first.slice(0, n).map(hit => ({ ...hit }));
  }
  // Retain folded paths for only the last searched workspace, with the same expiry as its list.
  if (!entry.lower) {
    for (const other of fileCache.values()) other.lower = undefined;
    entry.lower = files.map(p => p.toLowerCase());
  }
  return bestFiles(files, q, n, entry.lower);
}

// Content search never uses the cached mention list: ignores may have changed.
const heavy = ['node_modules', 'vendor', 'dist', 'build', 'target', 'out', 'coverage', 'venv', '__pycache__', 'graphify-out', 'obj', 'bin'];
const privateFile = /(?:^|[./_-])(?:secrets?|credentials?|tokens?|passwords?|private[-_]?key|api[-_]?key|harness\.config\.local)(?:[./_-]|$)|\.(?:keystore|jks|log|class|zip|gz|bin|pdf|png|jpe?g|gif|webp|exe|dll|wasm|map)$/i;

async function* contentFiles(root, allowed, signal) {
  for (let dir = root; ; dir = path.dirname(dir)) {
    if (fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false })) {
      // Unlike the shared git() wrapper this listing must stop on disconnect and cap stdout.
      const list = async flags => {
        const args = ['-c', 'core.fsmonitor=false', 'ls-files', '-z', '--cached', '--exclude-standard', ...flags];
        const { stdout, stderr } = await promisify(execFile)('git', args, spawnOptions({
          cwd: root, env: clearGitLocation({ ...process.env }), maxBuffer: 4 * 1024 * 1024, signal,
        })).catch(error => {
          if (signal.aborted) throw error;
          if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') fail(413, 'Список файлов Git превышает 4 МиБ');
          fail(400, 'Не удалось получить список файлов Git');
        });
        if (stderr) fail(400, 'Не удалось проверить исключения Git');
        return stdout.split('\0').filter(Boolean);
      };
      // --exclude-standard alone does not remove tracked files that are now ignored.
      const ignored = new Set(await list(['--ignored']));
      const files = await list(['--others', '--exclude=.*/', ...heavy.map(name => '--exclude=' + name + '/')]);
      let entries = 0;
      for (const file of new Set(files)) {
        if (++entries > WALK_CAP) { yield null; return; }
        if (entries % 512 === 0) { await setImmediate(); signal.throwIfAborted(); }
        if (!ignored.has(file) && allowed(file)) yield file;
      }
      return;
    }
    if (dir === path.dirname(dir)) break;
  }
  const dirs = [''];
  let entries = 0;
  for (const rel of dirs) {
    const dir = path.join(root, rel);
    if (!samePath(dir, await fs.promises.realpath(dir))) continue;
    // Outside Git, never guess which files an ignore rule or nested repository protects.
    if (fs.existsSync(path.join(dir, '.git')) || fs.existsSync(path.join(dir, '.gitignore'))) {
      yield null;
      continue;
    }
    for await (const entry of await fs.promises.opendir(dir)) {
      signal.throwIfAborted();
      if (++entries > WALK_CAP) { yield null; return; }
      const file = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isSymbolicLink() || !allowed(file)) continue;
      if (entry.isDirectory()) dirs.push(file);
      else if (entry.isFile()) yield file;
    }
  }
}

export async function searchContent(cwd, q, { limit, exclude, protectedPaths = [], signal } = {}) {
  if (typeof q !== 'string' || !q.trim() || q.length > 500 || /[\0\r\n]/.test(q)) fail(400, 'Введите одну строку до 500 символов');
  const { root } = resolveInside(cwd);
  if (!samePath(root, cwd) || !fs.lstatSync(root).isDirectory()) fail(400, 'Нужна обычная папка без ссылок');
  const n = Math.trunc(Math.min(Math.max(Number(limit) || SEARCH_LIMIT, 1), SEARCH_LIMIT));
  const protectedRoots = protectedPaths.filter(Boolean);
  const allowed = file => validArtifactPath(file) && !privateFile.test(file) && !isPlainExcluded(file, exclude) &&
    !file.toLowerCase().split('/').some(part => heavy.includes(part)) &&
    !protectedRoots.some(dir => insidePath(dir, path.join(root, file)));
  const timeout = AbortSignal.timeout(5000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const matches = [];
  let count = 0, bytes = 0, truncated = false;
  try {
    stop.throwIfAborted();
    for await (const file of contentFiles(root, allowed, stop)) {
      if (!file) { truncated = true; continue; }
      if (++count > 5000) return { matches, truncated: true };
      if (count % 8 === 0) await setImmediate();
      stop.throwIfAborted();
      const stat = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1 || stat.size > MAX_TEXT) continue;
      bytes += stat.size;
      if (bytes > 32 * 1024 * 1024) return { matches, truncated: true };
      const text = validationArtifact(root, file)?.content;
      if (!text?.includes(q) || /[\x01-\x08\x0e-\x1f]/.test(text) || safeToolText(text) !== text) continue;
      const content = text.replace(/\r\n?/g, '\n');
      let offset = 0;
      while (offset !== undefined) {
        const page = searchPage(content, { text: q, offset, limit: n - matches.length });
        for (const { line } of page.matches) matches.push({ path: file, line });
        offset = page.nextOffset;
        if (offset !== undefined && matches.length === n) return { matches, truncated: true };
      }
    }
  } catch (error) {
    if (timeout.aborted) return { matches, truncated: true };
    throw error;
  }
  return { matches, truncated };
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
    throw Object.assign(new Error(`не удалось открыть ${p}: ${e.code || e.message}`, { cause: e }), { status: e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 404 : 400 });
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
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml' };
export const RAW_MAX = 10 * 1024 * 1024;

/** An image inside one of `bases` (the session cwd, then its includeDirs); same guard as every fs route. */
export function rawImage(bases, rel) {
  if (typeof rel !== 'string' || !rel) fail(400, 'нужен путь (path)');
  const type = IMAGE_TYPES[path.extname(rel).toLowerCase()] || fail(400, 'отдаются только картинки png, jpg, jpeg, gif, webp, bmp и svg');
  let abs = null;
  for (const base of bases) {
    try {
      abs = resolveInside(base, rel).abs;
      break;
    } catch (e) {
      if (accessError(e) || isSharingViolation(e)) throw Object.assign(e, { status: 400 });
    }
  }
  if (!abs) fail(400, 'путь вне папки сессии и её дополнительных папок');
  let st;
  try {
    st = fs.statSync(abs);
  } catch (e) {
    if (accessError(e) || isSharingViolation(e)) throw Object.assign(e, { status: 404 });
    fail(404, `не найдено: ${rel}`);
  }
  if (!st.isFile()) fail(404, `не файл: ${rel}`);
  if (st.size > RAW_MAX) fail(413, 'картинка больше 10 МБ');
  return { abs, type, size: st.size, mtimeMs: st.mtimeMs };
}
