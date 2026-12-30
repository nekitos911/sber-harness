// git CLI wrappers (execFile, never a shell). Errors become { status: 400 } with git's stderr as message.
import { samePath } from './workspace-paths.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { expandHome } from './config.js';
import { killTree, spawnOptions } from './runner.js';
import { limiter } from './execution-admission.js';
import { accessError, isSharingViolation } from './access-errors.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

// Git locks each command separately. Keep the harness's add/commit, worktree and index operations in order,
// including callers using a linked worktree or a subdirectory of the same repository.
const mutations = new Map();
const pendingStatus = new Map();
const pendingStats = new Map();
function invalidateStatus() {
  pendingStatus.clear();
  pendingStats.clear();
}
function serialized(operation) {
  return async (cwd, ...args) => {
    const dir = await out(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const canonical = await fs.promises.realpath(dir);
    const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    const previous = mutations.get(key) ?? Promise.resolve();
    const result = previous.then(async () => {
      // Linked worktrees can share refs. A read on either side of a mutation starts a new snapshot.
      invalidateStatus();
      try { return await operation(cwd, ...args); }
      finally { invalidateStatus(); }
    });
    const settled = result.then(() => {}, () => {});
    mutations.set(key, settled);
    try { return await result; }
    finally { if (mutations.get(key) === settled) mutations.delete(key); }
  };
}

const locationVariable = /^GIT_(?:DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE)$/i;

/** The API has an explicit cwd and may supply its own private index. A parent's Git hook can export another repository. */
export function clearGitLocation(env) {
  for (const name of Object.keys(env)) if (locationVariable.test(name)) delete env[name];
  return env;
}

// never a prompt nobody can answer: no terminal/GUI credential prompts, ssh in batch mode
const gitEnv = () => ({
  ...clearGitLocation({ ...process.env }),
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0', // reads (status, diff, ...) never refresh/rewrite the index: its mtime is not activity
  GCM_INTERACTIVE: 'never',
  GIT_ASKPASS: '',
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o ConnectTimeout=15',
});
const AUTH_RE = /could not read (Username|Password)|terminal prompts disabled|Authentication failed|Permission denied \(publickey|Access denied|HTTP Basic|returned error: 40[13]|Host key verification failed/i;

/** timeoutSec: network operations (push/fetch/...) are killed (whole tree) after it, with a clear message. */
export function git(cwd, args, { ok = [0], timeoutSec = 0, indexFile, input, objects, maxBuffer = 64 * 1024 * 1024 } = {}) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !fs.existsSync(cwd)) fail(400, `cwd должен быть существующей абсолютной папкой: ${cwd}`);
  if (timeoutSec > 0) return gitNetwork(cwd, args, ok, timeoutSec);
  return new Promise((resolve, reject) => {
    const env = gitEnv();
    if (indexFile) env.GIT_INDEX_FILE = indexFile;
    if (objects) {
      env.GIT_OBJECT_DIRECTORY = objects.dir;
      env.GIT_ALTERNATE_OBJECT_DIRECTORIES = JSON.stringify(objects.alternate);
    }
    const child = execFile('git', args, spawnOptions({ cwd, maxBuffer, env }), (err, stdout, stderr) => {
      const code = err ? err.code : 0;
      if (objects && code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(Object.assign(new Error('Вывод Git превышает лимит'), { status: 413 }));
      if (err && typeof code !== 'number') return reject(Object.assign(new Error(`ошибка запуска git: ${err.message}`, { cause: err }), { status: 500 }));
      if (!ok.includes(code)) {
        const text = (stderr || stdout || err.message).trim();
        // Git reports local file errors on stderr. Its exit code is not a Win32 error number.
        const denied = /^(?:fatal|error): (?:unable to (?:create|open|unlink|write)|cannot (?:open|create)|could not (?:open|write)|open\().+: (?:Permission denied|Access is denied\.?|Отказано в доступе\.?)$/im.test(stderr);
        return reject(Object.assign(new Error(text), { status: 400, ...(denied && { code: 'EACCES' }) }));
      }
      resolve({ code, stdout, stderr });
    });
    if (input !== undefined) {
      child.stdin.on('error', () => {}); // execFile reports a child that exited before consuming input
      if (typeof input.pipe === 'function') pipeline(input, child.stdin).catch(error => { child.kill(); reject(error); });
      else child.stdin.end(input);
    }
  });
}

/**
 * A network operation that can never hang: git aborts stalled HTTP itself (lowSpeed*), the whole tree (POSIX: the
 * process group incl. git-remote-http) is killed at the deadline, and we settle on 'exit' (a surviving helper may keep
 * the pipes open, so 'close' alone is not enough), with a hard deadline after the kill.
 */
function gitNetwork(cwd, args, ok, timeoutSec) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'http.lowSpeedLimit=1000', '-c', `http.lowSpeedTime=${timeoutSec}`, ...args], spawnOptions({ cwd, env: gitEnv() }, { group: true }));
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let hard = null;
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    const finish = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(hard);
      child.stdout.destroy();
      child.stderr.destroy();
      if (timedOut) return reject(Object.assign(new Error(`Нет ответа от удалённого репозитория за ${timeoutSec} с`), { status: 504 }));
      if (error) return reject(Object.assign(new Error(`ошибка запуска git: ${error.message}`, { cause: error }), { status: 500 }));
      if (ok.includes(code)) return resolve({ code, stdout, stderr });
      const text = (stderr || stdout || `git завершился с кодом ${code}`).trim();
      if (AUTH_RE.test(text)) return reject(Object.assign(new Error(`Git требует авторизацию — выполните ${args[0]} в терминале этого рабочего дерева.\n${text}`), { status: 401 }));
      reject(Object.assign(new Error(text), { status: 400 }));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.exitCode === null && child.signalCode === null) killTree(child.pid); // never a reused pid
      hard = setTimeout(() => finish(null), 5000);
    }, timeoutSec * 1000);
    child.on('error', (e) => finish(null, e));
    child.on('close', (code) => finish(code));
    child.on('exit', (code) => setTimeout(() => finish(code), 500).unref()); // output normally arrives before this
  });
}

const out = async (cwd, args) => (await git(cwd, args)).stdout.trim();

function fileStatus(x, y) {
  if (x === '?') return '?';
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) return 'U';
  if (x === 'R' || y === 'R') return 'R';
  if (x === 'A' || (x === ' ' && y === 'A')) return 'A'; // git add -N is new but not staged
  if (x === 'D' || y === 'D') return 'D';
  return 'M';
}

/**
 * git.excludeFromCommit: "dir/" = that folder at the repository top, "*.ext" = such files anywhere (an agent's build
 * output and logs: git's own pathspec «*» crosses folders too), "name*" = what starts so at the top (temp files of
 * other tools, e.g. .tmp-logs-cleanup-<id>), otherwise a top-relative path.
 */
export const isService = (file, patterns = []) => patterns.some((p) => (p.startsWith('*') ? file.endsWith(p.slice(1))
  : p.endsWith('*') ? file.startsWith(p.slice(0, -1))
    : p.endsWith('/') ? file.startsWith(p) : file === p || file.startsWith(`${p}/`)));
const excludeSpecs = (patterns = []) => patterns.map((p) => `:(top,exclude)${p}`);

export async function status(cwd, exclude = []) {
  const { stdout } = await git(cwd, ['status', '--porcelain=v1', '-b', '-z', '-uall']);
  const res = { branch: null, upstream: null, ahead: 0, behind: 0, files: [] };
  const parts = stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p.startsWith('## ')) {
      const head = p.slice(3);
      const unborn = head.match(/^(?:No commits yet|Initial commit) on (.+)$/);
      if (unborn) res.branch = unborn[1];
      else if (!head.startsWith('HEAD (no branch)')) {
        const m = head.match(/^(.+?)(?:\.\.\.(\S+))?(?: \[(.*)\])?$/);
        res.branch = m[1];
        res.upstream = m[2] || null;
        res.ahead = Number(m[3]?.match(/ahead (\d+)/)?.[1] || 0);
        res.behind = Number(m[3]?.match(/behind (\d+)/)?.[1] || 0);
      }
      continue;
    }
    const [x, y] = p;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i++; // -z puts the original path in the next field
    const file = p.slice(3);
    // staged: the index side changed (git add was done for it)
    res.files.push({ path: file, x, y, status: fileStatus(x, y), staged: x !== ' ' && x !== '?', ...(isService(file, exclude) ? { service: true } : {}) });
  }
  return res;
}

const hasHead = async (cwd) => (await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], { ok: [0, 1, 128] })).code === 0;
// Before the first commit the empty tree ID depends on the repository's object format.
const emptyTree = async cwd => (await git(cwd, ['hash-object', '-t', 'tree', '--stdin'], { input: '' })).stdout.trim();
const UNTRACKED_MAX = { files: 200, bytes: 1024 * 1024 };
const diffSlot = limiter(4);
const readSlot = limiter(8);

// Probe HEAD only on failure. A real diff error must never become an empty change set.
async function diffHead(cwd, args) {
  try {
    return (await git(cwd, ['diff', 'HEAD', ...args])).stdout;
  } catch (error) {
    if (accessError(error) || isSharingViolation(error) || error.status !== 400 || await hasHead(cwd)) throw error;
    if (!await isRepo(cwd)) fail(400, 'В этой папке нет рабочего дерева Git.');
    return null;
  }
}

