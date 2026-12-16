import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import * as git from './git.js';
import { samePath as equalPath } from './workspace-paths.js';
import { DAY } from './worktree-retention.js';

const TTL = 5 * 60_000;
const LIMIT = 150;
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const knownCodes = [0, 1, 128];
const TOO_RECENT = 'Срок хранения ещё не истёк или активность неизвестна';
const oldEnough = (activity, policy) => activity.lastActivityAt && Date.now() - activity.lastActivityAt >= policy.days * DAY;
const ownership = (meta) => [meta.createdBy, meta.createdBySession, meta.createdAt, meta.pinned, meta.repo, meta.createdFrom];

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

async function hashRef(cwd, ref) {
  if (!ref) return null;
  const r = await git.git(cwd, ['rev-parse', '--verify', '--end-of-options', ref], { ok: knownCodes });
  return r.code === 0 && /^[a-f0-9]{40,64}$/.test(r.stdout.trim()) ? r.stdout.trim() : null;
}

async function isAncestor(cwd, head, ref) {
  return !!ref && (await git.git(cwd, ['merge-base', '--is-ancestor', head, ref], { ok: knownCodes })).code === 0;
}

export function verifyWorktreeOwner(ws, wt) {
  const project = git.localWorktree(ws.path);
  const tree = git.localWorktree(wt.path);
  if (!project || !tree?.linked || !equalPath(project.commonDir, tree.commonDir) ||
      tree.branch !== wt.branch || wt.available === false) fail(409, 'Git не подтвердил принадлежность рабочего дерева проекту и ветке');
  return tree.commonDir;
}

export async function cleanupStatus(dir) {
  const result = await git.git(dir, ['-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z', '-uall', '--ignored=matching', '--ignore-submodules=none']);
  return result.stdout;
}

