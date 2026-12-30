import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { samePath } from './workspace-paths.js';
import { historicalSddLayout, MAX_SDD_FILE_BYTES, MAX_SDD_TOTAL_BYTES, validDocumentPath } from './sdd-artifacts.js';

const exec = promisify(execFile);
const digest = value => createHash('sha256').update(value).digest('hex');
const invalid = message => { throw Object.assign(new Error(message), { status: 409 }); };
const maxMetadata = 64 * 1024;
const maxSchemas = 128 * 1024;
const maxEntries = 48;
const metadata = '.openspec.yaml';
const required = ['proposal.md', 'design.md', 'tasks.md'];
const identifier = /^[a-z0-9][a-z0-9_-]{0,79}$/i;
const repoName = /^[a-z0-9][a-z0-9._-]{0,99}$/i;
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const spec = /^specs\/([a-z0-9][a-z0-9_-]{0,79})\/spec\.md$/i;
const artifactPath = name => required.includes(name) || spec.test(name) && name.startsWith('specs/') && name.endsWith('/spec.md');
const safeName = name => identifier.test(name) && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name);

export function localGit(cwd) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  Object.assign(env, { GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' });
  return async (...args) => {
    try {
      const maxBuffer = args[0] === 'cat-file' && args[1] === 'blob' ? MAX_SDD_FILE_BYTES : maxMetadata + 1024;
      // Resolve Git outside the selected checkout, including on Windows.
      const { stdout } = await exec('git', ['--no-replace-objects', '--no-lazy-fetch', '--no-pager', '-C', cwd, ...args], {
        cwd: import.meta.dirname, env, encoding: 'buffer', maxBuffer, timeout: 5000, windowsHide: true,
      });
      return stdout;
    } catch {
      invalid('Не удалось прочитать локальный Git-объект внешнего OpenSpec change');
    }
  };
}

function utf8(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { invalid('Внешний комплект OpenSpec должен быть текстом UTF-8'); }
}

async function tree(git, oid, paths = [], recursive = false) {
  const listing = await git('ls-tree', '-z', ...(recursive ? ['-r', '-t'] : []), oid, '--', ...paths);
  const entries = utf8(listing).split('\0').slice(0, -1).map(row => {
    const match = /^(\d{6}) (blob|tree|commit) ([0-9a-f]+)\t([^\r\n]+)$/u.exec(row);
    if (!match || !objectId.test(match[3])) invalid('Некорректное дерево Git внешнего OpenSpec change');
    return { mode: match[1], type: match[2], oid: match[3], path: match[4] };
  });
  if (entries.length > maxEntries || new Set(entries.map(entry => entry.path.toLowerCase())).size !== entries.length) {
    invalid('Внешний комплект OpenSpec слишком велик или содержит неоднозначные пути');
  }
  return entries;
}

function directory(entry) {
  if (entry?.mode !== '040000' || entry.type !== 'tree') invalid('Нужен обычный каталог внешнего OpenSpec change');
  return entry.oid;
}

async function blob(git, entry, max) {
  if (entry.mode !== '100644' || entry.type !== 'blob') invalid('Внешний комплект OpenSpec требует обычные текстовые файлы');
  const size = Number(utf8(await git('cat-file', '-s', entry.oid)).trim());
  if (!Number.isSafeInteger(size) || size <= 0 || size > max) invalid('Артефакт внешнего OpenSpec пуст или превышает лимит');
  const bytes = await git('cat-file', 'blob', entry.oid);
  const oid = createHash(entry.oid.length === 40 ? 'sha1' : 'sha256')
    .update('blob ' + size + '\0').update(bytes).digest('hex');
  const text = utf8(bytes);
  if (bytes.length !== size || oid !== entry.oid || !text.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(text)) {
    invalid('Артефакт внешнего OpenSpec повреждён или содержит нетекстовые данные');
  }
  return { path: entry.path, sha256: digest(bytes), size, text };
}

async function pinnedSchemas(git, openspec) {
  const [folder] = await tree(git, openspec, ['schemas']);
  if (!folder) return [];
  const schemas = [];
  let remaining = maxSchemas;
  for (const group of await tree(git, directory(folder))) {
    if (group.type !== 'tree' || !safeName(group.path)) continue;
    const [file] = await tree(git, directory(group), ['schema.yaml']);
    if (!file) continue;
    const { text, size } = await blob(git, file, Math.min(remaining, maxMetadata));
    schemas.push({ name: group.path, text });
    remaining -= size;
  }
  return schemas;
}

async function inventory(git, commit, change, root, referencePaths = []) {
  const [openspec] = await tree(git, commit, ['openspec']);
  const open = await tree(git, directory(openspec), ['changes']);
  const changes = directory(open.find(entry => entry.path === 'changes'));
  const [selected] = await tree(git, changes, [change]);
  const entries = await tree(git, directory(selected), [], true);
  const dirs = entries.filter(entry => entry.type === 'tree');
  const files = entries.filter(entry => entry.type !== 'tree');
  if (dirs.some(entry => entry.mode !== '040000' || !files.some(file => file.path.startsWith(entry.path + '/'))) ||
      files.some(entry => entry.path !== metadata && !entry.path.endsWith('.md'))) {
    invalid('Нужен полный стандартный комплект или подтверждённая схема OpenSpec только с Markdown-документами');
  }
  const paths = files.map(entry => entry.path).filter(name => name !== metadata);
  const standard = required.every(name => paths.includes(name)) && paths.some(name => spec.test(name)) &&
    paths.every(name => artifactPath(name) && (!spec.test(name) || safeName(spec.exec(name)[1])));
  if (!Array.isArray(referencePaths) || referencePaths.length > paths.length || (standard && referencePaths.length)) {
    invalid('Укажите только справочные документы вне схемы OpenSpec в referencePaths.');
  }
  const contents = [];
  let total = 0;
  for (const entry of files) {
    const limit = entry.path === metadata ? maxMetadata : MAX_SDD_FILE_BYTES;
    const item = await blob(git, entry, Math.min(limit, MAX_SDD_TOTAL_BYTES - total));
    contents.push(item);
    total += item.size;
  }
  // Keep the established offline contract for standard snapshots. Other sets
  // need independent confirmation from the CLI, even if all files are Markdown.
  const layout = standard ? null : await historicalSddLayout({ cwd: root, changeId: change, paths, referencePaths,
    metadata: contents.find(item => item.path === metadata)?.text, schemas: await pinnedSchemas(git, openspec.oid) });
  return { contents, dirs: dirs.map(entry => entry.path), layout };
}

async function physical(git, root, commit, change, { contents, dirs }) {
  try {
    const head = async () => utf8(await git('rev-parse', '--verify', 'HEAD')).trim();
    if (await head() !== commit) return null;
    const base = path.join(root, 'openspec', 'changes', change);
    const directoryPaths = ['', ...dirs];
    for (const dir of [path.join(root, 'openspec'), path.join(root, 'openspec', 'changes'), ...directoryPaths.map(dir => path.join(base, dir))]) {
      if (!(await fs.lstat(dir)).isDirectory() || !samePath(await fs.realpath(dir), dir)) return null;
    }
    for (const dir of directoryPaths) {
      const dirEntries = await fs.readdir(path.join(base, dir));
      const expected = [...dirs, ...contents.map(item => item.path)].filter(file => path.posix.dirname(file) === (dir || '.'))
        .map(file => path.posix.basename(file));
      if (JSON.stringify(dirEntries.sort()) !== JSON.stringify(expected.sort())) return null;
    }
    const result = [];
    for (const item of contents) {
      const file = path.join(base, item.path);
      const initial = await fs.lstat(file, { bigint: true });
      if (!initial.isFile() || initial.nlink !== 1n || initial.size !== BigInt(item.size) || !samePath(await fs.realpath(file), file)) return null;
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      try {
        const current = await handle.stat({ bigint: true });
        if (!current.isFile() || current.nlink !== 1n || current.dev !== initial.dev || current.ino !== initial.ino ||
          current.size !== initial.size || !samePath(await fs.realpath(file), file)) return null;
        const bytes = Buffer.alloc(item.size + 1);
        const { bytesRead } = await handle.read(bytes);
        if (bytesRead !== item.size || digest(bytes.subarray(0, bytesRead)) !== item.sha256) return null;
        result.push({ ...item, text: utf8(bytes.subarray(0, bytesRead)) });
      } finally { await handle.close(); }
    }
    return await head() === commit ? result : null;
  } catch {
    return null;
  }
}

export async function externalGit(workspace) {
  if (!path.isAbsolute(workspace.path) || /^[\\/]{2}/u.test(workspace.path)) invalid('Нужен зарегистрированный локальный Git-проект');
  const root = await fs.realpath(workspace.path);
  if (!samePath(root, workspace.path)) invalid('Путь зарегистрированного Git-проекта изменился');
  const git = localGit(root);
  const top = utf8(await git('rev-parse', '--show-toplevel')).trim();
  if (!samePath(top, root)) invalid('Нужен корень зарегистрированного Git-проекта');
  const commonPath = utf8(await git('rev-parse', '--path-format=absolute', '--git-common-dir')).trim();
  if (!path.isAbsolute(commonPath) || /^[\\/]{2}/u.test(commonPath)) invalid('Нужна локальная база объектов зарегистрированного Git-проекта');
  const common = await fs.realpath(commonPath);
  if (/^[\\/]{2}/u.test(common)) invalid('Нужна локальная база объектов зарегистрированного Git-проекта');
  const objects = path.join(common, 'objects');
  if (!(await fs.lstat(objects)).isDirectory() || !samePath(await fs.realpath(objects), objects)) {
    invalid('Нужна физическая база объектов зарегистрированного Git-проекта');
  }
  const alternate = await fs.lstat(path.join(common, 'objects', 'info', 'alternates')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (alternate) invalid('Внешние базы Git-объектов не разрешены для чтения OpenSpec');
  return { root, common, git };
}

// Standalone specifications in a PR do not require an OpenSpec layout.
// The list of paths comes exclusively from the observed PR comparison.
export async function readPrDocuments(pr, projects, sourceMessageId) {
  const { workspaceId, repositoryName: repository, commit, documents } = pr;
  const project = projects.find(ws => ws.id === workspaceId && ws.isGit && ws.name === repository);
  if (!project || !objectId.test(commit) || !sourceMessageId || !Array.isArray(documents) || !documents.length ||
      documents.length > maxEntries || documents.some(file => !validDocumentPath(file) ||
        /^openspec\/changes\//i.test(file))) invalid('Нужны точные пути документов из PR.');
  const { root, common, git } = await externalGit(project);
  const entries = await tree(git, commit, documents);
  if (entries.length !== documents.length || entries.some(entry => !documents.includes(entry.path))) {
    invalid('Состав документов в коммите PR не совпадает с заявленным.');
  }
  let remaining = MAX_SDD_TOTAL_BYTES;
  const items = [];
  for (const entry of entries) {
    const item = await blob(git, entry, Math.min(remaining, MAX_SDD_FILE_BYTES));
    items.push(item);
    remaining -= item.size;
  }
  const artifacts = items.map(({ path, sha256, size }) => ({ path, sha256, size }));
  const externalSdd = { workspaceId, repository, commit, sourceMessageId, artifacts, source: 'git-object',
    digest: digest(JSON.stringify([workspaceId, root, common, commit, artifacts])) };
  return { externalSdd, artifacts: items.map(({ path, text }) => ({ path, text })) };
}

export async function resolveExternalSdd(reference, projects, sourceMessageId) {
  const { repository, change, branch } = reference;
  let { commitPrefix } = reference;
  if (branch != null && (commitPrefix != null || typeof branch !== 'string' || branch.length > 240 ||
      !/^refs\/(?:heads|remotes)\/[a-z0-9_][a-z0-9_.\/-]*$/i.test(branch) ||
      branch.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock') || part.includes('..')))) {
    invalid('Для локальной ветки укажите полный refs/heads/... или refs/remotes/... без выражений Git');
  }
  if (typeof repository !== 'string' || !repoName.test(repository) || repository.includes('..') || repository.endsWith('.') ||
    typeof change !== 'string' || !safeName(change) || change.toLowerCase() === 'archive' ||
    (!branch && (typeof commitPrefix !== 'string' || !/^[0-9a-f]{7,64}$/.test(commitPrefix))) || !sourceMessageId) {
    invalid('Укажите один внешний репозиторий, OpenSpec change и однозначный SHA коммита длиной от 7 знаков');
  }
  const matches = projects.filter(project => !project.kind && project.isGit &&
    typeof project.name === 'string' && project.name.toLowerCase() === repository.toLowerCase());
  if (matches.length !== 1 || matches[0].name !== repository) invalid('Нужно точное уникальное имя зарегистрированного Git-проекта');
  const workspace = matches[0];
  const { root, common, git } = await externalGit(workspace);
  if (branch) {
    commitPrefix = utf8(await git('show-ref', '--verify', '--hash', branch)).trim();
    if (!objectId.test(commitPrefix)) invalid('Ветка не указывает на один локальный объект');
  }
  const candidates = utf8(await git('rev-parse', '--disambiguate=' + commitPrefix)).trim().split(/\s+/u);
  const [commit] = candidates;
  if (candidates.length !== 1 || !objectId.test(commit) || !commit.startsWith(commitPrefix) ||
    utf8(await git('cat-file', '-t', commit)).trim() !== 'commit') {
    invalid('SHA внешнего OpenSpec должен однозначно указывать на локальный коммит');
  }
  const historical = await inventory(git, commit, change, root, reference.referencePaths);
  const checked = await physical(git, root, commit, change, historical);
  const identity = digest(JSON.stringify([workspace.id, root, common]));
  const layout = historical.layout;
  const documents = (checked ?? historical.contents).filter(item => item.path !== metadata);
  const selected = new Set(layout?.referencePaths);
  const artifacts = documents.filter(item => !selected.has(item.path));
  const references = documents.filter(item => selected.has(item.path));
  const prefix = 'openspec/changes/' + change + '/';
  const describe = ({ path, sha256, size }) => ({ path: prefix + path, sha256, size });
  const externalSdd = { repository, workspaceId: workspace.id, change, commit, sourceMessageId,
    ...(layout && { schemaName: layout.schemaName }),
    digest: digest(JSON.stringify([identity, change, commit, historical.contents.map(({ path, sha256 }) => [path, sha256]),
      ...(layout ? [layout] : [])])),
    artifacts: artifacts.map(describe),
    ...(references.length && { references: references.map(describe) }),
    source: checked ? 'worktree' : 'git-object' };
  return { externalSdd,
    artifacts: artifacts.map(({ text, path }) => ({ path: prefix + path, text,
      ...(layout && { artifactId: layout.files.find(f => f.relativePath === path).artifactId }) })),
    ...(references.length && { references: references.map(({ text, path }) => ({ path: prefix + path, text })) }) };
}
