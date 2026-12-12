// A UI preview records content identities, never file contents. The same receipt is required after a queue delay or retry.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { redactHistory } from './acp-recovery.js';
import { git, isService, localWorktree, resolveCommit, changeIndex, writeSelectedEntries } from './git.js';
import { gitIdentity } from './work-routing.js';
import { candidateEvidence } from './orchestration-evidence.js';
import { checkDigest, optionalChecks, publicationScope } from './project-settings.js';
import { samePath, insidePath } from './workspace-paths.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const fileId = stat => String(stat.dev) + ':' + String(stat.ino);
const changed = () => fail(409, 'Состав или содержимое изменилось. Обновите список и выберите файлы заново.');
const key = (file) => process.platform === 'win32' ? path.normalize(file).toLowerCase() : path.normalize(file);
const overlap = (a, b) => insidePath(a, b) || insidePath(b, a);
const previewBlobLimit = 4 * 1024 * 1024;
const previewBudget = 32 * 1024 * 1024;

async function workingFile(root, file, indexMode, fileMode, symlinks, write, objects) {
  const name = path.join(root, file);
  const st = await fs.promises.lstat(name, { bigint: true }).catch(e => {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
    return null;
  });
  if (!st) return { version: null, entry: null };
  if (!samePath(await fs.promises.realpath(path.dirname(name)), path.dirname(name))) changed();
  const skipPreviewBlob = !!objects && write && (st.size > previewBlobLimit || st.size > objects.remaining);
  if (objects && write && !skipPreviewBlob) objects.remaining -= Number(st.size);
  const symlink = st.isSymbolicLink();
  if (!symlink && !st.isFile()) return { unsupported: true };
  const mode = symlink || indexMode === '120000' && !symlinks ? '120000' :
    (fileMode ? st.mode & 0o100n : indexMode === '100755') ? '100755' : '100644';
  const digest = createHash('sha256');
  const args = ['hash-object', ...(write && !skipPreviewBlob ? ['-w'] : []), ...(mode === '120000' ? [] : ['--path=' + file]), '--stdin'];
  let oid;
  if (symlink) {
    const bytes = await fs.promises.readlink(name, { encoding: 'buffer' });
    digest.update(bytes);
    oid = (await git(root, args, { input: bytes, objects })).stdout.trim();
  } else {
    const fd = await fs.promises.open(name, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const current = await fd.stat({ bigint: true });
      if (!current.isFile() || current.ino !== st.ino || current.dev !== st.dev) changed();
      const stream = fd.createReadStream({ autoClose: false });
      const hashed = new Transform({ transform(chunk, _, next) { digest.update(chunk); next(null, chunk); } });
      stream.on('error', error => hashed.destroy(error)).pipe(hashed);
      try { oid = (await git(root, args, { input: hashed, objects })).stdout.trim(); }
      finally { stream.destroy(); hashed.destroy(); }
    } finally { await fd.close(); }
  }
  const stat = await fs.promises.lstat(name, { bigint: true }).catch(e => {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') changed();
    throw e;
  });
  if (fileId(stat) !== fileId(st) || stat.mtimeNs !== st.mtimeNs || stat.size !== st.size || stat.mode !== st.mode) changed();
  return { version: digest.digest('hex'), identity: fileId(stat), mode, entry: mode + ' ' + oid, ...(skipPreviewBlob && { skipPreviewBlob }) };
}

async function gitRows(root) {
  const [status, index, mode, links] = await Promise.all([
    git(root, ['status', '--no-renames', '--porcelain=v1', '-z', '-uall']),
    git(root, ['ls-files', '--stage', '-z']),
    git(root, ['config', '--type=bool', '--get', 'core.filemode'], { ok: [0, 1] }),
    git(root, ['config', '--type=bool', '--get', 'core.symlinks'], { ok: [0, 1] }),
  ]);
  const entries = new Map(index.stdout.split('\0').filter(Boolean).map(line => {
    const tab = line.indexOf('\t');
    return [line.slice(tab + 1), line.slice(0, tab).split(' ').slice(0, 2).join(' ')];
  }));
  const files = new Map();
  for (const line of status.stdout.split('\0').filter(Boolean)) {
    const [x, y] = line, file = line.slice(3);
    const row = files.get(file) ?? { path: file, staged: false, worktree: false, index: entries.get(file) ?? null, conflict: false };
    if (!row.x || x !== '?' && x !== ' ') row.x = x;
    if (!row.y || y !== ' ') row.y = y;
    row.staged ||= x !== ' ' && x !== '?';
    row.worktree ||= y !== ' ';
    row.conflict ||= x === 'U' || y === 'U' || ['AA','DD'].includes(x + y);
    files.set(file, row);
  }
  return { symlinks: links.stdout.trim() !== 'false', fileMode: mode.stdout.trim() !== 'false', files };
}