// У оставшейся папки нет собственного индекса. Сравниваем с сохранённой точкой создания
// через временный индекс, включая файлы, которые обычный status игнорирует.
export async function unchangedOrphan(repo, dir, commit) {
  if (!git.isCommitId(commit)) return false;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-index-'));
  const indexFile = path.join(tmp, 'index');
  const run = args => git.git(repo, ['--work-tree=' + dir, ...args], { indexFile });
  try {
    await run(['read-tree', commit]);
    if ((await run(['ls-files', '--others', '-z'])).stdout) return false;
    return !(await run(['diff', '--name-only', '-z', '--no-ext-diff', '--ignore-submodules=none', commit, '--'])).stdout;
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

export async function gitFacts(ws, wt, base, { activity = false } = {}) {
  const commonDir = verifyWorktreeOwner(ws, wt);
  const paths = await fs.lstat(wt.path);
  if (!paths.isDirectory() || paths.isSymbolicLink()) fail(409, 'Папка рабочего дерева недоступна или является ссылкой');
  const [status, identity, baseHead, remoteBaseHead, upstream, head, remotes, committed] = await Promise.all([
    cleanupStatus(wt.path),
    fs.realpath(wt.path),
    base === wt.branch ? null : hashRef(ws.path, `refs/heads/${base}`),
    base === wt.branch ? null : hashRef(ws.path, `refs/remotes/origin/${base}`),
    git.git(wt.path, ['rev-parse', '--symbolic-full-name', '@{upstream}'], { ok: knownCodes }),
    hashRef(wt.path, 'HEAD'),
    git.git(ws.path, ['remote']),
    activity ? git.git(wt.path, ['show', '-s', '--format=%ct', wt.head]) : null,
  ]);
  if (!head || head !== wt.head || !equalPath(identity, git.localWorktree(wt.path)?.root ?? ws.path))
    fail(409, 'Путь или HEAD рабочего дерева изменился');
  const upstreamRef = upstream.code === 0 && upstream.stdout.trim().startsWith('refs/remotes/') ? upstream.stdout.trim() : null;
  const upstreamHead = await hashRef(ws.path, upstreamRef);
  const [integrated, integratedRemote, pushed] = await Promise.all([
    isAncestor(ws.path, wt.head, baseHead),
    isAncestor(ws.path, wt.head, remoteBaseHead),
    isAncestor(ws.path, wt.head, upstreamHead),
  ]);
  return { commonDir, identity, fileIdentity: [paths.dev, paths.ino, paths.birthtimeMs], status, baseHead, remoteBaseHead, upstreamRef, upstreamHead,
    ...(activity && { committedAt: Number(committed.stdout.trim()) * 1000 }),
    hasRemote: !!(remotes.stdout.trim() || remoteBaseHead || upstreamRef),
    integrated: integrated || integratedRemote, pushed: pushed || integratedRemote };
}

export function createWorktreeCleanup({ getWorkspace, samePath, keyOf, isPrimary, getMeta, activity, baseOf, removed, sleep, report,
  workspaces, retentionActivity, retentionBase }) {
  const previews = new Map();
  const reserved = new Map();
  let automaticOffset = 0;
  const overlaps = key => [...reserved.keys()].some(base =>
    key === base || key.startsWith(base + path.sep) || base.startsWith(key + path.sep));

  async function inspect(row, operation, listed, policy, defaults) {
    const ws = getWorkspace(row.workspaceId);
    if (!ws.isGit) fail(400, 'Проект не является Git-репозиторием');
    listed ??= await git.worktrees(ws.path);
    const wt = listed.find((candidate) => samePath(candidate.path, row.path));
    if (!wt) return { ...row, project: ws.name, reasons: ['Рабочее дерево больше не зарегистрировано'] };
    const meta = getMeta(wt.path);
    if (policy) defaults ??= await retentionBase(ws);
    const base = baseOf(ws, wt, defaults?.base);
    const result = { workspaceId: ws.id, project: ws.name, path: wt.path, branch: wt.branch, label: meta.label ?? null, reasons: [] };
    const reasons = result.reasons;
    if (wt.main || isPrimary(wt.path)) reasons.push('Основная папка проекта');
    if (!wt.main && operation === 'remove' && !['agent', 'user'].includes(meta.createdBy)) reasons.push('Создатель дерева не подтверждён для групповой очистки');
    if (meta.pinned) reasons.push('Дерево закреплено');
    if (wt.locked) reasons.push('Git заблокировал рабочее дерево');
    if (meta.repo && !samePath(meta.repo, listed[0].path)) reasons.push('Изменился репозиторий рабочего дерева');
    if (operation === 'sleep' && meta.sleeping) reasons.push('Дерево уже скрыто');
    if (!wt.main && operation === 'remove' && (!wt.branch ||
        ['develop', 'main', 'master', listed[0]?.branch, defaults?.branch, defaults?.remoteBranch, defaults?.base, base]
          .some(branch => branch?.toLowerCase() === wt.branch.toLowerCase()))) reasons.push('Основная или неподтверждённая ветка проекта');
    let rule;
    let retention;
    if (policy) {
      if (meta.unconfirmedCreator || !meta.createdAt) reasons.push('Создание рабочего дерева не подтверждено');
      if (meta.createdBy === 'agent' && !policy.includeAgentTrees) reasons.push('Рабочие деревья агентов исключены правилами');
      retention = retentionActivity(wt.path, ws, wt, meta);
      if (!oldEnough(retention, policy)) reasons.push(TOO_RECENT);
      reasons.push(...retention.reasons);
      rule = policy.unchanged && wt.head && wt.head === meta.createdFrom?.commit ? 'unchanged'
        : policy.merged ? 'merged' : policy.inactive ? 'inactive' : undefined;
      if (!rule) reasons.push('Нет подходящего правила очистки');
    }
    const facts = operation === 'remove' && !reasons.length && wt.head ? await gitFacts(ws, wt, base, { activity: !!policy }) : null;
    if (operation === 'remove' && !wt.head) reasons.push('HEAD рабочего дерева не подтверждён');
    if (facts) {
      if (facts.status) reasons.push('Есть незакоммиченные изменения в индексе или рабочей папке, включая новые и игнорируемые файлы');
      if (!facts.integrated) reasons.push(`Git не подтвердил, что коммиты вошли в ${base}`);
      if (!facts.pushed) reasons.push('Git не подтвердил наличие коммитов в сохранённых удалённых ссылках');
    }
    const currentActivity = policy ? [] : activity(wt.path, ws, wt);
    reasons.push(...currentActivity);
    if (policy) {
      // Git checks await IO. Check mutable Runtime state and age again once they finish.
      if (facts) {
        const latestMeta = getMeta(wt.path);
        retention = retentionActivity(wt.path, ws, wt, latestMeta);
        retention.lastActivityAt = retention.lastActivityAt && Number.isFinite(facts.committedAt) && facts.committedAt > 0
          ? Math.max(retention.lastActivityAt, facts.committedAt) : null;
        reasons.push(...retention.reasons);
        if (!oldEnough(retention, policy)) reasons.push(TOO_RECENT);
        if (fingerprint(ownership(meta)) !== fingerprint(ownership(latestMeta))) reasons.push('Владение изменилось при проверке');
      }
      result.lastActivityAt = retention.lastActivityAt;
      if (!reasons.length) result.rule = rule;
    }
    return { ...result, factsKey: fingerprint([wt.path, wt.head, wt.branch, wt.locked, base, meta.createdBy, meta.createdBySession, meta.createdAt, meta.pinned, meta.sleeping, facts, currentActivity, retention, rule]) };
  }

  function remember(entry) {
    for (const [id, open] of previews) if (open.expiresAt <= Date.now() && !open.running) previews.delete(id);
    if (previews.size >= 100) fail(429, 'Слишком много открытых проверок. Повторите позже');
    const id = randomUUID();
    previews.set(id, { ...entry, expiresAt: Date.now() + TTL });
    return id;
  }

  async function scan({ policy, current }, automatic = false) {
    const inventory = new Map();
    const listings = new Map();
    const rows = [];
    let failed = false;
    for (const ws of workspaces()) {
      if (!current()) break;
      try {
        const list = await git.worktrees(ws.path);
        listings.set(ws.id, list);
        for (const wt of list) {
          if (automatic && (wt.main || !getMeta(wt.path).createdBy)) continue;
          const key = keyOf(wt.path);
          if (!inventory.has(key)) inventory.set(key, { workspaceId: ws.id, project: ws.name, path: wt.path, branch: wt.branch });
        }
      } catch {
        failed = true;
      }
    }
    const targets = [...inventory.values()];
    const offset = automatic && automaticOffset < targets.length ? automaticOffset : 0;
    if (automatic) automaticOffset = offset + LIMIT;
    const defaults = new Map();
    for (const row of targets.slice(offset, offset + LIMIT)) {
      if (!current()) break;
      try {
        const ws = getWorkspace(row.workspaceId);
        if (!defaults.has(ws.id)) defaults.set(ws.id, await retentionBase(ws));
        rows.push(await inspect(row, 'remove', listings.get(ws.id), policy, defaults.get(ws.id)));
      } catch (error) {
        failed = true;
        rows.push({ ...row, lastActivityAt: null, reasons: [`Проверка не удалась: ${error.message}`] });
      }
    }
    return { rows, scanned: rows.length, truncated: targets.length > LIMIT || failed, failed };
  }

  return {
    async exclusive(dir, run) {
      const key = keyOf(dir);
      if (overlaps(key)) fail(409, 'Дерево уже обрабатывается');
      reserved.set(key, dir);
      try { return await run(); }
      finally { reserved.delete(key); }
    },
    reservedPath(cwd) {
      const dir = keyOf(cwd);
      return [...reserved.keys()].some((base) => dir === base || dir.startsWith(base + path.sep));
    },
    async preview(rows, operation) {
      if (!['remove', 'sleep'].includes(operation)) fail(400, 'Выберите удаление или скрытие');
      if (!Array.isArray(rows) || !rows.length || rows.length > LIMIT) fail(400, `Выберите от 1 до ${LIMIT} рабочих деревьев`);
      const unique = new Map();
      for (const row of rows) {
        if (typeof row?.workspaceId !== 'string' || typeof row?.path !== 'string') fail(400, 'Нужны проект и путь рабочего дерева');
        const key = keyOf(row.path);
        if (!unique.has(key)) unique.set(key, { workspaceId: row.workspaceId, path: row.path });
      }
      const checked = [];
      const repos = new Map();
      for (const row of unique.values()) {
        try {
          const ws = getWorkspace(row.workspaceId);
          if (!repos.has(ws.id) && ws.isGit) repos.set(ws.id, await git.worktrees(ws.path));
          const result = await inspect(row, operation, repos.get(ws.id));
          checked.push(result);
          if (operation === 'remove' && result.factsKey && !isPrimary(result.path)) {
            report?.(result.path, result.reasons, false);
          }
        } catch (e) {
          checked.push({ ...row, reasons: [`Проверка не удалась: ${e.message}`] });
        }
      }
      const id = remember({ operation, rows: checked });
      return { id, operation, rows: checked.map(({ factsKey, ...row }) => row) };
    },
    async candidates(request) {
      const { rows, scanned, truncated } = await scan(request);
      if (!request.current()) fail(409, 'Правила очистки изменились. Проверьте деревья снова');
      const id = rows.some(row => !row.reasons.length) ? remember({ operation: 'remove', rows, request }) : null;
      return { id, rows: rows.map(({ factsKey, label, ...row }) => row), scanned, truncated };
    },
    async cleanDue(request) {
      if (!request.policy.enabled || !(request.policy.merged || request.policy.unchanged || request.policy.inactive)) return { rows: [] };
      const { rows, failed } = await scan(request, true);
      if (failed || !request.current()) return { rows: rows.map(row => ({ ...row, outcome: 'skipped' })) };
      return applyEntry({ operation: 'remove', rows, request });
    },
    apply(id) {
      const entry = previews.get(id);
      if (!entry || (entry.expiresAt <= Date.now() && !entry.running)) fail(409, 'Проверка устарела. Проверьте деревья снова');
      return applyEntry(entry);
    },
  };

  function applyEntry(entry) {
    if (entry.result) return entry.result;
    entry.running = true;
    entry.result = (async () => {
      const rows = [];
      for (const expected of entry.rows) {
        const { factsKey, lastActivityAt, rule, ...row } = expected;
        const key = keyOf(expected.path);
        if (expected.reasons.length) { rows.push({ ...row, outcome: 'skipped' }); continue; }
        if (overlaps(key)) { rows.push({ ...row, outcome: 'skipped', reasons: ['Дерево уже обрабатывается'] }); continue; }
        reserved.set(key, expected.path);
        let refusal = null;
        const policyChanged = () => entry.request && !entry.request.current();
        try {
          const verify = async () => {
            if (policyChanged()) {
              refusal = ['Правила очистки изменились после проверки'];
              return false;
            }
            const actual = await inspect(expected, entry.operation, undefined, entry.request?.policy);
            if (entry.request) getWorkspace(expected.workspaceId);
            const protectedNow = getMeta(expected.path).pinned || isPrimary(expected.path);
            refusal = policyChanged() ? ['Правила очистки изменились после проверки']
              : actual.reasons.length ? actual.reasons : protectedNow || actual.factsKey !== factsKey ? ['Состояние изменилось после проверки'] : null;
            return !refusal;
          };
          if (entry.operation === 'remove') {
            const ws = getWorkspace(expected.workspaceId);
            if (await git.removeCheckedWorktree(ws.path, expected.path, verify)) {
              removed(expected.path, { preserveChats: !!entry.request });
              rows.push({ ...row, outcome: 'removed' });
            }
          } else if (await verify()) {
            sleep(expected.path);
            rows.push({ ...row, outcome: 'hidden' });
          }
          if (refusal) rows.push({ ...row, outcome: 'skipped', reasons: refusal });
        } catch (e) {
          rows.push({ ...row, outcome: 'failed', reasons: [e.message] });
        } finally {
          reserved.delete(key);
        }
      }
      if (entry.operation === 'remove' && !entry.request) {
        const known = new Set(entry.rows.filter(r => r.factsKey).map(r => r.path));
        for (const row of rows) {
          if (known.has(row.path) && !isPrimary(row.path) && row.outcome !== 'removed') {
            report?.(row.path, row.reasons, row.outcome === 'failed');
          }
        }
      }
      return { operation: entry.operation, rows };
    })().finally(() => { entry.running = false; });
    return entry.result;
  }
}
