import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { git as runGit, isService } from './git.js';
import { candidateEvidence, parentBaseline } from './orchestration-evidence.js';
import { gitIdentity } from './work-routing.js';
import { overlaps, portableKey } from './write-scope.js';

const MAX_FILES = 1024;
const git = (cwd, args, options) => runGit(cwd, ['-c', 'core.hooksPath=/dev/null', ...args], options);
const MAX_BYTES = 64 * 1024 * 1024;
const fail = (message) => { throw Object.assign(new Error(message), { status: 409 }); };
const paths = (stdout) => stdout.split('\0').filter(Boolean);

function artifact(file, exclude) {
  return isService(file, exclude) || /(?:^|\/)(?:\.git[^/]*\.bak|\.ssh|\.aws|\.gnupg|\.kube|\.gigacode|\.superpowers|node_modules|harness\.config\.local\.json|\.npmrc|\.netrc|\.env(?:$|[./])|credentials(?:[.-][^/]*)?(?:$|\/)|secrets?(?:[.-][^/]*)?(?:$|\/)|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.|$))/i.test(file)
    || /\.(?:key|pem|p12|pfx|jks|keystore)$/i.test(file);
}

export function assertTransferablePaths(files, exclude) {
  for (const file of files) {
    if (artifact(file, exclude)) fail(`Закрытый или служебный путь в проверяемой области: ${file}`);
  }
}

function containsCredential(data) {
  const text = data.toString('utf8');
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:live|proj)-[A-Za-z0-9_-]{16,}|AKIA[A-Z\d]{16})\b/.test(text);
}

async function statOrMissing(p) {
  return fs.lstat(p).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
}

async function parent(root, relative, create = false) {
  let current = root;
  for (const segment of relative.split('/').slice(0, -1)) {
    current = path.join(current, segment);
    const stat = await statOrMissing(current);
    if (!stat && !create) return false;
    if (!stat) await fs.mkdir(current);
    else if (!stat.isDirectory() || stat.isSymbolicLink()) fail(`Родитель пути ${relative} не является обычной папкой`);
  }
  return true;
}

async function readFile(root, relative, budget) {
  if (!await parent(root, relative)) return null;
  const filename = path.join(root, relative);
  const stat = await statOrMissing(filename);
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink()) fail(`Необычный тип файла: ${relative}`);
  if (stat.size > budget) fail('Суммарный снимок превышает 64 МиБ');
  const handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || stat.ino !== opened.ino || stat.dev !== opened.dev || stat.size !== opened.size) fail(`Файл изменился при открытии: ${relative}`);
    const data = Buffer.alloc(stat.size);
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) fail(`Файл изменился при чтении: ${relative}`);
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (opened.size !== after.size || opened.mtimeMs !== after.mtimeMs || opened.ctimeMs !== after.ctimeMs) fail(`Файл изменился при чтении: ${relative}`);
    if (containsCredential(data)) fail(`Проверьте содержимое ${relative}: обнаружен маркер ключа или учётных данных`);
    return { data, mode: stat.mode & 0o111 ? 0o755 : 0o644 };
  } finally { await handle.close(); }
}

function trackedPaths(stdout) {
  const fields = paths(stdout);
  const modes = new Map();
  for (let i = 0; i < fields.length; i += 2) {
    const match = fields[i].match(/^:(\d{6}) (\d{6}) [a-f0-9]+ [a-f0-9]+ [ADMT]$/);
    if (!match || !fields[i + 1]) fail('Не удалось определить тип изменения Git');
    modes.set(fields[i + 1], { old: match[1], next: match[2] });
  }
  return modes;
}

async function ignored(cwd) {
  const list = await git(cwd, ['ls-files', '--cached', '--others', '--ignored', '--exclude-standard', '-z']);
  return new Set(paths(list.stdout));
}

function changeDigest({ content, existed }) {
  return createHash('sha256').update(JSON.stringify([existed, content?.mode ?? null]))
    .update(content?.data ?? '').digest('hex');
}

export function integrationManifest(changes) {
  return Object.fromEntries([...changes].sort((a, b) => a.file.localeCompare(b.file))
    .map((change) => [change.file, changeDigest(change)]));
}

