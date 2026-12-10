// git CLI wrappers (execFile, never a shell). Errors become { status: 400 } with git's stderr as message.
import { samePath } from './workspace-paths.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { expandHome } from './config.js';
import { killTree, spawnOptions } from './runner.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

// Git locks each command separately. Keep the harness's add/commit, worktree and index operations in order,
// including callers using a linked worktree or a subdirectory of the same repository.
const mutations = new Map();
function serialized(operation) {
  return async (cwd, ...args) => {
    const dir = await out(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const canonical = await fs.promises.realpath(dir);
    const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    const previous = mutations.get(key) ?? Promise.resolve();
    const result = previous.then(() => operation(cwd, ...args));
    const settled = result.then(() => {}, () => {});
    mutations.set(key, settled);
    try { return await result; }
    finally { if (mutations.get(key) === settled) mutations.delete(key); }
  };
}

// never a prompt nobody can answer: no terminal/GUI credential prompts, ssh in batch mode
const gitEnv = () => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0', // reads (status, diff, ...) never refresh/rewrite the index: its mtime is not activity
  GCM_INTERACTIVE: 'never',
  GIT_ASKPASS: '',
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o ConnectTimeout=15',
});
const AUTH_RE = /could not read (Username|Password)|terminal prompts disabled|Authentication failed|Permission denied \(publickey|Access denied|HTTP Basic|returned error: 40[13]|Host key verification failed/i;

/** timeoutSec: network operations (push/fetch/...) are killed (whole tree) after it, with a clear message. */
export function git(cwd, args, { ok = [0], timeoutSec = 0, indexFile } = {}) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !fs.existsSync(cwd)) fail(400, `cwd должен быть существующей абсолютной папкой: ${cwd}`);
  if (timeoutSec > 0) return gitNetwork(cwd, args, ok, timeoutSec);
  return new Promise((resolve, reject) => {
    const env = gitEnv();
    if (indexFile) env.GIT_INDEX_FILE = indexFile;
    execFile('git', args, spawnOptions({ cwd, maxBuffer: 64 * 1024 * 1024, env }), (err, stdout, stderr) => {
      const code = err ? err.code : 0;
      if (err && typeof code !== 'number') return reject(Object.assign(new Error(`ошибка запуска git: ${err.message}`), { status: 500 }));
      if (!ok.includes(code)) return reject(Object.assign(new Error((stderr || stdout || err.message).trim()), { status: 400 }));
      resolve({ code, stdout, stderr });
    });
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
      if (error) return reject(Object.assign(new Error(`ошибка запуска git: ${error.message}`), { status: 500 }));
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
  if (x === 'A') return 'A';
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
    if (x === 'R' || x === 'C') i++; // -z puts the original path of a rename in the next field
    const file = p.slice(3);
    // staged: the index side changed (git add was done for it)
    res.files.push({ path: file, x, y, status: fileStatus(x, y), staged: x !== ' ' && x !== '?', ...(isService(file, exclude) ? { service: true } : {}) });
  }
  return res;
}

const hasHead = async (cwd) => (await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], { ok: [0, 1, 128] })).code === 0;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const UNTRACKED_MAX = { files: 200, bytes: 1024 * 1024 };

/**
 * Lines added/removed per file of a status (worktree + index vs HEAD: one `git diff --numstat`; an untracked file
 * counts its lines as added — at most 200 files of ≤ 1 MB, binary = null) → files with added/removed + totals.
 */
export async function lineStats(cwd, st) {
  const base = (await hasHead(cwd)) ? 'HEAD' : EMPTY_TREE;
  const { stdout } = await git(cwd, ['diff', base, '--numstat', '-z']);
  const counts = new Map();
  const parts = stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const m = parts[i].match(/^(-|\d+)\t(-|\d+)\t(.*)$/s);
    if (!m) continue;
    let file = m[3];
    if (!file) { file = parts[i + 2]; i += 2; } // a rename: "\0old\0new"
    counts.set(file, m[1] === '-' ? { added: null, removed: null } : { added: Number(m[1]), removed: Number(m[2]) });
  }
  let budget = UNTRACKED_MAX.files;
  const files = st.files.map((f) => {
    if (f.x !== '?') return { ...f, ...(counts.get(f.path) ?? { added: 0, removed: 0 }) };
    if (budget-- <= 0) return { ...f, added: null, removed: 0 };
    try {
      const abs = path.join(cwd, f.path);
      if (fs.statSync(abs).size > UNTRACKED_MAX.bytes) return { ...f, added: null, removed: 0 };
      const buf = fs.readFileSync(abs);
      if (buf.includes(0)) return { ...f, added: null, removed: 0 };
      const text = buf.toString('utf8');
      return { ...f, added: text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0, removed: 0 };
    } catch {
      return { ...f, added: null, removed: 0 };
    }
  });
  const totals = { added: 0, removed: 0 };
  for (const f of files.filter((x) => !x.service)) {
    totals.added += f.added || 0;
    totals.removed += f.removed || 0;
  }
  return { files, totals };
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