async function untrackedLines(abs) {
  try {
    if ((await fs.promises.stat(abs)).size > UNTRACKED_MAX.bytes) return null;
    const bytes = await fs.promises.readFile(abs);
    if (bytes.includes(0)) return null;
    let lines = 0;
    for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) lines++;
    return lines + Number(bytes.length > 0 && bytes.at(-1) !== 10);
  } catch {
    return null;
  }
}

function parseNumstat(stdout) {
  const counts = new Map();
  const parts = stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const m = parts[i].match(/^(-|\d+)\t(-|\d+)\t(.*)$/s);
    if (!m) continue;
    let file = m[3];
    if (!file) { file = parts[i + 2]; i += 2; } // a rename: "\0old\0new"
    counts.set(file, m[1] === '-' ? { added: null, removed: null } : { added: Number(m[1]), removed: Number(m[2]) });
  }
  return counts;
}

/**
 * Lines added/removed per file of a status (worktree + index vs HEAD: one `git diff --numstat`; an untracked file
 * counts its lines as added — at most 200 files of ≤ 1 MB, binary = null) → files with added/removed + totals.
 */
export async function lineStats(cwd, st) {
  const args = ['--numstat', '-z', '--'];
  const stdout = st.files.some(f => f.x !== '?')
    ? await diffHead(cwd, args) ?? (await git(cwd, ['diff', await emptyTree(cwd), ...args])).stdout
    : '';
  const counts = parseNumstat(stdout);
  let budget = UNTRACKED_MAX.files;
  const files = await Promise.all(st.files.map((f) => {
    if (f.x !== '?') return { ...f, ...(counts.get(f.path) ?? { added: 0, removed: 0 }) };
    if (budget-- <= 0) return { ...f, added: null, removed: 0 };
    return readSlot(async () => ({ ...f, added: await untrackedLines(path.join(cwd, f.path)), removed: 0 }));
  }));
  const totals = { added: 0, removed: 0 };
  for (const f of files.filter((x) => !x.service)) {
    totals.added += f.added || 0;
    totals.removed += f.removed || 0;
  }
  return { files, totals };
}

/** Share overlapping UI reads. Mutators still obtain their own fresh status and never share this result. */
export async function workingChanges(cwd, exclude, { progressive = false, statsId } = {}) {
  const key = JSON.stringify([cwd, exclude]);
  const prior = statsId && pendingStats.get(statsId);
  if (prior && prior.key === key) {
    pendingStats.delete(statsId);
    return prior.complete;
  }
  let reading = pendingStatus.get(key);
  if (!reading) {
    const listing = status(cwd, exclude);
    const complete = listing.then(async st => ({ ...st, ...await lineStats(cwd, st) }));
    reading = { listing, complete };
    pendingStatus.set(key, reading);
    const release = () => { if (pendingStatus.get(key) === reading) pendingStatus.delete(key); };
    complete.then(release, release);
  }
  if (!progressive) return reading.complete;
  const st = await reading.listing;
  if (!st.files.length || pendingStatus.get(key) !== reading) return reading.complete;
  // One short-lived handoff keeps the single status/numstat pair together.
  // A normal refresh always starts a new read once the original one settles.
  const id = randomUUID();
  if (pendingStats.size >= 8) pendingStats.delete(pendingStats.keys().next().value);
  pendingStats.set(id, { key, complete: reading.complete });
  setTimeout(() => pendingStats.delete(id), 5000).unref();
  return { ...st, statsId: id };
}

/** git add for paths (or all, minus git.excludeFromCommit). */
async function stageFiles(cwd, { paths, all = false }, exclude = []) {
  if (all) await git(cwd, ['add', '-A', '--', ':/', ...excludeSpecs(exclude)]);
  else await git(cwd, ['add', '-A', '--', ...paths]);
}

/** Back out of the index (the worktree keeps the change); before the first commit: git rm --cached. */
async function unstageFiles(cwd, { paths, all = false }) {
  const spec = all ? [':/'] : paths;
  if (await hasHead(cwd)) await git(cwd, ['restore', '--staged', '--', ...spec]);
  else await git(cwd, ['rm', '--cached', '-r', '-q', '--', ...spec], { ok: [0, 128] });
}

const discardChanged = () => fail(409, 'Состояние файлов изменилось. Обновите список перед отменой.');

const discardStat = name => {
  const st = fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile() || !samePath(fs.realpathSync.native(name), name)) fail(409, 'На месте файла другой объект. Проверьте путь перед отменой.');
  return [st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].join(':');
};

function discardIndex(index, wanted) {
  // Even a literal pathspec matches a directory recursively. An entry can exist only in
  // the index while the working directory is gone, in either side of a file/directory swap.
  const parents = new Set();
  for (const p of wanted) {
    for (let i = p.indexOf('/'); i >= 0; i = p.indexOf('/', i + 1)) parents.add(p.slice(0, i));
  }
  const conflict = () => fail(409, 'Путь пересекается с другими записями индекса. Проверьте замену файла или папки.');
  return index.split('\0').filter(line => {
    const file = line.slice(line.indexOf('\t') + 1);
    if (parents.has(file)) conflict();
    for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1)) if (wanted.has(file.slice(0, i))) conflict();
    return wanted.has(file);
  });
}

// Porcelain paths are always relative to the repository root. Bind confirmation to the selected
// index entries and raw working bytes, including ignored replacements and edits with unchanged XY.
async function inspectDiscard(cwd, paths) {
  const tree = localWorktree(cwd);
  if (!tree || !samePath(tree.root, fs.realpathSync.native(cwd))) fail(409, 'Откройте корень рабочего дерева для отмены изменений.');
  const current = await status(cwd);
  const wanted = new Set(paths);
  const rows = new Map();
  for (const f of current.files) {
    if (!wanted.has(f.path)) continue;
    if (rows.has(f.path)) fail(409, 'На месте удалённого файла есть новая копия. Сначала проверьте индекс.');
    rows.set(f.path, f);
  }
  if (rows.size !== paths.length) discardChanged();
  const files = paths.map(p => rows.get(p));
  const digest = createHash('sha256');
  const versions = new Map();
  for (const f of files) {
    if (f.status === 'R' || f.x === 'C' || f.y === 'C') fail(409, 'Для отмены переименования или копирования проверьте оба пути в Git. Отмена одного пути недоступна.');
    if (f.status === 'U') fail(409, 'Сначала разрешите конфликт в Git.');
    const name = path.join(tree.root, f.path);
    const version = discardStat(name);
    versions.set(name, version);
    if (!version) {
      if (f.x !== 'D' && f.y !== 'D') discardChanged();
      // Restoring a deleted child must not remove a new file standing in for its parent.
      let dir = path.dirname(name);
      while (!fs.existsSync(dir)) {
        if (dir === tree.root || path.dirname(dir) === dir) discardChanged();
        dir = path.dirname(dir);
      }
      if (!fs.statSync(dir).isDirectory() || !samePath(fs.realpathSync.native(dir), dir)) discardChanged();
      continue;
    }
    if (f.x === 'D' || f.y === 'D') discardChanged();
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(name)) hash.update(chunk);
    digest.update(version).update(hash.digest());
  }
  // Status (including clean filters) and hashing can take a while. Read the actual staged
  // objects after them so an intervening index-only edit cannot hide behind unchanged XY.
  const [head, index] = await Promise.all([resolveCommit(cwd, 'HEAD'), git(cwd, ['ls-files', '--stage', '-z'])]);
  const entries = discardIndex(index.stdout, wanted);
  if (!head && files.some(f => f.status !== 'A' && f.status !== '?')) discardChanged();
  digest.update(JSON.stringify([tree, head, files, entries]));
  const verify = f => {
    const name = path.join(tree.root, f.path);
    if (discardStat(name) !== versions.get(name)) discardChanged();
  };
  files.forEach(verify);
  return { snapshot: digest.digest('hex'), files, head, verify };
}

export async function discardPreview(cwd, paths) {
  const { snapshot, files } = await inspectDiscard(cwd, paths);
  return { snapshot, files };
}

async function discardFiles(cwd, paths, snapshot, remove, checkWriter) {
  const current = await inspectDiscard(cwd, paths);
  if (snapshot !== current.snapshot) discardChanged();
  checkWriter();
  const added = current.files.filter(f => f.status === 'A');
  const tracked = current.files.filter(f => f.status !== '?' && f.status !== 'A');
  // Pass exact names, even for brackets, pathspec magic and long lists on Windows.
  const apply = (args, files) => git(cwd, ['--literal-pathspecs', ...args, '--pathspec-from-file=-', '--pathspec-file-nul'],
    { input: files.map(f => f.path + '\0').join('') });
  if (added.length) await apply(['rm', '--cached', '-q'], added);
  if (tracked.length) {
    if (added.length) tracked.forEach(current.verify);
    await apply(['restore', '--source=' + current.head, '--staged', '--worktree'], tracked);
  }
  const deleted = current.files.filter(f => f.status === '?' || f.status === 'A');
  deleted.forEach(current.verify);
  for (const f of deleted) remove(f.path);
}

// Both sides must come from the same Git comparison. Reading the file from
// disk would splice unstaged text into an index, branch or historical diff.
const contextArgs = (file, full) => file && full ? ['--no-color', '--no-ext-diff', '--no-textconv', '--unified=1000000'] : [];