async function scopedIndex(cwd) {
  const work = ['--no-optional-locks', 'diff', '--name-only', '--no-renames', '--ignore-submodules=none', '-z'];
  const [staged, unstaged, flags] = await Promise.all([
    git(cwd, [...work, '--cached', '--']), git(cwd, [...work, '--']),
    git(cwd, ['--no-optional-locks', 'ls-files', '-v', '-z']),
  ]);
  if (paths(flags.stdout).some((item) => !item.startsWith('H '))) fail('Индекс содержит скрытые или непроверяемые записи');
  const stagedPaths = new Set(paths(staged.stdout));
  if (paths(unstaged.stdout).some((file) => stagedPaths.has(file))) fail('Частично staged файл имеет разные версии в индексе и рабочем дереве');
  return stagedPaths;
}

export async function verifyIntegrationSources({ repo, base, baseRef, sources, exclude, allowCommits }) {
  const identity = await gitIdentity(repo);
  // A separately fetched plan is pinned to one immutable commit per target. The
  // primary checkout and the cached remote ref can both move while workers run.
  const anchor = baseRef?.kind === 'git'
    ? baseRef.repo === identity.repo && baseRef.tree === identity.tree && baseRef.tips.some(t => t.head === base) &&
      (await git(repo, ['rev-parse', '--verify', '--end-of-options', base + '^{commit}'])).stdout.trim()
    : baseRef ? (await git(repo, ['rev-parse', '--verify', '--end-of-options', 'refs/heads/' + baseRef + '^{commit}'])).stdout.trim()
    : await parentBaseline(repo);
  if (anchor !== base) fail('HEAD репозитория изменился после допуска плана');
  for (const source of sources) {
    const actual = await gitIdentity(source.cwd);
    if (actual.repo !== identity.repo || actual.tree !== source.tree || source.base !== base) {
      fail(`Не подтверждены репозиторий, рабочее дерево или общая база для ${source.id}`);
    }
    if (source.head !== base) {
      if (!allowCommits) fail(`Коммиты в ${source.id} запрещены настройкой workerMayCommit`);
      const ancestry = await git(source.cwd, ['merge-base', '--is-ancestor', base, source.head], { ok: [0, 1] });
      if (ancestry.code !== 0) fail(`HEAD ${source.id} не наследует общий базовый коммит`);
    }
    const now = await candidateEvidence(source.cwd, exclude);
    if (now.head !== source.head || now.fingerprint !== source.fingerprint) fail(`Снимок ${source.id} устарел`);
  }
}


export async function collectIntegration({ repo, base, baseRef, sources, exclude, allowCommits, reconcile = false }) {
  const context = sources.map(({ id, cwd }) => `${id} (${cwd})`).join(', ');
  const reason = (error) => fail(`${error.message}. Источники: ${context}`);
  const verifySources = () => verifyIntegrationSources({ repo, base, baseRef, sources, exclude, allowCommits }).catch(reason);

  await verifySources();
  const changes = new Map();
  const parts = [];
  let sharedFiles = false;
  let count = 0;
  let bytes = 0;
  try {
    for (const source of sources) {
      const group = [];
      parts.push({ source, changes: group });
      const cwd = source.cwd;
      const [tracked, untracked, ignore, staged] = await Promise.all([
        git(cwd, ['--no-optional-locks', 'diff', '--raw', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '-z', base, '--']),
        git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']),
        ignored(cwd),
        source.writePaths || reconcile ? scopedIndex(cwd) : null,
      ]);
      const scope = source.writePaths?.map((entry) => process.platform === 'win32' ? portableKey(entry) : entry);
      const owns = (file) => {
        const key = process.platform === 'win32' ? portableKey(file) : file;
        return scope?.some((entry) => key === entry || key.startsWith(entry + '/'));
      };
      const inherited = new Map(Object.entries(source.inherited ?? {}));
      const modes = trackedPaths(tracked.stdout);
      for (const file of new Set([...modes.keys(), ...paths(untracked.stdout)])) {
        const key = portableKey(file);
        if (artifact(file, exclude) || ignore.has(file)) {
          if (scope) fail(`Закрытый или служебный путь в проверяемой области: ${file}`);
          continue;
        }
        if (scope && !owns(file) && !inherited.has(file)) fail(`Файл вне заявленных путей записи: ${file}`);
        const oldMode = modes.get(file)?.old ?? '000000';
        const newMode = modes.get(file)?.next ?? '000000';
        if (![oldMode, newMode].every((mode) => ['000000', '100644', '100755'].includes(mode))) fail(`Необычный тип файла Git: ${file}`);
        if (process.platform === 'win32' && oldMode !== newMode && newMode === '100755') fail(`Режим исполняемого файла нельзя перенести без записи в индекс: ${file}`);
        if (process.platform === 'win32' && oldMode === '100755' && newMode === '100644') fail(`Режим исполняемого файла нельзя перенести без записи в индекс: ${file}`);
        const overlap = [...changes.keys()].find((prior) => overlaps(key, prior));
        if (overlap && !(reconcile && changes.get(overlap).file === file)) fail(`Пересечение путей ${changes.get(overlap).file} и ${file}`);
        if (overlap) sharedFiles = true;
        if (++count > MAX_FILES) fail('Суммарный снимок превышает 1024 файла');
        const content = await readFile(cwd, file, MAX_BYTES - bytes);
        if (content && process.platform === 'win32' && oldMode === '100755' && newMode === '100755') content.mode = 0o755;
        bytes += content?.data.length ?? 0;
        const change = { file, content, existed: oldMode !== '000000' };
        if (inherited.has(file) && !owns(file) && (staged?.has(file) || inherited.get(file) !== changeDigest(change))) {
          fail(`Производный исполнитель изменил файл контрольного снимка вне своей области: ${file}`);
        }
        inherited.delete(file);
        group.push(change);
        changes.set(key, change);
      }
      for (const [file] of inherited) if (!owns(file)) fail(`Из производного дерева исчез файл контрольного снимка: ${file}`);
    }
  } catch (error) { reason(error); }
  await verifySources();
  return { changes: [...changes.values()], parts, sharedFiles, verifySources };
}

