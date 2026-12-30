import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { isService } from './git.js';
import { samePath } from './workspace-paths.js';

const fail = message => { throw Object.assign(new Error(message), { status: 409 }); };
const maxBytes = 64 * 1024 * 1024;
const maxEntries = 50000;

function pathKey(value) {
  const file = value.replaceAll('\\', '/');
  return process.platform === 'win32' ? file.toLowerCase() : file;
}

function excluded(relative, patterns) {
  if (typeof relative !== 'string' || relative.includes('\0') || path.win32.isAbsolute(relative)) return true;
  let prefix = '';
  for (const part of pathKey(relative).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' || part === '.git' || part === 'node_modules' || part === '.venv') return true;
    prefix = prefix ? prefix + '/' + part : part;
    if (isService(prefix, patterns) || isService(prefix + '/', patterns)) return true;
  }
  return false;
}

export function isPlainExcluded(relative, exclude = []) {
  return excluded(relative, exclude.map(pathKey));
}

export function assertPlainPaths(paths, exclude = []) {
  for (const file of paths) {
    if (isPlainExcluded(file, exclude)) fail('Путь не входит в проверяемый снимок проекта без Git: ' + file);
  }
}

export function isPlainProject(ws) {
  return !!ws?.id && !ws.kind && ws.isGit === false && typeof ws.path === 'string' && path.isAbsolute(ws.path);
}

export async function plainFolderIdentity(ws, cwd = ws?.path) {
  if (!isPlainProject(ws) || typeof cwd !== 'string' || !path.isAbsolute(cwd) || !samePath(cwd, ws.path)) {
    fail('Нужен корень явно зарегистрированного проекта без Git');
  }
  const real = await fs.realpath(cwd).catch(() => null);
  const stat = await fs.lstat(cwd, { bigint: true }).catch(() => null);
  if (!real || !samePath(cwd, real) || !stat?.isDirectory() || stat.isSymbolicLink()) fail('Папка проекта недоступна или подменена');
  for (let dir = real; ; dir = path.dirname(dir)) {
    const marker = await fs.lstat(path.join(dir, '.git')).catch(error => {
      if (error.code !== 'ENOENT') fail('Не удалось проверить границы Git-проекта');
    });
    if (marker) fail('Обнаружен Git. Обновите регистрацию проекта перед продолжением');
    if (dir === path.dirname(dir)) break;
  }
  const tree = process.platform === 'win32' ? real.toLowerCase() : real;
  const repo = 'plain:' + createHash('sha256').update(JSON.stringify([tree, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)])).digest('hex');
  return { kind: 'plain', tree, repo, rootId: repo };
}