/** A commit's own changes (its first parent's view for a merge), as the diff of a working tree: { diff }. */
export async function commitDiff(cwd, rev, file, full = false) {
  const r = await git(cwd, ['show', '--format=', '--no-color', '--first-parent', '-m', ...contextArgs(file, full), rev, ...(file ? ['--', ':(literal)' + file] : [])], { ok: [0, 128] });
  if (r.code) throw Object.assign(new Error(`нет такого коммита: ${rev}`), { status: 404 });
  return { diff: r.stdout };
}

/** The same first-parent comparison as commitDiff, with paths and line counts only. */
export async function commitDiffFiles(cwd, rev) {
  const r = await git(cwd, ['show', '--format=', '--no-color', '--first-parent', '-m', '--raw', '--numstat', '-z', rev, '--'], { ok: [0, 128] });
  if (r.code) fail(404, `нет такого коммита: ${rev}`);
  const fields = r.stdout.split('\0');
  const files = [];
  let i = 0;
  for (; fields[i]?.startsWith(':'); i++) {
    const code = fields[i].slice(fields[i].lastIndexOf(' ') + 1)[0];
    const first = fields[++i];
    const file = code === 'R' || code === 'C' ? fields[++i] : first;
    files.push({ path: file, status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : code === 'R' ? 'renamed' : 'modified' });
  }
  const counts = parseNumstat(fields.slice(i).join('\0'));
  return { files: files.map(file => {
    const stat = counts.get(file.path);
    if (stat?.added === null) return { ...file, status: 'binary', added: 0, removed: 0 };
    return { ...file, added: stat?.added ?? 0, removed: stat?.removed ?? 0 };
  }) };
}

export async function stagedDiff(cwd, file, full = false) {
  const spec = file ? ['--', ':(literal)' + file] : ['--'];
  return { diff: (await git(cwd, ['diff', '--cached', ...contextArgs(file, full), ...spec])).stdout };
}

async function branchRange(cwd, base, autoFetch) {
  const baseRef = await startPoint(cwd, base, true, autoFetch);
  if (!baseRef) fail(404, 'Не удалось определить базовую ветку ' + base);
  const [head, baseHead] = await Promise.all([resolveCommit(cwd, 'HEAD'), resolveCommit(cwd, baseRef)]);
  if (!head || !baseHead) fail(409, 'Не удалось определить коммиты для сравнения с ' + base);
  const branch = localWorktree(cwd)?.branch ?? await currentBranch(cwd);
  return { branch, head, base, baseHead, baseRef };
}

export async function branchSummary(cwd, base, autoFetch) {
  const range = await branchRange(cwd, base, autoFetch);
  if (range.head === range.baseHead) return { ...range, ahead: 0, behind: 0 };
  const counts = await out(cwd, ['rev-list', '--left-right', '--count', range.head + '...' + range.baseHead]);
  const [ahead, behind] = counts.split(/\s+/).map(Number);
  return { ...range, ahead, behind };
}

export async function branchDiff(cwd, base, file, autoFetch, full = false) {
  const spec = file ? ['--', ':(literal)' + file] : ['--'];
  const range = await branchRange(cwd, base, autoFetch);
  const mergeBase = await git(cwd, ['merge-base', range.head, range.baseHead], { ok: [0, 1, 128] });
  if (mergeBase.code) fail(404, 'Не удалось определить общую историю с базовой веткой ' + base);
  return { ...range, diff: (await git(cwd, ['diff', ...contextArgs(file, full), mergeBase.stdout.trim(), range.head, ...spec])).stdout };
}

export async function diff(cwd, file, full = false) {
  const spec = file ? ['--', `:(literal)${file}`] : ['--'];
  const args = [...contextArgs(file, full), ...spec];
  const [tracked, others] = await Promise.all([
    diffHead(cwd, args),
    git(cwd, ['ls-files', '--others', '--exclude-standard', '-z', ...spec], { ok: [0, 128] }),
  ]);
  if (others.code) fail(400, (others.stderr || others.stdout).trim());
  let text = tracked;
  if (text === null) {
    text = (await git(cwd, ['diff', '--cached', ...args])).stdout + (await git(cwd, ['diff', ...args])).stdout;
  }
  // Keep Git's ordering and binary/attribute handling. Limit fan-out across repositories.
  const untracked = others.stdout.split('\0', UNTRACKED_MAX.files).filter(Boolean);
  const patches = await Promise.all(untracked.map(f => diffSlot(async () =>
    (await git(cwd, ['diff', '--no-index', '--', '/dev/null', f], { ok: [0, 1] })).stdout)));
  return { diff: text + patches.join('') };
}

export async function log(cwd, n = 50) {
  const r = await git(cwd, ['log', `-n${n}`, '--format=%H%x1f%s%x1f%an%x1f%at'], { ok: [0, 128] });
  if (r.code) return [];
  return r.stdout.split('\n').filter(Boolean).map((l) => {
    const [hash, subject, author, at] = l.split('\x1f');
    return { hash, subject, author, at: Number(at) * 1000 };
  });
}

/** `git log --oneline <range>` lines; [] when the range does not resolve. */
export async function onelines(cwd, range) {
  const r = await git(cwd, ['log', '--oneline', range], { ok: [0, 128] });
  return r.code ? [] : r.stdout.split('\n').filter(Boolean);
}

async function checkOtherEntries(cwd, indexFile, paths) {
  const expected = new Set(paths);
  const rest = async options => (await git(cwd, ['ls-files', '--stage', '-z'], options)).stdout.split('\0')
    .filter(line => !expected.has(line.slice(line.indexOf('\t') + 1))).join('\0');
  if (await rest({}) !== await rest({ indexFile })) fail(409, 'Путь пересекается с другими записями индекса');
}

export async function writeSelectedEntries(cwd, indexFile, entries, zero, objects) {
  const records = [...entries].sort((a,b) => Number(!!a[1]) - Number(!!b[1]))
    .map(([file, entry]) => (entry || '0 ' + zero) + '\t' + file + '\0').join('');
  await git(cwd, ['update-index', '-z', '--index-info'], { indexFile, input: records, objects });
}

// Prepare locks the ref (and HEAD for the checked-out branch) before the last ownership check.
async function withLockedRef(cwd, ref, message, hash, old, verify) {
  const child = spawn('git', ['update-ref', '-m', message, '--stdin'], spawnOptions({ cwd, env: gitEnv(), stdio: 'pipe' }));
  let output = '', error = '', checking = false, refusal;
  await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.stderr.setEncoding('utf8').on('data', chunk => { error += chunk; });
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8').on('data', async chunk => {
      output += chunk;
      if (checking || !output.includes('prepare: ok')) return;
      checking = true;
      try { await verify(); child.stdin.end('commit\n'); }
      catch (reason) { refusal = reason; child.stdin.end('abort\n'); }
    });
    child.on('close', code => {
      if (refusal) reject(refusal);
      else if (code || !output.includes('commit: ok')) reject(Object.assign(new Error(error.trim() || 'Ветка изменилась перед коммитом'), { status: 409 }));
      else resolve();
    });
    child.stdin.write('start\n' + (ref === 'HEAD' ? 'option no-deref\n' : '') + (hash ? 'update ' + ref + ' ' + hash + ' ' + old : 'verify ' + ref + ' ' + old) + '\nprepare\n');
  });
}