export async function applyIntegration(cwd, changes) {
  for (const { file, content, existed } of changes) {
    if (!await parent(cwd, file, !!content)) fail(`В интеграционном дереве отсутствует родитель ${file}`);
    const filename = path.join(cwd, file);
    const previous = await statOrMissing(filename);
    if (!!previous !== existed) fail(`Целевой путь ${file} изменился относительно базового дерева`);
    if (previous && (!previous.isFile() || previous.isSymbolicLink())) fail(`Целевой путь ${file} занят необычным объектом`);
    if (!content) {
      if (previous) await fs.unlink(filename);
    } else {
      if (previous) await fs.unlink(filename);
      await fs.writeFile(filename, content.data, { flag: 'wx', mode: content.mode });
    }
  }
  const ignore = await ignored(cwd);
  const newlyIgnored = changes.find(({ file, content }) => content && ignore.has(file));
  if (newlyIgnored) fail(`После объединения файл ${newlyIgnored.file} стал игнорируемым`);
}

// Materialize only audited blobs. The source index, refs and checkout are never used as scratch space.
async function snapshotCommit(cwd, base, changes, scratch, name, original = base, sourceCwd = cwd) {
  const indexFile = path.join(scratch, 'index');
  const index = (args) => git(cwd, ['--literal-pathspecs', ...args], { indexFile });
  await index(['read-tree', base]);
  const blob = path.join(scratch, 'content');
  for (const { file, content } of changes) {
    if (!content) {
      await index(['update-index', '--force-remove', '--', file]);
      continue;
    }
    await fs.writeFile(blob, content.data);
    const sha = (await git(sourceCwd, ['hash-object', '-w', '--path=' + file, '--', blob])).stdout.trim();
    const mode = content.mode === 0o755 ? '100755' : '100644';
    await index(['update-index', '--add', '--cacheinfo', mode, sha, file]);
  }
  const tree = (await index(['write-tree'])).stdout.trim();
  if ((await git(cwd, ['rev-parse', original + '^{tree}'])).stdout.trim() === tree) return original;
  return integrationCommit(cwd, tree, [original], name);
}

async function integrationCommit(cwd, tree, parents, name) {
  return (await git(cwd, ['-c', 'user.name=Harness', '-c', 'user.email=harness@localhost',
    'commit-tree', tree, ...[...new Set(parents)].flatMap((sha) => ['-p', sha]), '-m', name])).stdout.trim();
}