function stable(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode && a.nlink === b.nlink &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// Never publish a partial snapshot or follow a link outside the admitted root.
export async function plainFolderEvidence(ws, cwd, exclude = [], { files = false, lines = false } = {}) {
  const { repo: rootId } = await plainFolderIdentity(ws, cwd);
  const patterns = exclude.map(pathKey);
  const entries = [];
  const observed = [];
  const counts = lines && Object.create(null);
  const buffers = [];
  let bytes = 0, count = 0;
  async function digestFile(file, rel, slot) {
    const stat = await fs.lstat(file, { bigint: true });
    if (stat.isDirectory()) return null;
    if (!stat.isFile() || stat.nlink !== 1n || rel.includes('\\')) fail('Непроверяемый путь в проекте без Git: ' + rel);
    bytes += Number(stat.size);
    if (bytes > maxBytes) fail('Снимок проекта без Git превышает 64 МиБ');
    const buffer = buffers[slot] ??= Buffer.allocUnsafe(64 * 1024);
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!stable(stat, await handle.stat({ bigint: true }))) fail('Файл изменился при открытии: ' + rel);
      const digest = createHash('sha256').update(String(stat.mode) + '\0');
      let total = 0, trailing = 0;
      for (let left = Number(stat.size); left > 0;) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, left));
        if (!bytesRead) fail('Файл изменился при чтении: ' + rel);
        const chunk = buffer.subarray(0, bytesRead);
        digest.update(chunk);
        if (counts && total !== null) {
          if (chunk.includes(0)) total = null;
          else {
            for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) total++;
            trailing = Number(chunk.at(-1) !== 10);
          }
        }
        left -= bytesRead;
      }
      if (!stable(stat, await handle.stat({ bigint: true }))) fail('Файл изменился при чтении: ' + rel);
      observed.push({ file, stat });
      if (counts) counts[rel] = total === null ? null : total + trailing;
      return digest.digest('hex');
    } finally { await handle.close(); }
  }
  async function visit(dir, prefix) {
    const start = await fs.lstat(dir, { bigint: true });
    if (!start.isDirectory() || !samePath(dir, await fs.realpath(dir))) fail('Путь проекта подменён при проверке');
    observed.push({ file: dir, stat: start });
    const names = (await fs.readdir(dir)).filter(name => {
      if (name.toLowerCase() === '.git') fail('Обнаружен Git внутри проверяемого проекта');
      return !excluded(prefix + name, patterns);
    });
    count += names.length;
    if (count > maxEntries) fail('Снимок проекта без Git превышает 50 000 файлов и папок');
    // Close all handles before descending or reporting a failure. Completion order must not affect the hash.
    names.sort();
    for (let offset = 0; offset < names.length; offset += 8) {
      const batch = names.slice(offset, offset + 8);
      const results = await Promise.allSettled(batch.map((name, i) => digestFile(path.join(dir, name), prefix + name, i)));
      for (const [i, result] of results.entries()) {
        if (result.status === 'rejected') throw result.reason;
        const rel = prefix + batch[i];
        if (result.value === null) await visit(path.join(dir, batch[i]), rel + '/');
        else entries.push([rel, result.value]);
      }
    }
    if (!stable(start, await fs.lstat(dir, { bigint: true }))) fail('Папка изменилась во время проверки');
  }
  try {
    await visit(ws.path, '');
    // An in-place write need not touch the parent directory. Recheck every
    // file and directory after all batches have finished, without rereading bytes.
    for (let offset = 0; offset < observed.length; offset += 32) {
      const batch = observed.slice(offset, offset + 32);
      const current = await Promise.all(batch.map(({ file }) => fs.lstat(file, { bigint: true })));
      for (const [i, { file, stat }] of batch.entries()) {
        if (!stable(stat, current[i])) fail('Снимок изменился во время проверки: ' + (path.relative(ws.path, file) || '.'));
      }
    }
  } catch (error) {
    if (error.status === 409) throw error;
    fail('Не удалось получить полный снимок проекта без Git: ' + (error.code ?? 'ошибка чтения'));
  }
  if ((await plainFolderIdentity(ws, cwd)).repo !== rootId) fail('Папка проекта подменена при проверке');
  const fingerprint = createHash('sha256').update(JSON.stringify([ws.id, rootId, entries])).digest('hex');
  return { kind: 'plain', head: null, rootId, fingerprint, ...(files && { files: Object.fromEntries(entries) }), ...(counts && { lines: counts }) };
}

export function plainChangedPaths(before, after) {
  if (!before?.rootId || before.rootId !== after?.rootId || !before.files || !after.files) {
    fail('Нужны два полных снимка одного проекта без Git');
  }
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  return [...paths].filter(file => before.files[file] !== after.files[file]);
}