/**
 * Throws away the changes of paths: tracked → back to HEAD (index and worktree), added → out of the index and
 * deleted, untracked → deleted. `files` = the current status files (decides which is which); `remove(path)` deletes one
 * file (the caller guards it inside cwd).
 */
async function discardFiles(cwd, paths, files, remove, checkWriter) {
  const current = await status(cwd);
  const byPath = new Map(current.files.map((f) => [f.path, f]));
  const confirmed = new Map(files.map((f) => [f.path, f]));
  for (const p of paths) {
    const now = byPath.get(p);
    const before = confirmed.get(p);
    if (now?.x !== before?.x || now?.y !== before?.y) fail(409, 'Состояние файлов изменилось. Обновите список перед отменой.');
  }
  checkWriter?.();
  const tracked = [];
  for (const p of paths) {
    const f = byPath.get(p);
    if (!f) continue;
    if (f.x === '?') remove(p);
    else if (f.x === 'A') {
      await git(cwd, ['rm', '--cached', '-q', '--', p]);
      remove(p);
    } else tracked.push(p);
  }
  // «Отменить все»: hundreds of paths would pass Windows' 32K command line, so in batches
  for (let i = 0; i < tracked.length; i += 100) await git(cwd, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...tracked.slice(i, i + 100)]);
}

/** A commit's own changes (its first parent's view for a merge), as the diff of a working tree: { diff }. */
export async function commitDiff(cwd, rev, file) {
  const r = await git(cwd, ['show', '--format=', '--no-color', '--first-parent', '-m', rev, ...(file ? ['--', ':(literal)' + file] : [])], { ok: [0, 128] });
  if (r.code) throw Object.assign(new Error(`нет такого коммита: ${rev}`), { status: 404 });
  return { diff: r.stdout };
}

export async function stagedDiff(cwd, file) {
  const spec = file ? ['--', ':(literal)' + file] : ['--'];
  return { diff: (await git(cwd, ['diff', '--cached', ...spec])).stdout };
}

export async function branchDiff(cwd, base, file) {
  const spec = file ? ['--', ':(literal)' + file] : ['--'];
  let baseRef = 'refs/heads/' + base;
  if (!await refExists(cwd, baseRef)) baseRef = 'refs/remotes/origin/' + base;
  const mergeBase = await git(cwd, ['merge-base', 'HEAD', baseRef], { ok: [0, 1, 128] });
  if (mergeBase.code) fail(404, 'Не удалось определить общую историю с базовой веткой ' + base);
  return { base, diff: (await git(cwd, ['diff', mergeBase.stdout.trim(), 'HEAD', ...spec])).stdout };
}

