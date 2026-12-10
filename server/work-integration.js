import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { git, isService } from './git.js';
import { candidateEvidence, parentBaseline } from './orchestration-evidence.js';
import { gitIdentity } from './work-routing.js';

const MAX_FILES = 1024;
const MAX_BYTES = 64 * 1024 * 1024;
const fail = (message) => { throw Object.assign(new Error(message), { status: 409 }); };
const paths = (stdout) => stdout.split('\0').filter(Boolean);

function portableKey(file) {
  const segments = file.split('/');
  if (segments.some((part) => !part || part === '.' || part === '..' || /[\u0000-\u001f\ufffd<>:"\\|?*]|[ .]$/.test(part)
    || /^\.(?:git)(?:~\d+)?$/i.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    fail('Снимок содержит непереносимый путь');
  }
  return segments.map((part) => part.normalize('NFC').toLowerCase()).join('/');
}

function artifact(file, exclude) {
  return isService(file, exclude) || /(?:^|\/)(?:\.git[^/]*\.bak|\.ssh|\.aws|\.gnupg|\.kube|\.gigacode|\.superpowers|node_modules|harness\.config\.local\.json|\.npmrc|\.netrc|\.env(?:$|[./])|credentials(?:[.-][^/]*)?(?:$|\/)|secrets?(?:[.-][^/]*)?(?:$|\/)|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.|$))/i.test(file)
    || /\.(?:key|pem|p12|pfx|jks|keystore)$/i.test(file);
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

export async function collectIntegration({ repo, base, sources, exclude, allowCommits }) {
  const identity = await gitIdentity(repo);
  const context = sources.map(({ id, cwd }) => `${id} (${cwd})`).join(', ');
  const reason = (error) => fail(`${error.message}. Источники: ${context}`);
  async function verifySources() {
    try {
      if (await parentBaseline(repo) !== base) fail('HEAD репозитория изменился после допуска плана');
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
    } catch (error) { reason(error); }
  }

  await verifySources();
  const changes = new Map();
  let bytes = 0;
  try {
    for (const source of sources) {
      const cwd = source.cwd;
      const [tracked, untracked, ignore] = await Promise.all([
        git(cwd, ['diff', '--raw', '--no-renames', '--no-ext-diff', '--no-textconv', '-z', base, '--']),
        git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']),
        ignored(cwd),
      ]);
      const modes = trackedPaths(tracked.stdout);
      for (const file of new Set([...modes.keys(), ...paths(untracked.stdout)])) {
        const key = portableKey(file);
        if (artifact(file, exclude) || ignore.has(file)) continue;
        const oldMode = modes.get(file)?.old ?? '000000';
        const newMode = modes.get(file)?.next ?? '000000';
        if (![oldMode, newMode].every((mode) => ['000000', '100644', '100755'].includes(mode))) fail(`Необычный тип файла Git: ${file}`);
        if (process.platform === 'win32' && oldMode !== newMode && newMode === '100755') fail(`Режим исполняемого файла нельзя перенести без записи в индекс: ${file}`);
        if (process.platform === 'win32' && oldMode === '100755' && newMode === '100644') fail(`Режим исполняемого файла нельзя перенести без записи в индекс: ${file}`);
        const overlap = [...changes.keys()].find((prior) => key === prior || key.startsWith(prior + '/') || prior.startsWith(key + '/'));
        if (overlap) fail(`Пересечение путей ${changes.get(overlap).file} и ${file}`);
        if (changes.size >= MAX_FILES) fail('Суммарный снимок превышает 1024 файла');
        const content = await readFile(cwd, file, MAX_BYTES - bytes);
        bytes += content?.data.length ?? 0;
        changes.set(key, { file, content, existed: oldMode !== '000000' });
      }
    }
  } catch (error) { reason(error); }
  await verifySources();
  return { changes: [...changes.values()], verifySources };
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