async function detachedGitDir(cwd) {
  const { stdout } = await git(cwd, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']);
  const [dir, common] = stdout.trimEnd().split(/\r?\n/);
  if (!path.relative(await fs.realpath(common), await fs.realpath(dir)) ||
    (await git(cwd, ['symbolic-ref', '-q', 'HEAD'], { ok: [0, 1] })).code !== 1) fail('Для интеграции требуется отдельное дерево без ветки');
  return dir;
}

export async function reconcileIntegration(cwd, base, captured) {
  const target = await gitIdentity(cwd);
  if (captured.parts.length < 2 || new Set(captured.parts.map(({ source }) => source.tree)).size !== captured.parts.length ||
      (await gitIdentity(captured.parts[0].source.cwd)).repo !== target.repo ||
      captured.parts.some(({ source }) => source.tree === target.tree) ||
      await parentBaseline(cwd) !== base) fail('Для объединения требуется отдельное чистое дерево без ветки на общей базе');
  const dir = await detachedGitDir(cwd);
  const drivers = await git(cwd, ['config', '--name-only', '--get-regexp', '^merge\\..*\\.driver$'], { ok: [0, 1] });
  if (drivers.code === 0) fail('Настроен внешний merge-драйвер Git. Автоматическое объединение остановлено.');
  const scratch = await fs.mkdtemp(path.join(dir, 'integration-'));
  const contributors = [];
  const conflicts = new Set();
  const markerWidths = new Map();
  const files = captured.changes.map(({ file }) => file);
  const attributePaths = files.length ? files.join('\0') + '\0' : '';
  const versions = new Map();
  const identicalPaths = new Set();
  const mentions = new Map();
  for (const { changes } of captured.parts) for (const { file } of changes) mentions.set(file, (mentions.get(file) ?? 0) + 1);
  const hunks = [];
  let hunksTruncated = false;
  try {
    let head;
    for (const { source, changes } of captured.parts) {
      const snapshot = await snapshotCommit(cwd, base, changes, scratch, source.id, source.head, source.cwd);
      for (const change of changes) {
        const version = changeDigest(change);
        const previous = versions.get(change.file);
        if (previous === version) identicalPaths.add(change.file);
        else if (previous !== undefined) identicalPaths.delete(change.file);
        versions.set(change.file, previous === undefined || previous === version ? version : null);
        if (mentions.get(change.file) > 1) {
          if (hunks.length >= 32) { hunksTruncated = true; continue; }
          const diff = await git(cwd, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
            '--unified=0', base, snapshot, '--', change.file]);
          const ranges = [];
          for (const m of diff.stdout.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)) {
            if (ranges.length === 16) { hunksTruncated = true; break; }
            ranges.push({ start: Number(m[1]), count: Number(m[2] ?? 1) });
          }
          hunks.push({ nodeId: source.id, path: change.file, ranges });
        }
      }
      contributors.push({ nodeId: source.id, head: source.head, snapshot });
      if (!head) { head = snapshot; continue; }
      // A repository merge driver may discard a side or execute a command. Only use Git's built-in text/binary handling.
      for (const ref of [head, snapshot, base, null]) {
        const { stdout } = await git(cwd, ['check-attr', ...(ref ? ['--source=' + ref] : []), '--stdin', '-z',
          'merge', 'conflict-marker-size'], { input: attributePaths });
        const attrs = stdout.split('\0').slice(0, -1);
        for (let i = 0; i < attrs.length; i += 3) {
          const [file, attribute, value] = attrs.slice(i, i + 3);
          if (attribute === 'merge' && !['unspecified', 'unset', 'set', 'text', 'binary'].includes(value)) {
            fail('Для интеграции требуется стандартное трёхстороннее слияние Git');
          }
          if (attribute === 'conflict-marker-size') {
            const width = Number.parseInt(value, 10);
            if (width > 0 && width < (markerWidths.get(file) ?? 7)) markerWidths.set(file, width);
          }
        }
      }
      const result = await git(cwd, ['-c', 'merge.default=text', 'merge-tree', '--write-tree', '--no-messages',
        '--name-only', '-z', '--merge-base=' + base, head, snapshot], { ok: [0, 1] });
      const [tree, ...unmerged] = paths(result.stdout);
      if (result.code && !unmerged.length) fail('Git не сообщил пути конфликта');
      for (const file of unmerged) conflicts.add(file);
      head = await integrationCommit(cwd, tree, [head, snapshot], 'Integration candidate');
    }
    await captured.verifySources();
    const names = paths((await git(cwd, ['diff', '--name-only', '--no-renames', '-z', base, head])).stdout);
    if ([...names, ...conflicts].some((file) => !versions.has(file))) fail('Git создал путь вне проверенного набора изменений');
    if (await parentBaseline(cwd) !== base) fail('Интеграционное дерево изменилось до подготовки результата');
    await git(cwd, ['checkout', '--detach', head]);
    const kind = conflicts.size ? 'text_conflict' : identicalPaths.size ? 'identical_edits' : 'merged';
    return { kind, mergeKind: kind, base, head, contributors, paths: files, conflicts: [...conflicts], hunks, hunksTruncated,
      markerWidths: Object.fromEntries([...conflicts].filter((file) => markerWidths.has(file)).map((file) => [file, markerWidths.get(file)])),
      ...(identicalPaths.size && { identicalPaths: [...identicalPaths] }) };
  } finally { await fs.rm(scratch, { recursive: true, force: true }); }
}