export async function diff(cwd, file) {
  const spec = file ? ['--', `:(literal)${file}`] : [];
  const head = await hasHead(cwd);
  if (!head && (await git(cwd, ['rev-parse', '--is-inside-work-tree'], { ok: [0, 128] })).stdout.trim() !== 'true') {
    fail(400, 'В этой папке нет рабочего дерева Git.');
  }
  let text = head
    ? (await git(cwd, ['diff', 'HEAD', ...spec])).stdout
    : (await git(cwd, ['diff', '--cached', ...spec])).stdout + (await git(cwd, ['diff', ...spec])).stdout;
  const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z', ...spec])).stdout.split('\0').filter(Boolean);
  // shortcut: only the first 200 untracked files are rendered as added; enough for a review panel.
  for (const f of untracked.slice(0, 200)) text += (await git(cwd, ['diff', '--no-index', '--', '/dev/null', f], { ok: [0, 1] })).stdout;
  return { diff: text };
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

async function commitApprovedFiles(cwd, message, paths, { head, verify }) {
  const ref = await out(cwd, ['symbolic-ref', 'HEAD']);
  const index = await out(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'harness-approved-'));
  let lock, replaced = false;
  try {
    lock = await fs.promises.open(index + '.lock', 'wx');
    const isolated = { indexFile: path.join(temp, 'content') };
    const specs = paths.map((file) => ':(literal)' + file);
    await git(cwd, ['read-tree', head], isolated);
    await git(cwd, ['add', '-A', '--', ...specs], isolated);
    const tree = (await git(cwd, ['write-tree'], isolated)).stdout.trim();
    if (tree === await commitTree(cwd, head)) fail(409, 'Проверенный снимок не содержит изменений для коммита');
    const { stdout } = await git(cwd, ['commit-tree', tree, '-p', head, '-m', message]);
    const hash = stdout.trim();
    const preserved = { indexFile: path.join(temp, 'preserved') };
    await fs.promises.copyFile(index, preserved.indexFile);
    await git(cwd, ['reset', '-q', hash, '--', ...specs], preserved);
    await lock.writeFile(await fs.promises.readFile(preserved.indexFile));
    await verify();
    if (ref !== await out(cwd, ['symbolic-ref', 'HEAD'])) fail(409, 'Рабочая ветка изменилась');
    await git(cwd, ['update-ref', '-m', 'commit: ' + message.split('\n')[0], ref, hash, head]);
    await lock.close();
    try { await fs.promises.rename(index + '.lock', index); }
    catch (error) {
      await git(cwd, ['update-ref', '-m', 'rollback approved commit: index update failed', ref, head, hash]);
      throw error;
    }
    replaced = true;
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

/** Local branch if present, else origin/<b>, else null (caller falls back to HEAD). */
export async function startPoint(cwd, b, qualified = false) {
  if (!b) return null;
  if (await branchExists(cwd, b)) return qualified ? `refs/heads/${b}` : b;
  const remote = qualified ? `refs/remotes/origin/${b}` : `origin/${b}`;
  if (await refExists(cwd, remote)) return remote;
  return null;
}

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

export async function worktrees(cwd) {
  const { stdout } = await git(cwd, ['worktree', 'list', '--porcelain']);
  return stdout.split(/\r?\n\r?\n/).filter((b) => b.trim()).map((block, i) => {
    const wt = { path: '', branch: null, head: '', main: i === 0 };
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) wt.path = path.resolve(line.slice(9));
      else if (line.startsWith('HEAD ')) wt.head = line.slice(5);
      else if (line.startsWith('branch ')) wt.branch = line.slice(7).replace(/^refs\/heads\//, '');
      else if (line === 'detached') wt.detached = true;
      else if (line === 'locked' || line.startsWith('locked ')) wt.locked = true;
    }
    wt.detached = !!wt.detached || !wt.branch;
    return wt;
  });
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
        if (!head.startsWith('ref: refs/') && !/^[0-9a-f]{40,64}$/u.test(head)) return null;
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
  const checkedOut = new Map((await worktrees(cwd)).filter((w) => w.branch).map((w) => [w.branch, w.path]));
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
async function createWorktree(cwd, { branch, start = null, projectBase, worktreeRoot = null, dirName = null, requireNew = false }) {
  const list = await worktrees(cwd);
  const existing = list.find((w) => w.branch === branch);
  if (existing) {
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
  if (!taken && projectBase !== undefined) {
    const ref = start ?? projectBase;
    if (ref === 'HEAD') {
      const { stdout } = await git(cwd, ['symbolic-ref', '--quiet', 'HEAD'], { ok: [0, 1] });
      from = stdout.trim() || 'HEAD';
    } else {
      from = await startPoint(cwd, ref, true) ?? ref;
    }
  }
  const args = taken
    ? ['worktree', 'add', '--', dir, branch]
    : ['worktree', 'add', '-b', branch, '--', dir, ...(from ? [from] : [])];
  await git(cwd, args);
  const head = await out(dir, ['rev-parse', 'HEAD']).catch(() => '');
  const createdFrom = projectBase !== undefined && head ? { ref: taken ? `refs/heads/${branch}` : from, commit: head } : null;
  return { path: dir, branch, head, main: false, ...(createdFrom ? { createdFrom } : {}) };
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
  if (!target || target.main) fail(409, 'Удаление доступно только для зарегистрированного дополнительного рабочего дерева.');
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

/** { project, repository, repo } of cwd's origin; falls back to the folder name. */
export async function remoteInfo(cwd) {
  const r = await git(cwd, ['remote', 'get-url', 'origin'], { ok: [0, 2, 128] });
  const parsed = r.code ? null : parseRemote(r.stdout);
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

export const isCommitId = (value) => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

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
  await git(repo, ['worktree', 'add', '--detach', '--', cwd, base]);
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