async function commitApprovedFiles(cwd, message, paths, approval) {
  const { head, verify, materialize, staged } = approval;
  const branch = async () => (await git(cwd, ['symbolic-ref', '-q', 'HEAD'], { ok: [0, 1] })).stdout.trim();
  const ref = await branch();
  if (materialize && (approval.branch !== ref || await resolveCommit(cwd, 'HEAD') !== head)) fail(409, 'Ветка или HEAD изменились');
  const index = await out(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'harness-approved-'));
  let lock, replaced = false;
  try {
    try { lock = await fs.promises.open(index + '.lock', 'wx'); }
    catch (e) { if (e.code === 'EEXIST') fail(409, 'Индекс Git занят другой операцией'); throw e; }
    const isolated = { indexFile: path.join(temp, 'content') };
    const specs = paths.map((file) => ':(literal)' + file);
    await git(cwd, ['read-tree', ...(head ? [head] : ['--empty'])], isolated);
    const baseTree = (await git(cwd, ['write-tree'], isolated)).stdout.trim();
    const zero = '0'.repeat(baseTree.length);
    if (materialize) {
      // Finishing a merge or cherry-pick is a different operation and needs its own parent/metadata checks.
      for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
        if (fs.existsSync(path.join(path.dirname(index), name))) fail(409, 'Сначала завершите текущую операцию Git');
      }
      await writeSelectedEntries(cwd, isolated.indexFile, await materialize(), zero);
    } else await git(cwd, ['add', '-A', '--', ...specs], isolated);
    const tree = (await git(cwd, ['write-tree'], isolated)).stdout.trim();
    if (approval.expectedTree && approval.expectedTree !== tree) fail(409, 'Снимок агента отличается от подтверждённого');
    if (tree === baseTree) fail(409, 'Проверенный снимок не содержит изменений для коммита');
    if (materialize) {
      const actual = (await git(cwd, ['diff-tree', '-r', '--name-only', '--no-renames', '-z', baseTree, tree])).stdout.split('\0').filter(Boolean);
      const selected = new Set(paths);
      if (actual.length !== selected.size || actual.some(file => !selected.has(file))) fail(409, 'Снимок затронул путь вне выбранного набора');
      const file = path.join(temp, 'COMMIT_EDITMSG');
      await fs.promises.writeFile(file, message.trimEnd() + '\n');
      for (const [hook, ...args] of [['pre-commit'], ['prepare-commit-msg', file, 'message'], ['commit-msg', file]]) {
        await git(cwd, ['hook', 'run', '--ignore-missing', hook, '--', ...args], isolated);
      }
      if ((await git(cwd, ['write-tree'], isolated)).stdout.trim() !== tree) fail(409, 'Хук изменил состав коммита. Проверьте снимок заново');
      message = await fs.promises.readFile(file, 'utf8');
      if (!message.trim()) fail(400, 'Нужно сообщение коммита');
    }
    const signing = materialize && (await git(cwd, ['config', '--bool', '--get', 'commit.gpgsign'], { ok: [0,1] })).stdout.trim() === 'true';
    const hash = await out(cwd, ['commit-tree', tree, ...(head ? ['-p', head] : []), ...(signing ? ['-S'] : []), '-m', message]);
    if (!staged) {
      const preserved = { indexFile: path.join(temp, 'preserved') };
      try { await fs.promises.copyFile(index, preserved.indexFile); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
      // Only selected entries change; unselected partial staging and worktree contents remain intact.
      const input = paths.join('\0') + '\0';
      await git(cwd, ['--literal-pathspecs', 'reset', '-q', hash, '--pathspec-from-file=-', '--pathspec-file-nul'], { ...preserved, input });
      await checkOtherEntries(cwd, preserved.indexFile, paths);
      await lock.writeFile(await fs.promises.readFile(preserved.indexFile));
    }
    if (!materialize) await verify();
    if (ref !== await branch()) fail(409, 'Рабочая ветка изменилась');
    const target = ref || 'HEAD';
    const reflog = 'commit: ' + message.split('\n')[0];
    if (materialize) await withLockedRef(cwd, target, reflog, hash, head || zero, async () => {
      const sealed = await out(cwd, ['--no-replace-objects', 'show', '-s', '--format=%T%x00%P', hash]);
      if (sealed !== tree + '\0' + (head || '')) fail(409, 'Дерево или родитель итогового коммита отличаются');
      if (ref !== await branch()) fail(409, 'Рабочая ветка изменилась');
      await verify();
    });
    else await git(cwd, ['update-ref', '-m', reflog, target, hash, head]);
    await lock.close();
    if (!staged) {
      try { await fs.promises.rename(index + '.lock', index); }
      catch (error) {
        await git(cwd, ['update-ref', '-m', 'rollback approved commit: index update failed', ...(head ? [target, head, hash] : ['-d', target, hash])]);
        throw error;
      }
      replaced = true;
    }
    if (materialize) await git(cwd, ['hook', 'run', '--ignore-missing', 'post-commit'], isolated).catch(() => {});
    return hash;
  } finally {
    await lock?.close().catch(() => {});
    if (lock && !replaced) await fs.promises.rm(index + '.lock', { force: true });
    await fs.promises.rm(temp, { recursive: true, force: true });
  }
}

async function commitFiles(cwd, message, paths, exclude = [], { staged = false, onCommit, approved } = {}) {
  if (typeof message !== 'string' || !message.trim()) fail(400, 'нужно сообщение коммита');
  const before = onCommit && await resolveCommit(cwd, 'HEAD');
  const branch = onCommit && await currentBranch(cwd);
  if (approved) {
    if (!paths?.length || paths.some((file) => isService(file, exclude))) fail(409, 'Не подтверждены точные пути коммита');
    const hash = await commitApprovedFiles(cwd, message, paths, approved);
    if (before && branch && onCommit) await onCommit({ before, branch, hash });
    return { hash };
  } else if (staged) {
    // only what is in the index, nothing added here
    const stagedPaths = (await git(cwd, ['diff', '--cached', '--no-renames', '--no-relative', '--name-only', '-z'])).stdout.split('\0').filter(Boolean);
    if (!stagedPaths.length) fail(400, 'нет проиндексированных изменений');
    const blocked = stagedPaths.filter((p) => isService(p, exclude));
    if (blocked.length) fail(409, `Снимите с индекса исключённые файлы: ${blocked.join(', ')}`);
    await git(cwd, ['commit', '-m', message]);
  } else if (paths?.length) {
    const keep = paths.filter((p) => !isService(p, exclude));
    if (!keep.length) fail(400, `выбраны только служебные файлы (git.excludeFromCommit: ${exclude.join(', ')}); harness их не коммитит`);
    const specs = [...keep.map((p) => `:(literal)${p}`), ...excludeSpecs(exclude)];
    await git(cwd, ['add', '-A', '--', ...specs]);
    await git(cwd, ['commit', '-m', message, '--', ...specs]);
  } else if (exclude.length) {
    // commit-all minus service files; the pathspec form also skips service files staged earlier
    const spec = [':/', ...excludeSpecs(exclude)];
    await git(cwd, ['add', '-A', '--', ...spec]);
    await git(cwd, ['commit', '-m', message, '--', ...spec]);
  } else {
    await git(cwd, ['add', '-A']);
    await git(cwd, ['commit', '-m', message]);
  }
  const hash = await out(cwd, ['rev-parse', 'HEAD']);
  if (before && branch && onCommit) await onCommit({ before, branch, hash });
  return { hash };
}

/** → { summary: «Отправлено в origin/x» | «Новая ветка x в origin» | «Уже в origin/x — нечего отправлять», output: raw git }. */
export async function push(cwd, { timeoutSec = 120 } = {}) {
  const up = await git(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { ok: [0, 128] });
  const r = await git(cwd, up.code === 0 ? ['push'] : ['push', '-u', 'origin', 'HEAD'], { timeoutSec });
  const output = `${r.stdout}${r.stderr}`.trim();
  if (up.code !== 0) return { summary: `Новая ветка ${await currentBranch(cwd)} в origin`, output };
  const remote = up.stdout.trim();
  return { summary: /Everything up-to-date/i.test(output) ? `Уже в ${remote} — нечего отправлять` : `Отправлено в ${remote}`, output };
}

/** Push the reviewed commit, even if another local process advances the branch while transport starts. */
export async function pushReviewed(cwd, hash, ref, timeoutSec) {
  if (!ref.startsWith('refs/heads/') || await resolveCommit(cwd, ref) !== hash || await currentBranch(cwd) !== ref.slice(11)) {
    fail(409, 'Ветка изменилась перед отправкой');
  }
  const line = await out(cwd, ['for-each-ref', '--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(push:remotename)%00%(push:remoteref)', ref]);
  const row = line.split('\n').map(l => l.split('\0')).find(fields => fields[0] === ref);
  if (!row) fail(409, 'Не удалось подтвердить ветку отправки');
  const [, upstreamRemote, upstreamRef, pushRemote, pushRef] = row;
  const remote = pushRemote || upstreamRemote || 'origin';
  const destination = pushRef || upstreamRef || ref;
  if (!destination.startsWith('refs/heads/')) fail(409, 'Не удалось подтвердить целевую ветку отправки');
  const result = await git(cwd, ['push', '--', remote, hash + ':' + destination], { timeoutSec });
  const branch = remote + '/' + destination.slice(11);
  if (!upstreamRemote && await resolveCommit(cwd, ref) === hash) {
    await git(cwd, ['branch', '--set-upstream-to=' + branch, '--', ref.slice(11)]);
  }
  const output = (result.stdout + result.stderr).trim();
  return { branch, summary: /\[new branch\]/i.test(output) ? 'Новая ветка ' + destination.slice(11) + ' в ' + remote : 'Отправлено в ' + branch, output };
}