export async function sealIntegration(cwd, outcome, candidate, changes, exclude, maxRepairs = 2, beforeMove, choice) {
  const dir = await detachedGitDir(cwd);
  if (candidate.head !== outcome.head) fail('Изменился закреплённый HEAD интеграции');
  const dirty = paths((await git(cwd, ['diff', '--name-only', '--no-renames', '-z', 'HEAD'])).stdout);
  dirty.push(...paths((await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])).stdout));
  if (dirty.some((file) => !outcome.paths.includes(file))) fail('Исправление вышло за границы файлов интеграции');
  if (outcome.kind === 'text_conflict') {
    const keep = choice?.paths ?? [];
    if (choice && (choice.head !== candidate.head || !Array.isArray(keep) || new Set(keep).size !== keep.length ||
        keep.some((file) => !outcome.conflicts.includes(file) || dirty.includes(file)))) {
      fail('Выбор версии должен относиться к неизменённому конфликтному файлу текущего HEAD интеграции');
    }
    const changed = new Map(changes.map(({ file, content }) => [file, content]));
    for (const file of outcome.conflicts) {
      const edited = dirty.includes(file);
      if (!edited && !keep.includes(file)) fail('Остались неразрешённые конфликты объединения');
      const content = changed.has(file) ? changed.get(file) : await readFile(cwd, file, MAX_BYTES);
      const width = Object.hasOwn(outcome.markerWidths ?? {}, file) ? outcome.markerWidths[file] : 7;
      // Retain the lower bound from preparation even if the repair edited its attributes.
      const markers = new RegExp('^(?:<{' + width + ',}|\\|{' + width + ',}|={' + width + ',}|>{' + width + ',})(?: |\\r?$)', 'm');
      if (content && markers.test(content.data.toString('utf8'))) fail('Остались неразрешённые конфликты объединения');
    }
  }
  if (!dirty.length) {
    if (outcome.kind === 'text_conflict' && (await candidateEvidence(cwd, exclude)).fingerprint !== candidate.fingerprint) {
      fail('Снимок выбора версии устарел');
    }
    return candidate.head;
  }
  if ((outcome.repairs ?? 0) >= maxRepairs) fail('Исчерпаны попытки исправления интеграции');
  const scratch = await fs.mkdtemp(path.join(dir, 'integration-'));
  try {
    const snapshot = await snapshotCommit(cwd, outcome.base, changes, scratch, 'Verified repair files');
    const tree = (await git(cwd, ['rev-parse', snapshot + '^{tree}'])).stdout.trim();
    const head = await integrationCommit(cwd, tree, [candidate.head], 'Integration repair');
    if ((await candidateEvidence(cwd, exclude)).fingerprint !== candidate.fingerprint) fail('Снимок исправления устарел');
    beforeMove?.({ from: candidate.head, head });
    await git(cwd, ['read-tree', tree]);
    await git(cwd, ['update-ref', '--no-deref', 'HEAD', head, candidate.head]);
    if (await parentBaseline(cwd) !== head) fail('Рабочее дерево не совпадает с зафиксированным исправлением');
    return head;
  } finally { await fs.rm(scratch, { recursive: true, force: true }); }
}

export async function completedRepair(cwd, integration) {
  const pending = integration.pendingHead;
  if (!pending || pending.from !== integration.outcome.head || await parentBaseline(cwd) !== pending.head ||
    (await git(cwd, ['symbolic-ref', '-q', 'HEAD'], { ok: [0, 1] })).code !== 1) return false;
  return (await git(cwd, ['rev-parse', '--verify', 'HEAD^'])).stdout.trim() === pending.from;
}

export async function recoverPreparedIntegration({ repo, integration, exclude, allowCommits }) {
  const { base, sources, cwd, outcome, initialCheck, phase } = integration;
  if (!['prepared', 'checked'].includes(phase)) return false;
  await verifyIntegrationSources({ repo, base, baseRef: integration.baseRef, sources, exclude, allowCommits });
  if ((await gitIdentity(cwd)).repo !== (await gitIdentity(repo)).repo || await parentBaseline(cwd) !== outcome.head ||
    (await git(cwd, ['symbolic-ref', '-q', 'HEAD'], { ok: [0, 1] })).code !== 1) return false;
  return phase === 'prepared' || initialCheck?.head === outcome.head &&
    initialCheck.commandDigest === integration.commandDigest && initialCheck.fingerprint === (await candidateEvidence(cwd, exclude)).fingerprint;
}