export function recordGitWrite(store, file, version, sessionId = null) {
  let actual, stat;
  try { actual = fs.realpathSync(file); stat = fs.statSync(actual, { bigint: true }); }
  catch { return; } // a racing remove leaves no current file to attribute
  const worktree = localWorktree(path.dirname(actual));
  if (!worktree) return;
  store.db.gitWriteVersions ||= {};
  store.db.gitWriteVersions[key(actual)] = { version, sessionId, identity: fileId(stat), tree: worktree.root };
  store.save();
}

// Git hashes filtered working bytes into a temporary object store. Preview never stages them in the user's repository.
async function withPreviewObjects(cwd, run) {
  const identity = await gitIdentity(cwd);
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'harness-preview-'));
  try {
    const objects = { dir: path.join(dir, 'objects'), alternate: path.join(identity.repo, 'objects'), remaining: previewBudget };
    await fs.promises.mkdir(objects.dir);
    return await run(objects, path.join(dir, 'index'), identity);
  } finally { await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
}

async function headEntries(state, files) {
  const entries = new Map();
  if (!state.head) return entries;
  for (let i = 0; i < files.length; i += 16) {
    const args = ['--literal-pathspecs', 'ls-tree', '-z', state.head, '--', ...files.slice(i, i + 16).map(f => f.path)];
    for (const line of (await git(state.tree, args)).stdout.split('\0').filter(Boolean)) {
      const tab = line.indexOf('\t');
      const [mode, type, oid] = line.slice(0, tab).split(' ');
      if (type !== 'tree') entries.set(line.slice(tab + 1), mode + ' ' + oid);
    }
  }
  return entries;
}

async function layerTree(cwd, files, field, indexFile, objects) {
  const options = { indexFile, objects };
  await git(cwd, ['read-tree', '--empty'], options);
  const entries = new Map(files.filter(f => f[field]).map(f => [f.path, f[field]]));
  if (entries.size) await writeSelectedEntries(cwd, indexFile, entries, null, objects);
  return (await git(cwd, ['write-tree'], options)).stdout.trim();
}

const diffFlags = ['diff-tree', '-r', '--no-commit-id', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames'];
async function objectSizes(cwd, entries, objects) {
  const ids = new Set(entries.filter(Boolean).map(entry => entry.split(' ')[1]));
  if (!ids.size) return new Map();
  const { stdout } = await git(cwd, ['cat-file', '--batch-check=%(objectname) %(objectsize)'],
    { input: [...ids].join('\n') + '\n', objects });
  return new Map(stdout.trim().split('\n').map(line => {
    const [oid, bytes] = line.split(' ');
    return [oid, Number(bytes)];
  }));
}

function fits(entry, sizes) {
  return !entry || sizes.get(entry.split(' ')[1]) <= previewBlobLimit;
}

async function layerStats(cwd, files, from, to, sizes, indexFile, objects) {
  const stats = new Map();
  const eligible = [];
  for (const f of files) {
    if (f[from] === f[to]) stats.set(f.path, { added: 0, removed: 0 });
    else if (!(to === 'entry' && f.skipPreviewBlob) && fits(f[from], sizes) && fits(f[to], sizes)) eligible.push(f);
  }
  if (!eligible.length) return stats;
  const before = await layerTree(cwd, eligible, from, indexFile, objects);
  const after = await layerTree(cwd, eligible, to, indexFile, objects);
  const { stdout } = await git(cwd, [...diffFlags, '--numstat', '-z', before, after], { objects });
  for (const line of stdout.split('\0').filter(Boolean)) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(line);
    if (m && m[1] !== '-' && m[2] !== '-') stats.set(m[3], { added: Number(m[1]), removed: Number(m[2]) });
  }
  return stats;
}

const diffLimit = 64 * 1024;
const oversizeDiff = 'Разница превышает 64 КиБ. Откройте файл для полного просмотра.';