export async function currentBranch(cwd) {
  try {
    const r = await git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'], { ok: [0, 1] });
    return r.stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function isRepo(cwd) {
  try {
    return (await git(cwd, ['rev-parse', '--is-inside-work-tree'], { ok: [0, 128] })).stdout.trim() === 'true';
  } catch {
    return false;
  }
}

/** Clones `url` into dir (which must not exist yet); needs an existing parent. Returns the clone path. */
export async function clone(url, dir, { timeoutSec = 600 } = {}) {
  const src = String(url).trim();
  if (!src || /^-/.test(src)) fail(400, `не похоже на адрес репозитория: ${url}`);
  if (fs.existsSync(dir)) fail(400, `папка уже существует: ${dir}`);
  const parent = path.dirname(dir);
  if (!fs.existsSync(parent)) fail(400, `папка назначения не существует: ${parent}`);
  // `--` so a URL can never be read as an option
  await git(parent, ['clone', '--', src, dir], { timeoutSec });
  return dir;
}

export const refExists = async (cwd, ref) => (await git(cwd, ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { ok: [0, 1, 128] })).code === 0;
export const branchExists = async (cwd, b) => (await git(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${b}`], { ok: [0, 1] })).code === 0;

/** Local comparison only. With auto-fetch use the same tracking ref that seeded new branches. */
export async function startPoint(cwd, b, qualified = false, autoFetch) {
  if (!b) return null;
  if (autoFetchEnabled(autoFetch) && await refExists(cwd, 'refs/remotes/origin/' + b))
    return (qualified ? 'refs/remotes/origin/' : 'origin/') + b;
  if (await branchExists(cwd, b)) return qualified ? `refs/heads/${b}` : b;
  const remote = qualified ? `refs/remotes/origin/${b}` : `origin/${b}`;
  if (await refExists(cwd, remote)) return remote;
  return null;
}

export const autoFetchEnabled = mode => mode === 'create' || mode === 'active';

// Only an explicit Git preference or a user's refresh action reaches this code.
// One advertisement for the selected refs. Never replace FETCH_HEAD, prune or follow tags.
async function originTips(cwd, names, timeout) {
  const refs = [...new Set(names)].map(name => 'refs/heads/' + name);
  for (const ref of refs) {
    if (ref === 'refs/heads/HEAD' || ref.startsWith('refs/heads/-') ||
        (await git(cwd, ['check-ref-format', ref], { ok: [0, 1, 128] })).code) fail(400, 'Недопустимое имя ветки');
  }
  const origin = await git(cwd, ['remote', 'get-url', 'origin'], { ok: [0, 2, 128] });
  const timeoutSec = Math.min(12, Math.max(1, Number(timeout) || 12));
  const advertised = new Map();
  let state = origin.code ? 'local' : 'verified';
  if (!origin.code) {
    try {
      const { stdout } = await git(cwd, ['ls-remote', '--refs', 'origin', ...refs], { timeoutSec });
      for (const line of stdout.trim().split(/\r?\n/)) {
        const [head, ref] = line.split('\t');
        if (refs.includes(ref) && isCommitId(head)) advertised.set(ref, head);
      }
      const changes = [];
      for (const [ref, head] of advertised) {
        const tracking = 'refs/remotes/origin/' + ref.slice(11);
        if (await resolveCommit(cwd, tracking) !== head) changes.push(ref + ':' + tracking);
      }
      if (changes.length) await git(cwd, ['fetch', '--no-tags', '--no-prune', '--no-recurse-submodules',
        '--no-write-fetch-head', '--no-auto-maintenance', '--refmap=', 'origin', ...changes], { timeoutSec });
    } catch (error) {
      // Transport failures are advisory. Never expose a remote URL, token or raw stderr.
      state = error.status === 401 ? 'auth' : 'offline';
    }
  }
  const tips = new Map();
  const checkedAt = Date.now();
  for (const ref of refs) {
    const branch = ref.slice(11);
    const tracking = 'refs/remotes/origin/' + branch;
    const head = await resolveCommit(cwd, tracking);
    const status = state !== 'verified' ? state : !advertised.has(ref) ? 'missing'
      : advertised.get(ref) === head ? 'verified' : 'changed';
    tips.set(branch, { branch, ref: tracking, head, state: status, checkedAt });
  }
  return tips;
}

async function readFreshBase(cwd, name, timeout) {
  const tip = (await originTips(cwd, [name], timeout)).get(name);
  if (tip.state === 'verified') return tip;
  const ref = 'refs/heads/' + name;
  const local = await resolveCommit(cwd, ref);
  if (local && (!tip.head || tip.state === 'local' || await isAncestor(cwd, tip.head, local))) {
    return { ...tip, ref, head: local };
  }
  if (tip.head) return tip;
  fail(409, 'Ветка ' + name + ' недоступна на сервере и локально. Выберите существующую базу или HEAD.');
}

export const freshBase = serialized(readFreshBase);

// An explicit PR selection is not a request to update the default branch. Confirm both
// advertised refs and materialize just that commit, without moving any local branch.
export const pullBase = serialized(async (cwd, { index, branch }, timeoutSec = 12) => {
  const ref = 'refs/heads/' + branch;
  const pull = 'refs/pull/' + index + '/head';
  if (!Number.isSafeInteger(index) || index < 1 || typeof branch !== 'string' || !branch ||
      branch.startsWith('-') || branch.startsWith('refs/') || branch === 'HEAD' ||
      (await git(cwd, ['check-ref-format', ref], { ok: [0, 1, 128] })).code) fail(400, 'Неверный номер PR или имя исходной ветки');
  const { stdout } = await git(cwd, ['ls-remote', '--refs', 'origin', ref, pull], { timeoutSec });
  const heads = new Map(stdout.trim().split(/\r?\n/).map(line => line.split('\t').reverse()));
  const head = heads.get(pull);
  if (!isCommitId(head) || heads.get(ref) !== head) {
    throw Object.assign(new Error('Не удалось подтвердить совпадение исходной ветки и головы PR #' + index),
      { status: 409, code: 'PULL_HEAD_MISMATCH' });
  }
  if (await resolveCommit(cwd, head) !== head) {
    await git(cwd, ['fetch', '--no-tags', '--no-prune', '--no-recurse-submodules', '--no-write-fetch-head',
      '--no-auto-maintenance', '--refmap=', 'origin', head], { timeoutSec });
    if (await resolveCommit(cwd, head) !== head) fail(409, 'Не удалось получить подтверждённый коммит PR #' + index);
  }
  return { state: 'pinned', ref: pull, head };
});

async function currentTracking(cwd, branch) {
  const [upstream] = (await out(cwd, ['for-each-ref', '--format=%(upstream)', 'refs/heads/' + branch])).split('\n');
  return upstream ? (upstream.startsWith('refs/remotes/origin/') ? upstream.slice(20) : null) : branch;
}

async function readBranchFreshness(cwd, { branch, base, timeout }) {
  const head = await resolveCommit(cwd, 'HEAD');
  if (!head || await currentBranch(cwd) !== branch) fail(409, 'Текущая ветка изменилась');
  const tracking = await currentTracking(cwd, branch);
  const tips = await originTips(cwd, [tracking, base].filter(Boolean), timeout);
  for (const tip of tips.values()) {
    if (!tip.head || tip.state === 'missing' || tip.state === 'local') continue;
    const counts = await out(cwd, ['rev-list', '--left-right', '--count', head + '...' + tip.head]);
    [tip.ahead, tip.behind] = counts.split(/\s+/).map(Number);
  }
  if (await currentBranch(cwd) !== branch || await resolveCommit(cwd, 'HEAD') !== head) fail(409, 'Ветка изменилась во время проверки');
  return { branch, head, current: tips.get(tracking) ?? null, base: tips.get(base) ?? null };
}

export const branchFreshness = serialized(readBranchFreshness);

// Seed a separate index from the server so even a new, untracked local file
// is compared by Git using its normal filters, line endings and file modes.
async function compareFiles(cwd, head, target, inspect) {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'harness-compare-'));
  const indexFile = path.join(tmp, 'index');
  try {
    await git(cwd, ['read-tree', target], { indexFile });
    const [local, incoming, remote, delta, flags] = await Promise.all([
      status(cwd),
      git(cwd, ['diff', '--name-only', '--no-renames', '-z', head, target, '--']),
      git(cwd, ['ls-files', '-z'], { indexFile }),
      git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--name-only', '--no-renames', '-z', target, '--'], { indexFile }),
      git(cwd, ['ls-files', '-v', '-z']),
    ]);
    const names = result => result.stdout.split('\0').filter(Boolean);
    const paths = new Set(names(remote));
    const changed = new Set(names(delta));
    const report = { same: [], different: [], localOnly: [], incoming: names(incoming) };
    const removed = new Set(local.files.filter(f => f.y === 'D' || f.x === 'D').map(f => f.path));
    for (const f of local.files) if (f.x === '?') removed.delete(f.path);
    for (const f of local.files) {
      if (paths.has(f.path)) report[changed.has(f.path) ? 'different' : 'same'].push(f.path);
      else report[removed.has(f.path) ? 'same' : 'localOnly'].push(f.path);
    }
    const same = new Set(report.same);
    report.canAlign = local.files.length > 0 && !local.files.some(f => f.staged || f.status === 'U') &&
      names(flags).every(row => row.startsWith('H ')) && report.incoming.every(p => same.has(p));
    return await inspect(report, indexFile);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
}

export const compareCheckout = serialized(async (cwd, options) => {
  const data = await readBranchFreshness(cwd, options);
  if (data.current?.state !== 'verified') return data;
  const report = await compareFiles(cwd, data.head, data.current.head, result => result);
  if (await currentBranch(cwd) !== options.branch || await resolveCommit(cwd, 'HEAD') !== data.head)
    fail(409, 'Ветка изменилась во время сравнения.');
  return { ...data, ...report };
});

// Only for files already in place. Never overwrite, stash or remove a working file.
async function alignDelivered(cwd, branch, head, target, ensureIdle) {
  const index = await out(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  const ref = 'refs/heads/' + branch;
  let lock, replaced = false;
  try {
    try { lock = await fs.promises.open(index + '.lock', 'wx'); }
    catch (e) { if (e.code === 'EEXIST') fail(409, 'Индекс Git занят'); throw e; }
    await withLockedRef(cwd, ref, 'fast-forward: already delivered files', target, head, async () => {
      await compareFiles(cwd, head, target, async (report, indexFile) => {
        if (!report.canAlign || await currentBranch(cwd) !== branch ||
            (await git(cwd, ['diff', '--cached', '--quiet', head, '--'], { ok: [0, 1] })).code)
          fail(409, 'Файлы или индекс изменились. Сравните с сервером ещё раз.');
        await lock.writeFile(await fs.promises.readFile(indexFile));
      });
      await assertPortIdle(cwd);
      ensureIdle();
    });
    try {
      await lock.close();
      await fs.promises.rename(index + '.lock', index);
      replaced = true;
    } catch (error) {
      await git(cwd, ['update-ref', '-m', 'rollback fast-forward: index update failed', ref, head, target]);
      throw error;
    }
    return { branch, head: target };
  } finally {
    await lock?.close().catch(() => {});
    if (lock && !replaced) await fs.promises.rm(index + '.lock', { force: true });
  }
}

export const fastForward = serialized(async (cwd, { branch, head, target, timeout, alignOnly }, ensureIdle) => {
  ensureIdle();
  if (!isCommitId(head) || !isCommitId(target) || head === target || await currentBranch(cwd) !== branch ||
      await resolveCommit(cwd, 'HEAD') !== head) fail(409, 'Текущая ветка изменилась. Проверьте её ещё раз.');
  const tracking = await currentTracking(cwd, branch);
  if (!tracking || tracking !== branch) fail(409, 'Обновление доступно только из одноимённой ветки origin.');
  const tip = await readFreshBase(cwd, tracking, timeout);
  if (tip.state !== 'verified' || tip.head !== target || !await isAncestor(cwd, head, target))
    fail(409, 'Ветка на сервере изменилась или недоступна. Проверьте её ещё раз.');
  await assertPortIdle(cwd);
  if (alignOnly) return alignDelivered(cwd, branch, head, target, ensureIdle);
  const current = await status(cwd);
  if (current.files.length || current.branch !== branch || await resolveCommit(cwd, 'HEAD') !== head)
    fail(409, 'Для обновления нужна та же ветка без локальных изменений.');
  ensureIdle();
  await git(cwd, ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', target]);
  return { branch, head: await resolveCommit(cwd, 'HEAD') };
});

export function sanitizeBranch(name) {
  return String(name)
    .replace(/[^A-Za-z0-9._/-]/g, '-')
    .replace(/\/{2,}/g, '/')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-./]+|[-./]+$/g, '')
    .replace(/\.lock$/i, '-lock') || 'branch';
}

/** `base` if free (or equal to `own`), else base-2, base-3, ... */
export async function uniqueBranch(cwd, base, own = null) {
  if (base === own) return base;
  let b = base;
  for (let n = 2; await branchExists(cwd, b); n++) b = `${base}-${n}`;
  return b;
}

// A listed linked checkout must have its own marker. Never walk up to a parent repository.
async function matchesLinkedTree(wt, owner) {
  const { realpath, stat, open } = fs.promises;
  async function gitText(file) {
    if (!(await stat(file)).isFile()) return '';
    const handle = await open(file, 'r');
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(4097));
      return bytesRead <= 4096 ? buffer.toString('utf8', 0, bytesRead).trim() : '';
    } finally { await handle.close(); }
  }
  try {
    const root = await realpath(wt.path);
    if (!samePath(root, wt.path)) return false;
    const marker = path.join(root, '.git');
    const pointer = /^gitdir: (.+)$/u.exec(await gitText(marker));
    if (!pointer) return false;
    const dir = await realpath(path.resolve(root, pointer[1]));
    const common = await gitText(path.join(dir, 'commondir'));
    const backlink = await gitText(path.join(dir, 'gitdir'));
    if (!common || !backlink || !samePath(await realpath(path.resolve(dir, common)), owner.commonDir) ||
        !samePath(await realpath(path.resolve(dir, backlink)), await realpath(marker))) return false;
    const head = await gitText(path.join(dir, 'HEAD'));
    return (head.startsWith('ref: refs/') || isCommitId(head)) &&
      (/^ref: refs\/heads\/(.+)$/u.exec(head)?.[1] ?? null) === wt.branch;
  } catch { return false; }
}

export async function worktrees(cwd) {
  const { stdout } = await git(cwd, ['worktree', 'list', '--porcelain']);
  const owner = localWorktree(cwd);
  return Promise.all(stdout.split(/\r?\n\r?\n/).filter((b) => b.trim()).map(async (block, i) => {
    const wt = { path: '', branch: null, head: '', main: i === 0 };
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) wt.path = path.resolve(line.slice(9));
      else if (line.startsWith('HEAD ')) wt.head = line.slice(5);
      else if (line.startsWith('branch ')) wt.branch = line.slice(7).replace(/^refs\/heads\//, '');
      else if (line === 'prunable' || line.startsWith('prunable ')) wt.available = false;
      else if (line === 'locked' || line.startsWith('locked ')) wt.locked = true;
    }
    // Git prints a null OID both before the first commit and for a missing linked HEAD.
    if (!isCommitId(wt.head)) wt.head = '';
    if (!wt.head && !wt.branch) wt.available = false;
    // A replaced .git file can still be listed without "prunable". Never probe that checkout with Git.
    if (!wt.main && wt.available !== false) {
      if (!owner || !await readSlot(() => matchesLinkedTree(wt, owner))) wt.available = false;
    }
    if (wt.available === false) wt.head = '';
    wt.detached = !!wt.head && !wt.branch;
    return wt;
  }));
}

// Read worktree identity without paying for a Git executable or a worktree list.
export function localWorktree(cwd) {
  function gitText(file) {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return '';
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(4097);
      const n = fs.readSync(fd, buf);
      return n <= 4096 ? buf.toString('utf8', 0, n).trim() : '';
    } finally { fs.closeSync(fd); }
  }
  try {
    let root = fs.realpathSync.native(cwd);
    for (;;) {
      const marker = path.join(root, '.git');
      const stat = fs.statSync(marker, { throwIfNoEntry: false });
      if (stat) {
        const pointer = stat.isFile() && /^gitdir: (.+)$/u.exec(gitText(marker));
        if (!stat.isDirectory() && !pointer) return null;
        const gitDir = fs.realpathSync.native(pointer ? path.resolve(root, pointer[1]) : marker);
        const commonFile = path.join(gitDir, 'commondir');
        const linked = fs.existsSync(commonFile);
        const common = linked ? gitText(commonFile) : null;
        const backlink = linked ? gitText(path.join(gitDir, 'gitdir')) : null;
        if (linked && (!common || !backlink || !samePath(fs.realpathSync.native(path.resolve(gitDir, backlink)),
          fs.realpathSync.native(marker)))) return null;
        const commonDir = linked ? fs.realpathSync.native(path.resolve(gitDir, common)) : gitDir;
        const head = gitText(path.join(gitDir, 'HEAD'));
        if (!head.startsWith('ref: refs/') && !isCommitId(head)) return null;
        if (!fs.statSync(path.join(commonDir, 'objects'), { throwIfNoEntry: false })?.isDirectory()) return null;
        return { root, commonDir, linked, branch: /^ref: refs\/heads\/(.+)$/u.exec(head)?.[1] ?? null };
      }
      const parent = path.dirname(root);
      if (parent === root) return null;
      root = parent;
    }
  } catch {
    return null;
  }
}


/**
 * Local branches + origin/* branches without a local twin (name without "origin/", remote: true), newest first.
 * `worktree` = path of the worktree that has the branch checked out (this one included), else null.
 */
export async function branches(cwd, { allRemotes = false } = {}) {
  const current = await currentBranch(cwd);
  const checkedOut = new Map((await worktrees(cwd)).filter((w) => w.branch && w.available !== false).map((w) => [w.branch, w.path]));
  const { stdout } = await git(cwd, ['for-each-ref', '--format=%(refname)%09%(upstream:short)%09%(committerdate:unix)', 'refs/heads', allRemotes ? 'refs/remotes' : 'refs/remotes/origin']);
  const local = [];
  const remote = [];
  for (const line of stdout.split('\n').filter(Boolean)) {
    const [ref, upstream, at] = line.split('\t');
    const lastCommitAt = Number(at) * 1000 || 0;
    if (ref.startsWith('refs/heads/')) {
      const name = ref.slice('refs/heads/'.length);
      local.push({ name, remote: false, current: name === current, upstream: upstream || null, lastCommitAt, worktree: checkedOut.get(name) ?? null });
    } else {
      const full = ref.slice('refs/remotes/'.length);
      const name = allRemotes ? full : full.slice('origin/'.length);
      if (!full.endsWith('/HEAD')) remote.push({ name, remote: true, current: false, upstream: full, lastCommitAt, worktree: null });
    }
  }
  const names = new Set(local.map((b) => b.name));
  const byDate = (a, b) => b.lastCommitAt - a.lastCommitAt || a.name.localeCompare(b.name);
  return { current, branches: [...local.sort(byDate), ...remote.filter((b) => allRemotes || !names.has(b.name)).sort(byDate)] };
}

const defaultRefs = ['for-each-ref', '--format=%(refname)%09%(symref)', 'refs/heads', 'refs/remotes'];

function defaultFromRefs(stdout) {
  const refs = new Map(stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => line.split('\t')));
  const heads = [...refs.keys()].filter((ref) => ref.startsWith('refs/heads/')).map((ref) => ref.slice('refs/heads/'.length));
  const defaults = [...refs].filter(([ref, target]) => /^refs\/remotes\/.+\/HEAD$/u.test(ref) && refs.has(target));
  const remote = defaults.find(([ref]) => ref === 'refs/remotes/origin/HEAD') ?? (defaults.length === 1 ? defaults[0] : null);
  if (remote) {
    const ref = remote[1].slice('refs/remotes/'.length);
    return { branch: ref.startsWith('origin/') ? ref.slice('origin/'.length) : ref, source: 'remote' };
  }
  return heads.length === 1 ? { branch: heads[0], source: 'local' } : null;
}

/** Git only stores a default reliably in a remote HEAD, or in the symbolic HEAD of an unborn repo. */
export async function defaultBranch(cwd) {
  const { stdout } = await git(cwd, defaultRefs);
  if (stdout.trim()) return defaultFromRefs(stdout);
  const branch = await currentBranch(cwd);
  return branch ? { branch, source: 'local' } : null;
}

export function defaultBranchSync(cwd) {
  const opts = spawnOptions({ cwd, encoding: 'utf8', env: gitEnv(), timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const refs = execFileSync('git', defaultRefs, opts);
    if (refs.trim()) return defaultFromRefs(refs);
    const branch = execFileSync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], opts).trim();
    return branch ? { branch, source: 'local' } : null;
  } catch { return null; }
}

/**
 * Switches cwd to `branch`: create -> `git switch -c <branch> <from|HEAD>`; existing local -> `git switch`;
 * only on origin -> `git switch --track origin/<branch>`. 409 if another worktree has it checked out.
 */
async function checkoutBranch(cwd, { branch, create = false, from = null }) {
  const name = String(branch || '').replace(/^origin\//, '');
  if (!name) fail(400, 'нужна ветка');
  if ((await git(cwd, ['check-ref-format', '--branch', name], { ok: [0, 1, 128] })).code) fail(400, `недопустимое имя ветки: ${name}`);
  const here = (await out(cwd, ['rev-parse', '--show-toplevel'])).replace(/\//g, path.sep);
  const elsewhere = (await worktrees(cwd)).find((w) => w.branch === name && !samePath(w.path, here));
  if (elsewhere) fail(409, `${name} уже выбрана в другом рабочем дереве: ${elsewhere.path}`);
  if (create) await git(cwd, ['switch', '-c', name, from || 'HEAD']);
  else if (await branchExists(cwd, name)) await git(cwd, ['switch', name]);
  else if (await refExists(cwd, `origin/${name}`)) await git(cwd, ['switch', '--track', `origin/${name}`]);
  else fail(404, `ветка ${name} не найдена (ни локально, ни в origin)`);
  return { branch: name };
}

/** Default worktree root: <repoParent>/<repoName>-worktrees (short paths: Windows MAX_PATH is 260). */
export const worktreeRootFor = (mainRepo, worktreeRoot) => (worktreeRoot
  ? path.resolve(mainRepo, expandHome(worktreeRoot))
  : path.join(path.dirname(mainRepo), `${path.basename(mainRepo)}-worktrees`));

/**
 * Creates a worktree for `branch` in <worktreeRoot>/<dirName> (dirName defaults to the branch's last segment).
 * Existing branch: its existing worktree is reused, else it is checked out; new branch: created from `start`.
 */
async function createWorktree(cwd, { branch, start = null, startRef = '', projectBase, worktreeRoot = null, dirName = null, requireNew = false, autoFetch, networkTimeoutSec }) {
  const list = await worktrees(cwd);
  const existing = list.find((w) => w.branch === branch);
  if (existing) {
    if (existing.available === false) fail(409, 'Рабочее дерево ветки недоступно');
    if (requireNew) fail(409, 'Ветка уже закреплена за другим рабочим деревом');
    return existing;
  }
  const main = list[0].path;
  const root = worktreeRootFor(main, worktreeRoot);
  const base = path.join(root, String(dirName || branch.split('/').pop()).replace(/[^\w.-]+/g, '-'));
  let dir = base;
  for (let n = 2; fs.existsSync(dir); n++) dir = `${base}-${n}`;
  fs.mkdirSync(root, { recursive: true });
  const taken = !requireNew && await branchExists(main, branch);
  let from = start;
  let originRef = startRef;
  let originCommit = null;
  let freshness;
  if (!taken && projectBase !== undefined) {
    const ref = start ?? projectBase;
    if (ref === 'HEAD') {
      const { stdout } = await git(cwd, ['symbolic-ref', '--quiet', 'HEAD'], { ok: [0, 1] });
      from = stdout.trim() || 'HEAD';
    } else if (autoFetchEnabled(autoFetch) && !ref.startsWith('refs/') && !/^[a-f0-9]{7,64}$/i.test(ref)) {
      freshness = await readFreshBase(cwd, ref.replace(/^origin\//, ''), networkTimeoutSec);
      from = freshness.head;
    } else {
      from = await startPoint(cwd, ref, true) ?? ref;
    }
  }
  if (!taken && projectBase === undefined) {
    if (!start) {
      const { stdout } = await git(cwd, ['symbolic-ref', '--quiet', 'HEAD'], { ok: [0, 1] });
      originRef = stdout.trim();
    }
    originCommit = await resolveCommit(cwd, start || originRef || 'HEAD');
    from = originCommit ?? start;
  }
  const args = taken
    ? ['worktree', 'add', '--', dir, branch]
    : ['worktree', 'add', '-b', branch, '--', dir, ...(from ? [from] : [])];
  await git(cwd, args);
  const head = await out(dir, ['rev-parse', 'HEAD']).catch(() => '');
  const createdFrom = projectBase !== undefined
    ? head && { ref: taken ? 'refs/heads/' + branch : freshness?.ref ?? from, commit: head }
    : (originCommit || head) && { ref: originCommit ? originRef : '', commit: originCommit || head };
  return { path: dir, branch, head, main: false, ...(createdFrom ? { createdFrom } : {}), ...(freshness && { freshness }) };
}

/**
 * Removes a folder even while an antivirus/indexer holds files in it: rename to <dir>.stale-<ts> first (that works on
 * Windows), then delete with retries. Leftovers are swept on the next start (sweepStale).
 */
export async function removeDir(dir) {
  if (!fs.existsSync(dir)) return true;
  let target = dir;
  try {
    target = `${dir}.stale-${Date.now()}`;
    fs.renameSync(dir, target);
  } catch {
    target = dir;
  }
  try {
    await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    return true;
  } catch {
    return false;
  }
}

/** Best-effort removal of <parent>/*.stale-<ts> folders left by removeDir. */
export async function sweepStale(parent) {
  let names = [];
  try { names = fs.readdirSync(parent); } catch { return; }
  await Promise.all(names.filter((n) => /\.stale-\d+$/.test(n))
    .map((n) => fs.promises.rm(path.join(parent, n), { recursive: true, force: true, maxRetries: 3 }).catch(() => {})));
}

/**
 * `worktree remove --force`, then whatever is left of the folder, then `prune --expire now`. A worktree git refused to
 * remove (locked, ...) is left as is: its folder is never deleted behind git's back.
 */
async function dropWorktree(cwd, wtPath, { force = false } = {}) {
  const dir = path.resolve(wtPath);
  const target = (await worktrees(cwd)).find((wt) => samePath(wt.path, dir));
  if (!target || target.main || target.available === false) fail(409, 'Удаление доступно только для зарегистрированного дополнительного рабочего дерева.');
  const r = await git(cwd, ['worktree', 'remove', ...(force ? ['--force'] : []), dir], { ok: [0, 1, 128, 255] });
  if (r.code) {
    fail(400, `git не удалил рабочее дерево ${dir}: ${(r.stderr || r.stdout).trim()}`);
  }
  // git unregistered it but may have left files (Windows: a file held open by another process)
  const gone = await removeDir(dir);
  await git(cwd, ['worktree', 'prune', '--expire', 'now'], { ok: [0, 128] });
  if (!gone) fail(400, `рабочее дерево снято с учёта git, но папку ${dir} удалить не удалось (файлы заняты другим процессом?)`);
}

/** project + repository = the last two path segments of the origin URL (ssh://, https://, scp-like), without .git. */
export function parseRemote(url) {
  const p = String(url).trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '') // scheme://user@host:port
    .replace(/^[^@/\\]+@[^:/]+:/, '') // git@host:
    .replace(/\.git\/?$/i, '')
    .replace(/\/+$/, '');
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length ? { project: parts.length > 1 ? parts.at(-2) : null, repository: parts.at(-1) } : null;
}

// A local clone can point at another worktree. Its directory names are not
// project and repository keys on the code host.
export function hostedRemote(url) {
  const origin = url.trim();
  if (path.win32.isAbsolute(origin)) return null;
  return /^(?!file:)[a-z][a-z0-9+.-]*:\/\/[^/]+\/|^[^@/\\]+@[^:/\\]+:/i.test(origin) ? parseRemote(origin) : null;
}

/** { project, repository, repo } of cwd's origin; only local callers need the folder fallback. */
export async function remoteInfo(cwd, { hostedOnly = false } = {}) {
  const r = await git(cwd, ['remote', 'get-url', 'origin'], { ok: [0, 2, 128] });
  const parsed = r.code ? null : hostedOnly ? hostedRemote(r.stdout) : parseRemote(r.stdout);
  if (hostedOnly && !parsed) return null;
  const repository = parsed?.repository || path.basename(await out(cwd, ['rev-parse', '--show-toplevel']));
  const project = parsed?.project ?? null;
  return { project, repository, repo: project ? `${project}/${repository}` : repository };
}

export const repoName = async (cwd) => (await remoteInfo(cwd)).repo;

/** release/1.54.0 -> rel154; anything else -> a branch-safe slug of the target. */
export function targetSlug(target) {
  const m = String(target).match(/^release\/(\d+)\.(\d+)/);
  return m ? `rel${m[1]}${m[2]}` : sanitizeBranch(target).replace(/\//g, '-');
}

export async function revList(cwd, range) {
  const r = await git(cwd, ['rev-list', '--reverse', range], { ok: [0, 128] });
  return r.code ? null : r.stdout.split('\n').filter(Boolean);
}

export const isCommitId = (value) => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) && !/^0+$/.test(value);

export async function resolveCommit(cwd, ref) {
  const r = await git(cwd, ['rev-parse', '--verify', '-q', '--end-of-options', `${ref}^{commit}`], { ok: [0, 1, 128] });
  return r.code === 0 ? r.stdout.trim() : null;
}

export async function commitParents(cwd, sha) {
  if (!isCommitId(sha) || await resolveCommit(cwd, sha) !== sha) fail(409, `Коммит недоступен: ${sha}`);
  const raw = await out(cwd, ['cat-file', 'commit', sha]);
  return raw.split('\n\n', 1)[0].split('\n').filter((line) => line.startsWith('parent ')).map((line) => line.slice(7));
}

export async function isAncestor(cwd, ancestor, head) {
  return (await git(cwd, ['merge-base', '--is-ancestor', ancestor, head], { ok: [0, 1] })).code === 0;
}

export async function portTarget(cwd, target, timeoutSec) {
  const localRef = `refs/heads/${target}`;
  if ((await git(cwd, ['check-ref-format', localRef], { ok: [0, 1] })).code) fail(400, `Недопустимая ветка: ${target}`);
  const remoteRef = `refs/remotes/origin/${target}`;
  const local = await resolveCommit(cwd, localRef);
  const origin = await git(cwd, ['remote', 'get-url', 'origin'], { ok: [0, 2, 128] });
  if (origin.code !== 0) return { ref: localRef, head: local };
  const advertised = await git(cwd, ['ls-remote', '--exit-code', '--refs', 'origin', localRef], { ok: [0, 2], timeoutSec });
  if (advertised.code === 2) {
    if (await resolveCommit(cwd, remoteRef)) fail(409, `Ветка origin/${target} удалена на сервере`);
    return { ref: localRef, head: local };
  }
  const expected = advertised.stdout.trim().split('\t')[0];
  if (!isCommitId(expected)) fail(409, `Не подтверждён HEAD origin/${target}`);
  if (await resolveCommit(cwd, remoteRef) !== expected) {
    await git(cwd, ['fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', 'origin', `${localRef}:${remoteRef}`], { timeoutSec });
  }
  const head = await resolveCommit(cwd, remoteRef);
  if (head !== expected) fail(409, `Ветка origin/${target} изменилась во время загрузки. Повторите перенос.`);
  if (local && !await isAncestor(cwd, local, head)) fail(409, `Локальная ${target} содержит коммиты вне origin/${target}. Сверьте целевую ветку.`);
  return { ref: remoteRef, head };
}

export const commitTree = (cwd, sha) => out(cwd, ['rev-parse', '--verify', `${sha}^{tree}`]);
export const commitMessage = (cwd, sha) => out(cwd, ['show', '-s', '--format=%B', sha]);

export async function previewPortPick(cwd, head, source) {
  const [parent] = await commitParents(cwd, source);
  const merge = await git(cwd, ['merge-tree', '--write-tree', '--no-messages', `--merge-base=${parent}`, head, source], { ok: [0, 1] });
  return merge.code === 0 ? merge.stdout.trim() : null;
}

export async function portIndex(cwd) {
  const records = (await git(cwd, ['ls-files', '--stage', '-z'])).stdout.split('\0').filter(Boolean);
  const conflicts = new Set(records.filter((line) => !line.slice(0, line.indexOf('\t')).endsWith(' 0')).map((line) => line.slice(line.indexOf('\t') + 1)));
  const contents = records.filter((line) => !conflicts.has(line.slice(line.indexOf('\t') + 1)));
  const digest = (lines) => createHash('sha256').update(lines.join('\0')).digest('hex');
  return { conflicts: [...conflicts], digest: (excluded) => digest(contents.filter((line) => !excluded.includes(line.slice(line.indexOf('\t') + 1)))) };
}

export async function assertPortIdle(cwd) {
  const paths = ['CHERRY_PICK_HEAD', 'MERGE_HEAD', 'REVERT_HEAD', 'sequencer', 'rebase-merge', 'rebase-apply'];
  const states = (await git(cwd, ['rev-parse', '--path-format=absolute', ...paths.flatMap((name) => ['--git-path', name])])).stdout.trim().split(/\r?\n/);
  if (states.some((entry) => fs.existsSync(entry))) fail(409, `В ${cwd} уже выполняется операция Git.`);
}

export async function stagedPortTree(cwd) {
  if ((await git(cwd, ['diff', '--quiet', '--ignore-submodules=none', '--'], { ok: [0, 1] })).code ||
    (await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])).stdout) {
    fail(409, `В ${cwd} остались изменения вне индекса.`);
  }
  return out(cwd, ['write-tree']);
}

export const portPick = serialized(async (cwd, source, head) => {
  await assertPortIdle(cwd);
  if (await resolveCommit(cwd, 'HEAD') !== head || (await git(cwd, ['status', '--porcelain=v1', '-z'])).stdout) {
    fail(409, `Рабочее дерево ${cwd} изменилось перед cherry-pick.`);
  }
  const r = await git(cwd, ['-c', 'rerere.enabled=false', '-c', 'commit.gpgSign=false', 'cherry-pick', '-x', source], { ok: [0, 1] });
  if (r.code && await resolveCommit(cwd, 'CHERRY_PICK_HEAD') !== source) {
    fail(409, `cherry-pick ${source}: ${(r.stderr || r.stdout).trim()}`);
  }
});

export const continuePortPick = serialized(async (cwd, { head, source, expectedTree, message }) => {
  if (await resolveCommit(cwd, 'HEAD') !== head || await resolveCommit(cwd, 'CHERRY_PICK_HEAD') !== source ||
    await stagedPortTree(cwd) !== expectedTree) fail(409, `Рабочее дерево ${cwd} изменилось перед фиксацией разрешения.`);
  await git(cwd, ['-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', message]);
});

export const addPortWorktree = serialized(async (repo, { cwd, branch, base }) => {
  if (!isCommitId(base) || fs.existsSync(cwd) || await branchExists(repo, branch)) fail(409, 'Папка или ветка переноса уже занята');
  fs.mkdirSync(path.dirname(cwd), { recursive: true });
  await git(repo, ['worktree', 'add', '-b', branch, '--', cwd, base]);
});

export const changeIndex = serialized(async (cwd, files, stage, materialize, verify, head, branch, recorded) => {
  const index = await out(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'harness-stage-'));
  const indexFile = path.join(temp, 'index');
  let lock, replaced = false;
  try {
    try { lock = await fs.promises.open(index + '.lock', 'wx'); }
    catch (e) { if (e.code === 'EEXIST') fail(409, 'Индекс Git занят'); throw e; }
    try { await fs.promises.copyFile(index, indexFile); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    const entries = await materialize();
    const format = await out(cwd, ['rev-parse', '--show-object-format']);
    const zero = '0'.repeat(format === 'sha256' ? 64 : 40);
    if (stage || !head) {
      if (!stage) for (const f of files) entries.set(f.path, null);
      await writeSelectedEntries(cwd, indexFile, entries, zero);
    } else await git(cwd, ['--literal-pathspecs', 'reset', '-q', head, '--pathspec-from-file=-', '--pathspec-file-nul'],
      { indexFile, input: files.map(f => f.path + '\0').join('') });
    await checkOtherEntries(cwd, indexFile, files.map(f => f.path));
    await lock.writeFile(await fs.promises.readFile(indexFile));
    await lock.close();
    await withLockedRef(cwd, branch || 'HEAD', 'stage selected files', null, head || zero, async () => {
      if (branch !== (await git(cwd, ['symbolic-ref', '-q', 'HEAD'], { ok: [0, 1] })).stdout.trim()) fail(409, 'Рабочая ветка изменилась');
      verify();
      fs.renameSync(index + '.lock', index);
      replaced = true;
      recorded(entries);
    });
  } finally {
    await lock?.close().catch(() => {});
    if (lock && !replaced) await fs.promises.rm(index + '.lock', { force: true });
    await fs.promises.rm(temp, { recursive: true, force: true });
  }
});
export const stage = serialized(stageFiles);
export const unstage = serialized(unstageFiles);
export const commit = serialized(commitFiles);
export const discard = serialized(discardFiles);
export const checkout = serialized(checkoutBranch);
export const addWorktree = serialized(createWorktree);

export const addDetachedWorktree = serialized(async (repo, { cwd, base }) => {
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(base)) fail(400, 'Для интеграции нужен точный коммит');
  if (fs.existsSync(cwd)) fail(409, 'Папка интеграции уже существует; проверьте предыдущий результат');
  fs.mkdirSync(path.dirname(cwd), { recursive: true });
  await git(repo, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', '--', cwd, base]);
  return cwd;
});
export const removeWorktree = serialized(dropWorktree);

/** Bulk cleanup revalidates under the repository mutation lock and only delegates deletion to Git. */
export const removeCheckedWorktree = serialized(async (cwd, dir, verify) => {
  if (!(await verify())) return false;
  await git(cwd, ['worktree', 'remove', '--', dir]);
  if (fs.existsSync(dir)) fail(409, 'Git снял дерево с учёта. Папка осталась на диске');
  return true;
});