/** A plain project has one physical tree. Only dependency-linked transitions can supersede an accepted snapshot. */
export function finalPlainCandidate(plan, ws) {
  const binding = plan.baselines?.[ws.id];
  if (!isPlainProject(ws) || binding?.kind !== 'plain' || !binding.repo || !binding.tree || !samePath(binding.tree, ws.path)) {
    fail('Нет привязки плана к проекту без Git');
  }
  const all = new Map(plan.nodes.map(node => [node.id, node]));
  const group = plan.nodes.filter(node => node.workspaceId === ws.id);
  if (!group.length || all.size !== plan.nodes.length) fail('Неоднозначный состав плана проекта без Git');
  const preceding = new Map();
  function ancestors(node, visiting = new Set()) {
    if (preceding.has(node.id)) return preceding.get(node.id);
    if (visiting.has(node.id)) fail('Циклическая зависимость в плане');
    visiting.add(node.id);
    const ids = new Set();
    for (const id of node.dependencies ?? []) {
      const dep = all.get(id);
      if (dep?.state !== 'accepted') fail('Нет принятого результата зависимости ' + id);
      ids.add(id);
      for (const ancestor of ancestors(dep, visiting)) ids.add(ancestor);
    }
    visiting.delete(node.id);
    preceding.set(node.id, ids);
    return ids;
  }
  const result = node => node.evidence.candidates[0];
  for (const node of group) {
    const base = node.plainBaseline;
    const candidate = node.evidence?.candidates?.[0];
    if (node.state !== 'accepted' || node.unknown || node.clarification || node.kind || !['write', 'read'].includes(node.access) ||
        node.evidence?.candidates?.length !== 1 || candidate?.kind !== 'plain' || candidate.head !== null ||
        !candidate.cwd || !samePath(candidate.cwd, ws.path) || !candidate.fingerprint || candidate.rootId !== binding.repo ||
        base?.kind !== 'plain' || base.head !== null || !base.fingerprint || base.rootId !== binding.repo) {
      fail('Не подтверждён снимок узла ' + node.id + ' для проекта без Git');
    }
    if (node.access === 'read' && base.fingerprint !== candidate.fingerprint) fail('Изменение в узле чтения ' + node.id);
    if (node.access === 'write' && base.fingerprint === candidate.fingerprint) fail('Нет изменений для узла записи ' + node.id);
    ancestors(node);
  }
  const writers = group.filter(node => node.access === 'write').sort((a, b) => preceding.get(a.id).size - preceding.get(b.id).size);
  const last = result(writers.at(-1) ?? group[0]);
  for (const node of group) {
    const prior = writers.filter(writer => preceding.get(node.id).has(writer.id));
    if (node.access === 'write' && prior.length !== writers.indexOf(node)) fail('Записи в одной папке требуют последовательных зависимостей');
    if (prior.length && result(prior.at(-1)).fingerprint !== node.plainBaseline.fingerprint) {
      fail('Входной снимок узла ' + node.id + ' не совпадает с результатом зависимости');
    }
    if (node.access === 'read') {
      const next = writers.find(writer => preceding.get(writer.id).has(node.id));
      if (result(node).fingerprint !== (next?.plainBaseline.fingerprint ?? last.fingerprint)) fail('Устарел снимок узла чтения ' + node.id);
    }
  }
  return { cwd: ws.path, kind: 'plain', head: null, rootId: last.rootId, fingerprint: last.fingerprint };
}

export function verifyPlainCheck(candidate, checks, command) {
  const receipt = checks?.find(check => check.kind === 'plain' && check.commandDigest);
  if (!command && !receipt) return;
  if (!command || !receipt?.ok || receipt.state !== 'passed' || receipt.code !== 0 || receipt.head !== null ||
      receipt.fingerprint !== candidate.fingerprint || !receipt.cwd || !samePath(receipt.cwd, candidate.cwd) ||
      receipt.rootId && receipt.rootId !== candidate.rootId ||
      receipt.commandDigest !== createHash('sha256').update(command).digest('hex')) {
    fail('Проверка проекта не соответствует текущему снимку или команде');
  }
}

export async function verifyPlainResult(plan, ws, command, exclude = [], snapshot) {
  if (!isPlainProject(ws)) fail('Регистрация папки изменилась');
  const result = finalPlainCandidate(plan, ws);
  const actual = snapshot ?? await plainFolderEvidence(ws, result.cwd, exclude);
  if (actual.rootId !== result.rootId || actual.fingerprint !== result.fingerprint) fail('Снимок папки изменился после приёмки');
  for (const node of plan.nodes) if (node.workspaceId === ws.id && node.access === 'write') {
    assertPlainPaths(node.writePaths ?? [], exclude);
    verifyPlainCheck(node.evidence.candidates[0], node.evidence.checks, command);
  }
  return result;
}