export function createCommitScope({ store, sessions, config }) {
  const { db } = store;
  const snapshots = new Map();
  const confirmations = new Map();

  async function publicationStatus(cwd, delivery) {
    const tree = localWorktree(cwd);
    if (!tree) return { state: 'unconfigured', reason: 'Рабочее дерево Git не найдено.' };
    const head = await resolveCommit(tree.root, 'HEAD').catch(() => null);
    const revision = { branch: tree.branch, head };
    if (!head || !tree.branch) return { ...revision, state: 'blocked', reason: 'Нужны ветка и текущий коммит.' };
    try {
      const status = await publication('inspect', { cwd }, 'harness', delivery);
      return { ...revision, ...(status ?? { state: 'unconfigured', reason: 'Обязательная проверка для этой работы не назначена.' }) };
    } catch (error) {
      return { ...revision, state: 'blocked', reason: error.status === 409 ? error.message : 'Не удалось проверить текущий снимок.' };
    }
  }

  // Only an assigned check or an actual run in this checkout can restrict a manual publication.
  async function publication(kind, body, via, delivery, commit) {
    const inspect = kind === 'inspect';
    const { publicationApproval, via: _via, ...request } = body;
    const scope = publicationScope(db, body.cwd);
    const checks = scope && db.publicationChecks?.[scope.key];
    const current = result => result?.assignment === scope?.assignment ? result : null;
    const required = current(checks?.required);
    const optional = optionalChecks(db, scope);
    // Managed PRs already validate the whole delivery. Only a separate voluntary decision needs a ticket.
    if (kind === 'managed-pr' && !optional.length && !publicationApproval) return null;
    const managed = await delivery.managedWorktree(body.cwd);
    const command = () => scope && (db.prefs?.checksByWorkspace?.[scope.workspaceId] ?? config.checks?.byWorkspace?.[scope.workspaceId]);
    const configured = command();
    const mandatory = !!configured && !!(required || (scope?.task && !managed));
    const warning = optional.find(run => run.timedOut) ?? optional.at(-1);
    const invalid = () => fail(409, 'Проверка или снимок изменились. Сверьте результат и повторите проверку.');
    if (!mandatory && !warning && !managed) {
      if (publicationApproval) invalid();
      return null;
    }
    if (!scope?.branch) fail(409, 'Не удалось подтвердить ветку проверяемого проекта');
    const { root, branch, key, task, assignment } = scope;
    if (managed && commit) fail(409, 'Сначала создайте локальный коммит и проверьте цели задачи перед отправкой.');
    if (mandatory) {
      if (task?.checks?.state === 'running' || required?.state === 'running') fail(409, 'Дождитесь окончания обязательной проверки.');
      if (inspect && (!required || required.commandDigest !== checkDigest(configured))) {
        return { state: 'required', reason: 'Нужна актуальная проверка проекта.' };
      }
      if (required?.timedOut) fail(409, 'Истёк таймаут обязательной проверки. Повторите проверку перед публикацией.');
      if (!required?.ok || required.state !== 'passed' || required.code !== 0 || required.commandDigest !== checkDigest(configured) ||
          (['failed', 'interrupted'].includes(task?.checks?.state) && task.checks.at >= required.at)) {
        fail(409, 'Нет успешного результата назначенной проверки. Повторите проверку перед публикацией.');
      }
    }
    if (optional.some(run => run.state === 'running')) fail(409, 'Проверка ещё выполняется. Дождитесь результата.');
    const snapshot = () => candidateEvidence(root, required?.fullTree ? [] : config.git.excludeFromCommit);
    const before = await snapshot();
    const destination = async () => checkDigest((await git(root, ['config', '--null', '--get-regexp', '^(remote|branch|push|url)\\.'], { ok: [0, 1] })).stdout);
    const target = inspect ? null : await destination();
    if (mandatory && (before.head !== required.head || before.fingerprint !== required.fingerprint)) invalid();
    if (body.expectedHead && body.expectedHead !== before.head) invalid();
    const verify = async (committed = null) => {
      if (managed) await delivery.canPush(managed, root, branch, before.head, inspect);
      const observed = await snapshot();
      if (committed ? observed.head !== committed : observed.fingerprint !== before.fingerprint) invalid();
      if (mandatory) {
        const { files } = await gitRows(root);
        for (const f of files.values()) {
          if (isService(f.path, config.git.excludeFromCommit)) continue;
          if (committed || !commit || !commit.paths.includes(f.path) || (commit.approved.staged && f.worktree)) {
            fail(409, 'Проверены другие изменения. Сверьте состав коммита и повторите проверку.');
          }
        }
      }
      if (!inspect && await destination() !== target) invalid();
      const live = publicationScope(db, root);
      const latest = db.publicationChecks?.[key];
      if (live?.key !== key || live.assignment !== assignment || command() !== configured ||
          current(latest?.required) !== required || optionalChecks(db, live).length !== optional.length ||
          optional.some(run => latest[run.commandDigest] !== run) || task?.checks?.state === 'running') invalid();
    };
    await verify();
    if (inspect) return warning
      ? { state: 'confirmation_required', reason: 'Добровольная проверка не пройдена. Решение принимает пользователь в интерфейсе.' }
      : { state: 'ready' };
    const direct = via === 'agent' && kind !== 'commit';
    const signature = checkDigest(JSON.stringify([kind, request, direct ? 'harness' : via, key, assignment,
      before.fingerprint, target, required?.id, optional.map(run => run.id)]));
    if (publicationApproval) {
      const ticket = confirmations.get(publicationApproval);
      confirmations.delete(publicationApproval);
      if (!ticket || ticket.expires <= Date.now() || ticket.signature !== signature || direct) invalid();
    } else if (warning || direct) {
      const reason = !warning ? '' : warning.timedOut ? 'Истёк таймаут добровольной проверки.'
        : warning.state === 'failed' && warning.code != null ? 'Добровольная проверка не пройдена, код ' + warning.code + '.' : 'Нет успешного результата добровольной проверки.';
      const method = direct ? 'Эта операция требует прямого выполнения через Harness. Хуки Git сохраняются.' : '';
      const message = [reason, method, 'Ветка ' + branch + ' · ' + before.head.slice(0, 12)].filter(Boolean).join(' ');
      const token = randomUUID();
      for (const [id, value] of confirmations) if (value.expires <= Date.now() || value.signature === signature) confirmations.delete(id);
      confirmations.set(token, { signature, expires: Date.now() + 120000 });
      throw Object.assign(new Error(message), { status: 409, details: {
        code: 'CONFIRM_PUBLICATION', publicationApproval: token, direct, execution: 'not_executed',
      } });
    }
    return { root, branch, head: before.head, verify };
  }
  // A claim is an active reservation, never evidence of authorship. Unknown sources stay unknown.
  function context(tree, actor) {
    const claims = [], artifacts = new Map();
    let shared = false, unknownWriter = false;
    for (const [id, claim] of Object.entries(db.writeClaims ?? {})) {
      if (!claim.tree || !samePath(tree, claim.tree)) continue;
      if (actor?.id === id && (claim.attemptId ?? null) === (actor.plan?.attemptId ?? null) &&
          (claim.planId ?? null) === (actor.plan?.planId ?? null) && (claim.nodeId ?? null) === (actor.plan?.nodeId ?? null)) continue;
      for (const p of claim.paths || []) claims.push({ path: path.resolve(claim.tree, p), owner: id });
      shared = true;
    }
    const roots = new Map();
    for (const s of db.sessions) {
      if (s.virtual) continue;
      const cwd = s.worktreePath || s.cwd;
      if (!cwd) continue;
      if (!roots.has(cwd)) roots.set(cwd, localWorktree(cwd)?.root);
      if (!roots.get(cwd) || !samePath(roots.get(cwd), tree)) continue;
      const node = s.plan && db.orchestrationPlans?.[s.plan.planId]?.nodes?.find(n => n.id === s.plan.nodeId && n.attemptId === s.plan.attemptId);
      const unsettled = s.bgShells?.length || sessions.stoppingBackgroundHost?.(s.id) || s.acpRecovery ||
        s.interrupted?.reason === 'unknown_result' || s.workerLiveness?.state === 'unverifiable' || s.startBlocked === 'reconciliation' ||
        node?.unknown || node?.recovery?.kind === 'unknown' || ['running','queued'].includes(s.workspaceCheck?.state) ||
        db.sessions.some(child => child.virtual && child.parentId === s.id && child.background && child.status === 'running');
      const active = unsettled || s.status === 'running' || s.turnClosing || s.kind === 'terminal' && !!s.pid ||
        s.origin === 'cli' && sessions.cliLive(s.id);
      if (s.id !== actor?.id && active && (unsettled || !s.readOnly && s.approvalMode !== 'plan')) {
        shared = true;
        if (s.writerRoot && samePath(s.writerRoot, tree)) {
          for (const p of node?.writePaths || ['.']) claims.push({ path: path.resolve(tree, p), owner: s.id });
        }
        if (!s.writerRoot && !s.claimedFiles?.length && !db.writeClaims?.[s.id]) unknownWriter = true;
        for (const p of s.claimedFiles || []) claims.push({ path: path.resolve(cwd, p), owner: s.id });
      }
      for (const [k, item] of Object.entries(s.workspaceArtifacts || {})) {
        const m = /^[^/]+\/workspace\/(.+)$/.exec(k);
        if (!m) continue;
        const id = key(path.resolve(cwd, m[1]));
        if (!artifacts.has(id)) artifacts.set(id, []);
        artifacts.get(id).push({ ...item, owner: s.id });
      }
    }
    return { claims, artifacts, shared, unknownWriter };
  }
  function provenance(tree, row, ctx) {
    const abs = path.join(tree, row.path);
    const owners = ctx.claims.filter(c => overlap(abs, c.path)).map(c => c.owner);
    const artifacts = ctx.artifacts.get(key(abs))?.filter(item => (item.version && item.version === row.version && item.identity === row.identity) ||
      (row.staged && item.gitBlob && row.index?.split(' ')[1] === item.gitBlob)) ?? [];
    const ownerIds = [...new Set([...owners, ...artifacts.map(a => a.owner)])].sort();
    if (isService(row.path, config.git.excludeFromCommit)) return { group: 'artifact', ownerIds, source: 'Исключён настройкой проекта', blocked: 'Исключён из коммита' };
    if (row.conflict || row.unsupported) return { group: 'conflict', ownerIds, source: 'Требует проверки Git', blocked: 'Конфликт или вложенное дерево' };
    if (owners.length) return { group: 'reserved', ownerIds, source: 'Резервирование записи', blocked: 'Файл зарезервирован исполнителем' };
    if (artifacts.length) return { group: 'artifact', ownerIds, source: artifacts.some(a => a.kept) ? 'Артефакт агента' : 'Временный файл агента', blocked: 'Артефакт рабочей попытки' };
    const writer = db.gitWriteVersions?.[key(abs)];
    const known = row.version && writer?.version === row.version && samePath(writer.tree, tree) && writer.identity === row.identity && !(row.staged && row.worktree);
    return { group: known ? 'available' : 'unknown', ownerIds: known && writer.sessionId ? [writer.sessionId] : [], source: known ? (writer.sessionId ? 'Запись агента' : 'Сохранено в редакторе') : 'Источник не подтверждён',
      writer: known ? writer.sessionId ?? 'editor' : null, blocked: null };
  }

  async function capture(cwd, actor, objects) {
    const { tree, repo } = await gitIdentity(cwd);
    const rootId = fileId(await fs.promises.stat(tree, { bigint: true }));
    const repoId = fileId(await fs.promises.stat(repo, { bigint: true }));
    const head = await resolveCommit(tree, 'HEAD');
    const branch = (await git(tree, ['symbolic-ref', '-q', 'HEAD'], { ok: [0,1] })).stdout.trim();
    const { files: rows, fileMode, symlinks } = await gitRows(tree);
    const files = [...rows.values()];
    const ctx = context(tree, actor);
    for (const row of files) {
      const initial = provenance(tree, row, ctx);
      if (!initial.blocked) {
        const version = await workingFile(tree, row.path, row.index?.split(' ')[0], fileMode, symlinks, !!objects, objects);
        Object.assign(row, version);
      }
      Object.assign(row, provenance(tree, row, ctx));
    }
    return { tree, repo, rootId, repoId, head, branch, files, fileMode, symlinks, shared: ctx.shared };
  }

  const stageConfirmed = (state, row) => db.gitStagedVersions?.[key(path.join(state.tree, row.path))] === JSON.stringify([state.head, state.branch, row.index]);

  function ambiguous(s, staged = false) {
    if (!s.files.length) return false;
    const candidates = s.files.filter(f => !f.blocked && (!staged || f.staged));
    return s.shared || s.files.some(f => f.blocked && !isService(f.path, config.git.excludeFromCommit)) ||
      candidates.some(f => f.staged && (f.worktree || !stageConfirmed(s, f))) ||
      !staged && candidates.filter(f => f.source === 'Источник не подтверждён').length > 1 ||
      new Set(candidates.map(f => f.writer ?? f.source)).size > 1;
  }
  function verifyOwner(state, file, ctx) {
    const now = provenance(state.tree, file, ctx);
    if (now.group !== file.group || now.writer !== file.writer || now.ownerIds.join('\0') !== file.ownerIds.join('\0')) changed();
  }

  async function preview(cwd) {
    return withPreviewObjects(cwd, async (objects, indexFile, identity) => {
      const state = await capture(cwd, undefined, objects);
      if (state.repo !== identity.repo || state.tree !== identity.tree) changed();
      const files = state.files.filter(f => !f.blocked);
      const old = await headEntries(state, files);
      for (const f of files) f.base = old.get(f.path) ?? null;
      const entries = files.flatMap(f => [f.base, f.index, f.skipPreviewBlob ? null : f.entry]);
      const sizes = await objectSizes(state.tree, entries, objects);
      const indexed = await layerStats(state.tree, files, 'base', 'index', sizes, indexFile, objects);
      const working = await layerStats(state.tree, files, 'index', 'entry', sizes, indexFile, objects);
      const ctx = context(state.tree);
      for (const file of state.files) verifyOwner(state, file, ctx);
      state.shared = ctx.shared;
      state.requiresSelection = ambiguous(state) || state.files.some(f => f.group === 'unknown');
      const snapshot = randomUUID();
      snapshots.set(snapshot, state);
      if (snapshots.size > 64) snapshots.delete(snapshots.keys().next().value);
      const physical = localWorktree(cwd);
      const repo = physical?.commonDir || state.repo;
      return {
        snapshot, repository: path.basename(path.basename(repo) === '.git' ? path.dirname(repo) : repo),
        worktreeLabel: path.basename(physical?.root || state.tree), branch: state.branch.replace(/^refs\/heads\//, '') || null,
        requiresSelection: state.requiresSelection,
        files: state.files.map(f => ({ path: f.path, staged: f.staged, worktree: f.worktree, source: f.source, blocked: f.blocked,
          group: f.group, ownerIds: f.ownerIds, x: f.x, y: f.y, indexStat: indexed.get(f.path) ?? null, worktreeStat: working.get(f.path) ?? null })),
      };
    });
  }

  async function diff({ cwd, snapshot, path: file, staged }) {
    const state = snapshots.get(snapshot);
    if (!state) changed();
    const row = state.files.find(f => f.path === file);
    if (!row) fail(409, 'Путь отсутствует в проверенном списке');
    if (row.blocked) fail(409, row.blocked);
    return withPreviewObjects(cwd, async (objects, indexFile) => {
      const verify = async write => {
        const identity = await gitIdentity(cwd);
        if (identity.tree !== state.tree || identity.repo !== state.repo ||
            fileId(await fs.promises.stat(identity.tree, { bigint: true })) !== state.rootId ||
            fileId(await fs.promises.stat(identity.repo, { bigint: true })) !== state.repoId ||
            await resolveCommit(state.tree, 'HEAD') !== state.head ||
            (await git(state.tree, ['symbolic-ref', '-q', 'HEAD'], { ok: [0,1] })).stdout.trim() !== state.branch) changed();
        const live = await gitRows(state.tree);
        const current = live.files.get(file);
        if (!current || current.conflict || current.index !== row.index || current.x !== row.x || current.y !== row.y) changed();
        verifyOwner(state, row, context(state.tree));
        const working = await workingFile(state.tree, file, row.index?.split(' ')[0], live.fileMode, live.symlinks, write, objects);
        if (working.unsupported || working.entry !== row.entry || working.version !== row.version) changed();
        verifyOwner(state, { ...row, ...working }, context(state.tree));
        return working;
      };
      const working = await verify(!staged);
      const fromEntry = staged ? row.base : row.index;
      const toEntry = staged ? row.index : row.entry;
      // The unselected side may live only in an earlier quarantine.
      const sizes = await objectSizes(state.tree, [fromEntry, staged || !working.skipPreviewBlob ? toEntry : null], objects);
      if (fromEntry !== toEntry && (!fits(fromEntry, sizes) || !fits(toEntry, sizes) || (!staged && working.skipPreviewBlob))) {
        await verify(false);
        return { diff: 'Версия файла превышает 4 МиБ. Откройте файл для полного просмотра.' };
      }
      const from = await layerTree(state.tree, [row], staged ? 'base' : 'index', indexFile, objects);
      const to = await layerTree(state.tree, [row], staged ? 'index' : 'entry', indexFile, objects);
      let text = '';
      if (from !== to) {
        try {
          const result = await git(state.tree, [...diffFlags, '-p', from, to], { objects, maxBuffer: diffLimit });
          text = redactHistory(stripVTControlCharacters(result.stdout).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ''));
          if (Buffer.byteLength(text) > diffLimit) text = oversizeDiff;
        } catch (e) { if (e.status !== 413) throw e; text = oversizeDiff; }
      }
      await verify(false);
      return { diff: text };
    }).catch(error => {
      if (error.status === 409) throw error;
      if (error.status === 400 || ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) changed();
      fail(500, 'Не удалось прочитать проверенную разницу');
    });
  }

  async function approve({ cwd, snapshot, paths, staged }, actor) {
    const binding = () => JSON.stringify([actor?.taskId, actor?.routingId, actor?.plan?.planId, actor?.plan?.nodeId, actor?.plan?.attemptId]);
    const attempt = binding();
    const state = snapshot ? snapshots.get(snapshot) : await capture(cwd, actor);
    if (!state) changed();
    const id = await gitIdentity(cwd);
    if (!samePath(state.tree, id.tree) || !samePath(state.repo, id.repo) || state.head !== await resolveCommit(id.tree, 'HEAD') ||
        state.branch !== (await git(id.tree, ['symbolic-ref', '-q', 'HEAD'], { ok: [0, 1] })).stdout.trim()) changed();
    if (paths && (!paths.length || new Set(paths).size !== paths.length)) fail(400, 'Выберите непустой набор точных файлов');
    if (!actor && !paths?.length && (state.requiresSelection || ambiguous(state, staged))) fail(409, 'В дереве есть активная работа или неоднозначные изменения. Выберите файлы по актуальному списку.');
    const selected = paths ? paths.map(p => state.files.find(f => f.path === p) ?? fail(409, 'Путь отсутствует в проверенном списке: ' + p)) :
      state.files.filter(f => !f.blocked && (!staged || f.staged));
    if (!selected.length) fail(400, staged ? 'Нет проиндексированных изменений' : 'Нет изменений для коммита');
    const check = ctx => {
      if (actor && (ctx.unknownWriter || sessions.find(actor.id) !== actor || binding() !== attempt || actor.bgShells?.length ||
          actor.acpRecovery || actor.interrupted?.reason === 'unknown_result')) fail(409, 'Перед коммитом задачи требуется сверка активных операций');
      for (const f of selected) {
        const current = provenance(state.tree, f, ctx);
        if (f.blocked || current.blocked) fail(isService(f.path, config.git.excludeFromCommit) ? 400 : 409, f.path + ': ' + (current.blocked || f.blocked));
        if (f.source !== current.source || f.writer !== current.writer) changed();
        if (actor && current.writer && current.writer !== actor.id) fail(409, f.path + ': есть подтверждённая запись другого автора');
        if (!paths && ctx.shared) changed();
        if (staged && !f.staged || !staged && f.staged && f.worktree) fail(409, 'Сверьте частичную индексацию: ' + f.path);
      }
    };
    check(context(state.tree, actor));
    const verify = async () => {
      const identity = await gitIdentity(cwd);
      if (!samePath(identity.tree, state.tree) || !samePath(identity.repo, state.repo) ||
          fileId(await fs.promises.stat(identity.tree, { bigint: true })) !== state.rootId ||
          fileId(await fs.promises.stat(identity.repo, { bigint: true })) !== state.repoId) changed();
      await inspect(false);
      check(context(state.tree, actor));
    };
    const inspect = async write => {
      const live = await gitRows(state.tree);
      const entries = new Map();
      for (const f of selected) {
        const row = live.files.get(f.path);
        if (!row || row.conflict || row.index !== f.index || (staged ? !row.staged : row.staged && row.worktree) ||
            live.fileMode !== state.fileMode || live.symlinks !== state.symlinks) changed();
        if (staged) entries.set(f.path, f.index);
        else {
          const content = await workingFile(state.tree, f.path, f.index?.split(' ')[0], live.fileMode, live.symlinks, write);
          if (content.unsupported || content.version !== f.version || content.entry !== f.entry) changed();
          entries.set(f.path, content.entry);
        }
      }
      return entries;
    };
    return { cwd: state.tree, paths: selected.map(f => f.path), approved: { head: state.head, branch: state.branch, staged, materialize: () => inspect(true), verify } };
  }
  async function indexPaths(body, stage) {
    const state = await capture(body.cwd);
    const requested = body.all ? state.files.filter(f => stage ? !f.blocked && f.worktree : f.staged).map(f => f.path) : body.paths;
    if (!Array.isArray(requested) || !requested.length) {
      if (body.all && !state.files.length) return { ok: true };
      fail(400, 'Выберите точные пути файлов');
    }
    const selected = requested.map(p => state.files.find(f => f.path === p) ?? fail(400, 'Нет такого изменённого файла: ' + p));
    const verify = () => {
      const ctx = context(state.tree);
      if (body.all && (ctx.shared || (stage && ambiguous(state)) || state.files.some(f => f.blocked && !isService(f.path, config.git.excludeFromCommit) ||
          f.staged && (f.worktree || !stage && !stageConfirmed(state, f))))) {
        fail(409, 'Общий индекс или частичная индексация. Выберите отдельные файлы.');
      }
      for (const f of selected) {
        if (!stage && !f.staged) fail(409, 'Файл отсутствует в индексе: ' + f.path);
        const { blocked } = provenance(state.tree, f, ctx);
        if (blocked && !(isService(f.path, config.git.excludeFromCommit) && !stage)) fail(409, f.path + ': ' + blocked);
      }
    };
    verify();
    await changeIndex(state.tree, selected, stage, async () => {
      const live = await gitRows(state.tree);
      if (await resolveCommit(state.tree, 'HEAD') !== state.head ||
          (await git(state.tree, ['symbolic-ref','-q','HEAD'], { ok: [0,1] })).stdout.trim() !== state.branch) changed();
      const entries = new Map();
      for (const f of selected) {
        if (live.files.get(f.path)?.index !== f.index) changed();
        if (stage) {
          const content = await workingFile(state.tree, f.path, f.index?.split(' ')[0], live.fileMode, live.symlinks, true);
          if (content.unsupported || content.version !== f.version || content.entry !== f.entry) changed();
          entries.set(f.path, content.entry);
        }
      }
      return entries;
    }, verify, state.head, state.branch, entries => {
      db.gitStagedVersions ||= {};
      for (const f of selected) {
        const id = key(path.join(state.tree, f.path));
        if (stage) db.gitStagedVersions[id] = JSON.stringify([state.head,state.branch,entries.get(f.path)]);
        else delete db.gitStagedVersions[id];
      }
      store.save();
    });
    return { ok: true };
  }
  async function forDelivery(cwd, paths, actor, contract) {
    if (!actor) fail(409, 'Не удалось подтвердить исполнителя коммита задачи');
    const { approved } = await approve({ cwd, paths }, actor);
    if (contract.head !== approved.head) changed();
    return { ...approved, verify: async () => { await contract.verify(); await approved.verify(); } };
  }
  return { preview, diff, approve, indexPaths, forDelivery, publication, publicationStatus };
}

