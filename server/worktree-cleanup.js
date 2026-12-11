import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import * as git from './git.js';

const TTL = 5 * 60_000;
const LIMIT = 150;
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const knownCodes = [0, 1, 128];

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

async function gitFacts(ws, wt, base) {
  const paths = await fs.lstat(wt.path);
  if (!paths.isDirectory() || paths.isSymbolicLink()) fail(409, 'Папка рабочего дерева недоступна или является ссылкой');
  const [status, identity, baseHead, remoteBaseHead, upstream] = await Promise.all([
    git.git(wt.path, ['status', '--porcelain=v1', '-z', '-uall', '--ignored=matching', '--ignore-submodules=none']),
    fs.realpath(wt.path),
    base === wt.branch ? null : hashRef(ws.path, `refs/heads/${base}`),
    base === wt.branch ? null : hashRef(ws.path, `refs/remotes/origin/${base}`),
    git.git(wt.path, ['rev-parse', '--symbolic-full-name', '@{upstream}'], { ok: knownCodes }),
  ]);
  const upstreamRef = upstream.code === 0 && upstream.stdout.trim().startsWith('refs/remotes/') ? upstream.stdout.trim() : null;
  const upstreamHead = await hashRef(ws.path, upstreamRef);
  const [integrated, integratedRemote, pushed] = await Promise.all([
    isAncestor(ws.path, wt.head, baseHead),
    isAncestor(ws.path, wt.head, remoteBaseHead),
    isAncestor(ws.path, wt.head, upstreamHead),
  ]);
  return { identity, fileIdentity: [paths.dev, paths.ino, paths.birthtimeMs], status: status.stdout, baseHead, remoteBaseHead, upstreamRef, upstreamHead,
    integrated: integrated || integratedRemote, pushed: pushed || integratedRemote };
}

export function createWorktreeCleanup({ getWorkspace, samePath, keyOf, isPrimary, getMeta, activity, baseOf, removed, sleep }) {
  const previews = new Map();
  const reserved = new Map();

  async function inspect(row, operation, listed) {
    const ws = getWorkspace(row.workspaceId);
    if (!ws.isGit) fail(400, 'Проект не является Git-репозиторием');
    const wt = (listed ?? await git.worktrees(ws.path)).find((candidate) => samePath(candidate.path, row.path));
    if (!wt) return { ...row, project: ws.name, reasons: ['Рабочее дерево больше не зарегистрировано'] };
    const meta = getMeta(wt.path);
    const base = baseOf(ws, wt);
    const result = { workspaceId: ws.id, project: ws.name, path: wt.path, branch: wt.branch, label: meta.label ?? null, reasons: [] };
    const reasons = result.reasons;
    if (wt.main || isPrimary(wt.path)) reasons.push('Основная папка проекта');
    if (!wt.main && operation === 'remove' && !['agent', 'user'].includes(meta.createdBy)) reasons.push('Создатель дерева не подтверждён для групповой очистки');
    if (meta.pinned) reasons.push('Дерево закреплено');
    if (wt.locked) reasons.push('Git заблокировал рабочее дерево');
    if (operation === 'sleep' && meta.sleeping) reasons.push('Дерево уже скрыто');
    const facts = operation === 'remove' && !reasons.length && wt.head ? await gitFacts(ws, wt, base) : null;
    if (operation === 'remove' && !wt.head) reasons.push('HEAD рабочего дерева не подтверждён');
    if (facts) {
      if (facts.status) reasons.push('Есть изменения в индексе, рабочей папке или новые файлы, в том числе игнорируемые');
      if (!facts.integrated) reasons.push(`Git не подтвердил, что коммиты вошли в ${base}`);
      if (!facts.pushed) reasons.push('Git не подтвердил наличие коммитов в сохранённых удалённых ссылках');
    }
    const currentActivity = activity(wt.path, ws, wt);
    reasons.push(...currentActivity);
    return { ...result, factsKey: fingerprint([wt.path, wt.head, wt.branch, wt.locked, base, meta.pinned, meta.sleeping, facts, currentActivity]) };
  }

  return {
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
          checked.push(await inspect(row, operation, repos.get(ws.id)));
        } catch (e) {
          checked.push({ ...row, reasons: [`Проверка не удалась: ${e.message}`] });
        }
      }
      for (const [id, entry] of previews) if (entry.expiresAt <= Date.now() && !entry.running) previews.delete(id);
      if (previews.size >= 100) fail(429, 'Слишком много открытых проверок. Повторите позже');
      const id = randomUUID();
      const entry = { operation, rows: checked, expiresAt: Date.now() + TTL, result: null };
      previews.set(id, entry);
      return { id, operation, rows: checked.map(({ factsKey, ...row }) => row) };
    },
    apply(id) {
      const entry = previews.get(id);
      if (!entry || (entry.expiresAt <= Date.now() && !entry.running)) fail(409, 'Проверка устарела. Проверьте деревья снова');
      if (entry.result) return entry.result;
      entry.running = true;
      entry.result = (async () => {
        const rows = [];
        for (const expected of entry.rows) {
          const { factsKey, ...row } = expected;
          const key = keyOf(expected.path);
          if (expected.reasons.length) { rows.push({ ...row, outcome: 'skipped' }); continue; }
          if (reserved.has(key)) { rows.push({ ...row, outcome: 'skipped', reasons: ['Дерево уже обрабатывается'] }); continue; }
          reserved.set(key, expected.path);
          let refusal = null;
          try {
            const verify = async () => {
              const actual = await inspect(expected, entry.operation);
              const protectedNow = getMeta(expected.path).pinned || isPrimary(expected.path);
              refusal = actual.reasons.length ? actual.reasons : protectedNow || actual.factsKey !== factsKey ? ['Состояние изменилось после проверки'] : null;
              return !refusal;
            };
            if (entry.operation === 'remove') {
              const ws = getWorkspace(expected.workspaceId);
              if (await git.removeCheckedWorktree(ws.path, expected.path, verify)) {
                removed(expected.path);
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
        return { operation: entry.operation, rows };
      })().finally(() => { entry.running = false; });
      return entry.result;
    },
  };
}