// The agent has its own objects, refs, index and checkout. No origin, alternates or dirty source files are copied.
export async function createAgentCandidate(scope) {
  const { cwd, approved } = scope;
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'harness-commit-'));
  const checkout = path.join(dir, 'checkout');
  try {
    await fs.promises.mkdir(checkout);
    const indexFile = path.join(dir, 'candidate-index');
    const format = (await git(cwd, ['rev-parse', '--show-object-format'])).stdout.trim();
    await git(cwd, ['read-tree', ...(approved.head ? [approved.head] : ['--empty'])], { indexFile });
    const entries = await approved.materialize();
    await writeSelectedEntries(cwd, indexFile, entries, '0'.repeat(format === 'sha256' ? 64 : 40));
    const tree = (await git(cwd, ['write-tree'], { indexFile })).stdout.trim();
    const pack = (await git(cwd, ['commit-tree', tree, ...(approved.head ? ['-p', approved.head] : []), '-m', 'Commit preview'])).stdout.trim();
    await git(checkout, ['init', '-q', '--template=', '--object-format=' + format]);
    await git(checkout, ['config', 'core.hooksPath', path.join(dir, 'no-hooks')]);
    await git(checkout, ['config', 'commit.gpgsign', 'false']);
    for (const field of ['user.name', 'user.email']) {
      const value = (await git(cwd, ['config', '--get', field], { ok: [0,1] })).stdout.trim();
      if (value) await git(checkout, ['config', field, value]);
    }
    await git(checkout, ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', 'fetch', '-q', '--no-recurse-submodules', '--no-tags', '--no-write-fetch-head', '--depth=2', cwd, pack]);
    if (approved.head) await git(checkout, ['update-ref', '--no-deref', 'HEAD', approved.head]);
    await git(checkout, ['read-tree', '--reset', '-u', tree]);
    approved.expectedTree = tree;
    return { checkout, tree, close: () => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }) };
  } catch (error) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
}
