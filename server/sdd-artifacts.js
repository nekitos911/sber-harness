import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const MAX_SDD_FILE_BYTES = 256 * 1024;
export const MAX_SDD_TOTAL_BYTES = 1024 * 1024;
const MAX_ARTIFACTS = 32;
const changeName = /^[a-z0-9][a-z0-9_-]{0,99}$/u;
const newChangeName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const artifactName = /^[a-z][a-z0-9_-]{0,99}$/u;
const specialInstructions = new Set(['apply', 'archive', 'sync', 'new', 'onboard', 'ff', 'bulk-archive']);
const fail = (message) => { throw Object.assign(new Error(message), { status: 409 }); };
const slash = (value) => value.replaceAll(path.sep, '/');
const identity = (stat) => [stat.dev, stat.ino].map(String).join(':');

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function validPath(value, { glob = false, markdown = true } = {}) {
  if (typeof value !== 'string' || value.length > 512 || (markdown && !/\.md$/iu.test(value))) return false;
  const parts = value.split('/');
  const characters = glob ? /^[\p{L}\p{M}\p{N} _.*-]+$/u : /^[\p{L}\p{M}\p{N} _.-]+$/u;
  return parts.length <= 24 && parts.every((part) => characters.test(part) && !part.startsWith('.') &&
    !/[ .]$/u.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part) &&
    (!part.includes('**') || part === '**'));
}

export function validDocumentPath(value) {
  return validPath(value, { markdown: false }) && /\.(?:md|txt)$/iu.test(value);
}

function lstat(file) {
  return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

// Scope checks reject links even when their target is inside the change.
function scopedStat(root, relative, directory = false) {
  const rootStat = lstat(root);
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink() || fs.realpathSync.native(root) !== root) {
    fail('Корень комплекта SDD изменился или вышел за границы проекта.');
  }
  const parts = relative ? relative.split('/') : [];
  let current = root;
  let stat = rootStat;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    stat = lstat(current);
    if (!stat) return null;
    const expectDir = directory || index < parts.length - 1;
    if (expectDir ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) {
      fail(`Путь SDD содержит ссылку или объект вне разрешённых границ: ${relative}`);
    }
  }
  return stat;
}

function readScoped(root, relative) {
  const stat = scopedStat(root, relative);
  if (!stat) return null;
  if (stat.size > MAX_SDD_FILE_BYTES) fail(`Файл SDD превышает 256 КиБ: ${relative}`);
  const fd = fs.openSync(path.join(root, relative),
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const matches = (current) => current && current.isFile() && current.nlink === 1n &&
      identity(current) === identity(stat) && current.size === stat.size &&
      current.mtimeNs === stat.mtimeNs && current.ctimeNs === stat.ctimeNs;
    if (!matches(fs.fstatSync(fd, { bigint: true }))) fail(`Файл SDD изменился: ${relative}`);
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) fail(`Файл SDD изменился: ${relative}`);
      offset += count;
    }
    if (!matches(fs.fstatSync(fd, { bigint: true })) || !matches(scopedStat(root, relative))) {
      fail(`Файл SDD изменился: ${relative}`);
    }
    return bytes;
  } finally { fs.closeSync(fd); }
}

function pathMatcher(pattern) {
  const expression = pattern.split('/').map((part, index, parts) => part === '**'
    ? '(?:[^/]+/)*'
    : part.replaceAll('.', '\\.').replaceAll('*', '[^/]*') + (index < parts.length - 1 ? '/' : '')).join('');
  return new RegExp('^' + expression + '$', 'u');
}

function changePrefix(plan) {
  return plan.changeId ? 'openspec/changes/' + plan.changeId + '/' : '';
}

function checkPinned(plan) {
  const root = scopedStat(plan.root, '', true);
  if (plan.rootIdentity !== identity(root) || plan.changeDir !== path.join(plan.root, changePrefix(plan).replace(/\/$/u, ''))) {
    fail('Границы комплекта SDD изменились.');
  }
  if (plan.changeId) {
    const change = scopedStat(plan.root, changePrefix(plan).slice(0, -1), true);
    if (plan.changeIdentity && (!change || plan.changeIdentity !== identity(change))) {
      fail('Каталог выбранного изменения SDD был заменён.');
    }
  }
}

function matchingFiles(plan, artifact) {
  const { root } = plan;
  const prefix = changePrefix(plan);
  const { pattern } = artifact;
  if (!pattern.includes('*')) return [pattern];
  const test = (relative) => pathMatcher(artifact.pattern).test(relative);
  const base = pattern.slice(0, pattern.indexOf('*')).split('/').slice(0, -1).join('/');
  const files = [];
  let entries = 0;
  function walk(dir, depth) {
    if (depth > 24) fail('Слишком глубокий каталог артефактов SDD.');
    if (!scopedStat(root, (prefix + dir).replace(/\/$/u, ''), true)) return;
    for (const entry of fs.readdirSync(path.join(root, prefix, dir), { withFileTypes: true })) {
      if (++entries > 10000) fail('Слишком много путей для шаблона артефакта SDD.');
      const relative = dir ? dir + '/' + entry.name : entry.name;
      if (!validPath(relative, { markdown: false })) continue;
      if (entry.isDirectory()) walk(relative, depth + 1);
      else if (test(relative)) files.push(relative);
    }
  }
  walk(base, base ? base.split('/').length : 0);
  return files.sort();
}

function validChangeId(id) {
  return typeof id === 'string' && changeName.test(id) && validPath(id, { markdown: false }) &&
    id !== 'archive';
}

function selectChange(root, { changeId, candidateIds = [] }) {
  const changes = 'openspec/changes';
  const active = scopedStat(root, changes, true)
    ? fs.readdirSync(path.join(root, changes), { withFileTypes: true }) : [];
  const activeNames = new Set(active.filter((entry) => entry.isDirectory() && validChangeId(entry.name)).map((entry) => entry.name));
  if (changeId != null && !validChangeId(changeId)) fail('Некорректный ID изменения OpenSpec.');
  if (!changeId) {
    const matches = [...new Set(candidateIds)].filter((id) => activeNames.has(id));
    if (matches.length !== 1) fail('Укажите ID нужного изменения OpenSpec.');
    [changeId] = matches;
  }
  const relative = changes + '/' + changeId;
  const selected = scopedStat(root, relative, true);
  if (selected && !activeNames.has(changeId)) fail('Укажите точный ID каталога OpenSpec с учётом регистра.');
  if (!selected && !newChangeName.test(changeId)) fail('ID нового изменения OpenSpec должен быть в kebab-case.');
  return { changeId, changeDir: path.join(root, relative), changeIdentity: selected ? identity(selected) : null,
    existing: Boolean(selected) };
}

function executable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile() ? fs.realpathSync.native(file) : null;
  } catch { return null; }
}

function npmLauncher(packageDir, root) {
  try {
    const location = fs.realpathSync.native(packageDir);
    if (inside(root, location)) return null;
    const manifest = JSON.parse(readScoped(location, 'package.json')?.toString('utf8') ?? '{}');
    if (manifest.name !== '@fission-ai/openspec' || manifest.bin?.openspec !== './bin/openspec.js') return null;
    if (scopedStat(location, 'bin/openspec.js')) {
      return { file: process.execPath, args: [path.join(location, 'bin', 'openspec.js')] };
    }
  } catch { return null; }
  return null;
}

function nativeBinary(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const magic = Buffer.alloc(4);
    return fs.readSync(fd, magic) === 4 &&
      ['7f454c46', 'feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca']
        .includes(magic.toString('hex'));
  } finally { fs.closeSync(fd); }
}

function openSpecLauncher(root, env) {
  const win = process.platform === 'win32';
  const envPath = Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? '';
  for (const dir of envPath.split(path.delimiter).map((part) => part.replace(/^"|"$/gu, ''))) {
    if (!path.isAbsolute(dir) || inside(root, dir)) continue;
    const command = executable(path.join(dir, win ? 'openspec.exe' : 'openspec'));
    if (command && inside(root, command)) continue;
    if (command && (win || nativeBinary(command))) return { file: command, args: [] };
    if (!command && !(win && lstat(path.join(dir, 'openspec.cmd'))?.isFile())) continue;
    // Resolve npm's package directly instead of executing a shell launcher.
    const packageDirs = [
      path.join(dir, 'node_modules', '@fission-ai', 'openspec'),
      path.join(dir, '..', '@fission-ai', 'openspec'),
    ];
    if (command && path.basename(command) === 'openspec.js') packageDirs.unshift(path.resolve(command, '..', '..'));
    for (const packageDir of packageDirs) {
      const launcher = npmLauncher(packageDir, root);
      if (launcher) return launcher;
    }
  }
  return null;
}

async function openSpecJson(launcher, env, root, args, signal) {
  const childEnv = { ...env, DO_NOT_TRACK: '1', OPENSPEC_TELEMETRY: '0',
    OPENSPEC_NO_UPDATE_CHECK: '1', OPENSPEC_NO_COMPLETIONS: '1' };
  delete childEnv.NODE_OPTIONS;
  try {
    const { stdout } = await run(launcher.file, [...launcher.args, ...args, '--json'], {
      cwd: root, env: childEnv, signal, shell: false, windowsHide: true, timeout: 10000, maxBuffer: 2 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (error) {
    if (signal?.aborted || error.name === 'AbortError') throw error;
    if (args[0] === 'validate' && error.code === 1) {
      try { return { ...JSON.parse(error.stdout), exitCode: error.code }; } catch {}
    }
    throw new SddCapabilityError('openspec-cli-incompatible', `OpenSpec не вернул ожидаемый JSON для команды ${args[0]}.`);
  }
}

function sameAbsolute(expected, actual) {
  return typeof actual === 'string' && path.isAbsolute(actual) && path.relative(expected, actual) === '';
}

function checkCliScope(payload, plan, reportedDir) {
  if ((payload.root !== undefined && !sameAbsolute(plan.root, payload.root?.path)) ||
      (payload.planningHome !== undefined &&
        (!sameAbsolute(plan.root, payload.planningHome?.root) ||
          !sameAbsolute(path.dirname(plan.changeDir), payload.planningHome?.changesDir))) ||
      (reportedDir !== undefined && !sameAbsolute(plan.changeDir, reportedDir)) ||
      payload.changeName !== plan.changeId || (plan.schemaName && payload.schemaName !== plan.schemaName)) {
    fail('OpenSpec выбрал другой каталог или другую схему изменения.');
  }
}

export class SddCapabilityError extends Error {
  constructor(code, reason, alternative = { kind: 'markdown', example: 'docs/sdd.md' }) {
    super(reason);
    this.name = 'SddCapabilityError';
    this.status = 409;
    this.code = code;
    this.reason = reason;
    this.alternative = alternative;
  }
}

function openSpecQuery(root, env, signal) {
  signal?.throwIfAborted();
  const launcher = openSpecLauncher(root, env);
  if (!launcher) throw new SddCapabilityError('openspec-cli-missing', 'Локальный OpenSpec CLI не найден.');
  return (...args) => openSpecJson(launcher, env, root, args, signal);
}

export function matchSddArtifact(plan, relativePath) {
  if (!validPath(relativePath)) return null;
  checkPinned(plan);
  const hits = plan.artifacts.filter(({ pattern, status }) => status !== 'skipped' && pathMatcher(pattern).test(relativePath));
  if (hits.length !== 1) return null;
  scopedStat(plan.root, changePrefix(plan) + relativePath);
  return hits[0];
}

function scanFiles(plan, { nonempty = false } = {}) {
  checkPinned(plan);
  const files = [];
  const prefix = changePrefix(plan);
  const seen = new Set();
  let total = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const artifact of plan.artifacts) {
    if (artifact.status === 'skipped') continue;
    for (const relativePath of matchingFiles(plan, artifact)) {
      const bytes = readScoped(plan.root, prefix + relativePath);
      if (!bytes) continue;
      total += bytes.length;
      if (total > MAX_SDD_TOTAL_BYTES) fail('Комплект SDD превышает 1 МиБ.');
      let text;
      try { text = decoder.decode(bytes); }
      catch { fail('Документ SDD должен быть текстом UTF-8: ' + relativePath); }
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(text)) fail('Нетекстовые данные SDD: ' + relativePath);
      if (nonempty && !text.trim()) continue;
      if (seen.has(relativePath)) fail(`Путь соответствует нескольким артефактам OpenSpec: ${relativePath}`);
      seen.add(relativePath);
      files.push({ relativePath, digest: createHash('sha256').update(bytes).digest('hex'), artifactId: artifact.id });
    }
  }
  return files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

/** Observe actual files. OpenSpec status is valid only for the digest snapshot that accompanied it. */
export function inspectSddArtifacts(plan) {
  const files = scanFiles(plan, { nonempty: plan.source !== 'openspec-cli' });
  if (plan.source === 'markdown') {
    const complete = files.length > 0;
    return { complete, files, missing: complete ? [] : ['document'], nextArtifactId: complete ? null : 'document',
      artifacts: [{ ...plan.artifacts[0], status: complete ? 'done' : 'ready', missingDeps: [] }] };
  }
  if (plan.source === 'opsx-procedure') {
    const observed = new Set(files.map(({ artifactId }) => artifactId));
    const missing = plan.artifacts.filter(({ id }) => !observed.has(id)).map(({ id }) => id);
    return { complete: false, outputsComplete: !missing.length, files, missing, nextArtifactId: missing.length === 1 ? missing[0] : null,
      artifacts: plan.artifacts };
  }
  const fresh = JSON.stringify(files) === JSON.stringify(plan.observedFiles);
  return { complete: fresh && plan.cliComplete, fresh, files,
    missing: plan.artifacts.filter(({ status }) => status === 'ready' || status === 'blocked').map(({ id }) => id),
    nextArtifactId: fresh ? plan.artifacts.find(({ status }) => status === 'ready')?.id ?? null : null,
    artifacts: plan.artifacts };
}

function readStatus(status, plan) {
  if (!status || typeof status !== 'object') fail('OpenSpec вернул неожиданный статус.');
  checkCliScope(status, plan, status.changeRoot);
  const complete = status.isPlanningComplete ?? status.isComplete;
  if (typeof status.schemaName !== 'string' || typeof complete !== 'boolean' || !Array.isArray(status.artifacts) ||
      !status.artifacts.length || status.artifacts.length > MAX_ARTIFACTS) fail('OpenSpec вернул неожиданный статус.');
  const ids = new Set();
  const artifacts = status.artifacts.map((artifact) => {
    const { id, outputPath: pattern, status: state, requires, missingDeps = [] } = artifact;
    if (typeof id !== 'string' || !artifactName.test(id) || specialInstructions.has(id) || ids.has(id) ||
        !validPath(pattern, { glob: true }) || !['done', 'ready', 'blocked', 'skipped'].includes(state) ||
        !Array.isArray(missingDeps) || (requires !== undefined && !Array.isArray(requires))) {
      fail('OpenSpec вернул неподдерживаемый артефакт Markdown.');
    }
    ids.add(id);
    return { id, pattern, status: state, requires, missingDeps };
  });
  if (artifacts.some(({ requires, missingDeps }) => [...(requires ?? []), ...missingDeps].some((id) => !ids.has(id)))) {
    fail('OpenSpec вернул неизвестный ID зависимости.');
  }
  return { artifacts, cliComplete: complete, schemaName: status.schemaName };
}

function confirmOutputPaths(data, plan, artifact, files) {
  if (!data) return;
  if (data.outputPath !== artifact.pattern || !sameAbsolute(path.join(plan.changeDir, artifact.pattern), data.resolvedOutputPath) ||
      !Array.isArray(data.existingOutputPaths)) fail('OpenSpec вернул неожиданные пути артефакта.');
  const actual = files.filter(({ artifactId }) => artifactId === artifact.id).map(({ relativePath }) => relativePath).sort();
  const reported = data.existingOutputPaths.map((file) => {
    if (typeof file !== 'string' || !path.isAbsolute(file) || !inside(plan.changeDir, file)) fail('Артефакт OpenSpec вне выбранного изменения.');
    const relative = slash(path.relative(plan.changeDir, file));
    if (!validPath(relative) || !pathMatcher(artifact.pattern).test(relative)) fail('Артефакт OpenSpec вне объявленного пути.');
    return relative;
  }).sort();
  if (artifact.status !== 'skipped' && JSON.stringify(reported) !== JSON.stringify(actual)) {
    fail(`Файлы артефакта изменились во время чтения статуса OpenSpec: ${artifact.id}.`);
  }
}

// Never remove selected files from the CLI input. Only the remainder after a
// complete, unambiguous schema match can become non-normative references.
function confirmReferences(extra, requested, metadata, schemaName) {
  const schemaLines = metadata.split(/\r?\n/u).filter(line => /^\s*(?:schema|"schema"|'schema')\s*:/u.test(line));
  const pinned = /^schema\s*:\s+(['"]?)([a-z][a-z0-9_-]{0,99})\1(?:\s+#.*)?\s*$/u.exec(schemaLines[0]);
  if (schemaLines.length !== 1 || pinned?.[2] !== schemaName) fail('Схема OpenSpec не подтверждена метаданными изменения.');
  const unsafe = /^(?:node_modules$|archive$|(?:harness[.]config|full-task|secrets?|credentials?|private[-_]config)(?:[._-]|$))/iu;
  if (extra.some(name => !name.includes('/') || name.split('/').some(part => unsafe.test(part))) ||
      requested.length > extra.length || new Set(requested).size !== requested.length ||
      [...requested].some(name => !extra.includes(name))) {
    fail('Справочными могут быть только уникальные вложенные Markdown-файлы вне схемы OpenSpec.');
  }
  if (requested.length !== extra.length) {
    fail('Для выбора всех справочных документов повторите workflow_prepare с referencePaths = ' + JSON.stringify(extra));
  }
}

/** Ask the installed CLI about a pinned layout, never about the possibly different
 * checkout. Only names and declarative schema metadata enter this temporary root.
 * The transport separately verifies the bytes of every Markdown blob. */
export async function historicalSddLayout({ cwd, changeId, paths, metadata, schemas, referencePaths = [] }) {
  const launcher = openSpecLauncher(cwd, process.env);
  if (!launcher || !metadata || !validChangeId(changeId) || !paths.length ||
      paths.some(name => !validPath(name)) || schemas.some(s => !validPath(s.name, { markdown: false }) || s.name.includes('/'))) {
    fail('Для этого состава файлов нужен полный стандартный комплект или OpenSpec CLI и метаданные схемы в выбранной ревизии.');
  }
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-sdd-status-')));
  const changeDir = path.join(root, 'openspec', 'changes', changeId);
  const put = (file, contents) => {
    if (!inside(root, file)) fail('Путь вне снимка OpenSpec.');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents, { flag: 'wx', mode: 0o600 });
  };
  try {
    put(path.join(changeDir, '.openspec.yaml'), metadata);
    for (const { name, text } of schemas) put(path.join(root, 'openspec', 'schemas', name, 'schema.yaml'), text);
    for (const name of paths) put(path.join(changeDir, name), '\n');
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => /^(?:PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|LANG)$/i.test(key)));
    Object.assign(env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, XDG_CONFIG_HOME: root,
      XDG_DATA_HOME: root, TEMP: root, TMP: root, TMPDIR: root, CI: 'true' });
    const status = await openSpecJson(launcher, env, root, ['status', '--change', changeId]);
    const scope = { root, changeDir, changeId };
    const { artifacts, cliComplete, schemaName } = readStatus(status, scope);
    if (!cliComplete || !artifactName.test(schemaName)) fail('Внешний комплект OpenSpec не готов по данным CLI.');
    const files = [];
    for (const item of artifacts) {
      const matches = paths.filter(name => pathMatcher(item.pattern).test(name));
      if (item.status === 'skipped' && !matches.length) continue;
      if (item.status !== 'done' || !matches.length) fail('Не подтверждён артефакт OpenSpec: ' + item.id);
      files.push(...matches.map(relativePath => ({ relativePath, artifactId: item.id })));
      confirmOutputPaths(status.artifactPaths?.[item.id], scope, item, files);
    }
    const declared = new Set(files.map(f => f.relativePath));
    if (!files.length || declared.size !== files.length || !Array.isArray(referencePaths)) {
      fail('Схема OpenSpec должна однозначно описывать все документы выбранного изменения.');
    }
    const extra = paths.filter(name => !declared.has(name));
    if (!extra.length && !referencePaths.length) return { schemaName, files };
    confirmReferences(extra, referencePaths, metadata, schemaName);
    return { schemaName, files, referencePaths: extra };
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function loadCliPlan(plan, query, pinned = false) {
  const preStatus = pinned ? scanFiles(plan) : null;
  const status = await query('status', '--change', plan.changeId);
  const observed = readStatus(status, plan);
  const next = { ...plan, ...observed, source: 'openspec-cli' };
  const recorded = new Map((pinned ? plan.artifacts : []).map((artifact) => [artifact.id, artifact]));
  if (pinned && (recorded.size !== next.artifacts.length || next.artifacts.some(({ id, pattern }) => recorded.get(id)?.pattern !== pattern))) {
    fail('Набор артефактов OpenSpec изменился после согласования.');
  }
  const before = scanFiles(next);
  if (preStatus && JSON.stringify(preStatus) !== JSON.stringify(before)) fail('Файлы изменились во время чтения статуса OpenSpec.');
  next.artifacts = await Promise.all(next.artifacts.map(async (artifact) => {
    confirmOutputPaths(status.artifactPaths?.[artifact.id], next, artifact, before);
    const previous = recorded.get(artifact.id);
    if (previous) {
      if (artifact.requires && JSON.stringify(previous.requires) !== JSON.stringify(artifact.requires)) {
        fail('OpenSpec изменил зависимости согласованного артефакта.');
      }
      return { ...previous, ...artifact, requires: artifact.requires ?? previous.requires };
    }
    if (artifact.status === 'skipped') return { ...artifact, requires: artifact.requires ?? [] };
    const data = await query('instructions', artifact.id, '--change', plan.changeId);
    checkCliScope(data, next, data.changeDir);
    if (data.artifactId !== artifact.id || data.outputPath !== artifact.pattern || typeof data.template !== 'string' ||
        !Array.isArray(data.dependencies)) fail('OpenSpec вернул неожиданные инструкции артефакта.');
    const requires = data.dependencies.map(({ id }) => id);
    if (artifact.requires && JSON.stringify(artifact.requires) !== JSON.stringify(requires)) fail('OpenSpec изменил зависимости артефакта.');
    if (data.resolvedOutputPath !== undefined) confirmOutputPaths(data, next, artifact, before);
    return { ...artifact, requires, template: data.template, instruction: data.instruction,
      context: data.context, rules: data.rules };
  }));
  next.observedFiles = scanFiles(next);
  if (JSON.stringify(before) !== JSON.stringify(next.observedFiles)) fail('Файлы изменились во время чтения OpenSpec.');
  return next;
}

function projectRoot(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) fail('Укажите корень проекта для комплекта SDD.');
  const root = fs.realpathSync.native(cwd);
  return { root, rootIdentity: identity(scopedStat(root, '', true)) };
}

// A shared chat probes only the requested directory in each allowed workspace.
// No lookup by description and no discovery of other change names across projects.
export function existingVerifyScope(cwd, change) {
  if (!validChangeId(change)) fail('Некорректный ID изменения OpenSpec.');
  const project = projectRoot(cwd);
  if (path.relative(project.root, cwd) !== '') fail('Путь проекта OpenSpec содержит ссылку.');
  if (!scopedStat(project.root, 'openspec/changes/' + change, true)) return null;
  const selected = selectChange(project.root, { changeId: change });
  if (!selected.existing) fail('Изменение OpenSpec перемещено во время проверки.');
  return { ...project, ...selected };
}

/** Resolve only the requested change. No CLI, initialization or creation. */
export function sddProcedureScope(cwd, change, stage) {
  const project = projectRoot(cwd);
  if (!change && stage === 'explore') return project;
  const selected = selectChange(project.root, { changeId: change });
  if (!selected.existing && !['new', 'propose', 'ff'].includes(stage)) fail('Нужен существующий change в этом проекте.');
  if (stage === 'sync' || stage === 'archive') {
    scopedStat(project.root, 'openspec/specs', true);
    scopedStat(project.root, 'openspec/changes/' + change + '/specs', true);
    if (stage === 'archive') scopedStat(project.root, 'openspec/changes/archive', true);
  }
  return { ...project, ...selected };
}

// Observe only destinations of this change. A changed file alone does not establish a successful sync.
export function lifecycleSnapshot(scope, stage, before) {
  const { root, changeId, changeIdentity } = scope;
  if (projectRoot(root).rootIdentity !== scope.rootIdentity) fail('Корень проекта изменился');
  if (stage === 'archive') {
    const active = scopedStat(root, 'openspec/changes/' + changeId, true);
    if (active) return { active: identity(active) === changeIdentity };
    const archive = 'openspec/changes/archive';
    if (scopedStat(root, archive, true)) {
      for (const name of fs.readdirSync(path.join(root, archive))) {
        if (name !== changeId && !name.endsWith('-' + changeId)) continue;
        const moved = scopedStat(root, archive + '/' + name, true);
        if (moved && identity(moved) === changeIdentity) return { movedTo: archive + '/' + name };
      }
    }
    return { active: false };
  }
  checkPinned(scope);
  const paths = before ? Object.keys(before) : matchingFiles(scope, { pattern: 'specs/*/spec.md' }).map(file => 'openspec/' + file);
  if (paths.length > MAX_ARTIFACTS) fail('Слишком много целевых спецификаций для наблюдения');
  const current = Object.fromEntries(paths.map(file => {
    const bytes = readScoped(root, file);
    return [file, bytes ? createHash('sha256').update(bytes).digest('hex') : null];
  }));
  return before ? { changedPaths: paths.filter(file => before[file] !== current[file]) } : current;
}

/** Local procedures can declare concrete outputs. They supply no OpenSpec CLI status. */
export function resolveProcedureSddArtifacts({ cwd, changeId, outputs, procedure }) {
  if (!Array.isArray(outputs) || !outputs.length || outputs.length > MAX_ARTIFACTS ||
      outputs.some((file) => !validPath(file)) || new Set(outputs.map((file) => file.toLowerCase())).size !== outputs.length) {
    fail('Локальная процедура должна указать точные уникальные пути Markdown-артефактов.');
  }
  const project = projectRoot(cwd);
  const plan = { ...project, ...selectChange(project.root, { changeId }), source: 'opsx-procedure', procedure,
    artifacts: outputs.map((pattern) => ({ id: pattern, pattern })) };
  checkPinned(plan);
  return plan;
}

export async function resolveSddArtifacts({ cwd, changeId, candidateIds, documentPath,
  env = process.env, signal } = {}) {
  const project = projectRoot(cwd);
  const { root } = project;
  if (documentPath !== undefined) {
    if (changeId || !validPath(documentPath) || !documentPath.startsWith('docs/')) fail('Укажите один документ в docs/.');
    const existing = Boolean(scopedStat(root, documentPath));
    return { ...project, changeId: null, changeDir: root, source: 'markdown', existing,
      artifacts: [{ id: 'document', pattern: documentPath, requires: [], missingDeps: [] }] };
  }
  const plan = { ...project, ...selectChange(root, { changeId, candidateIds }) };
  const query = openSpecQuery(root, env, signal);
  if (!plan.existing) throw new SddCapabilityError('openspec-change-missing', 'Указанное изменение OpenSpec ещё не создано.',
    { kind: 'openspec-cli', command: ['openspec', 'new', 'change', plan.changeId, '--json'] });
  return loadCliPlan(plan, query);
}

export async function refreshSddArtifacts(plan, { env = process.env, signal } = {}) {
  checkPinned(plan);
  if (plan.source === 'markdown' || plan.source === 'opsx-procedure') return plan;
  if (plan.source !== 'openspec-cli') fail('Требуется заново согласовать комплект через OpenSpec.');
  return loadCliPlan(plan, openSpecQuery(plan.root, env, signal), true);
}

export async function validateSddChange(plan, { env = process.env, signal } = {}) {
  checkPinned(plan);
  if (plan.source !== 'openspec-cli') fail('Для явной валидации OpenSpec нужен выбранный change с наблюдаемым состоянием CLI.');
  const query = openSpecQuery(plan.root, env, signal);
  const result = await query('validate', plan.changeId, '--type', 'change', '--strict');
  const item = result?.items?.[0];
  if (!sameAbsolute(plan.root, result?.root?.path) || result.items?.length !== 1 || item?.id !== plan.changeId ||
      item.type !== 'change' || typeof item.valid !== 'boolean') fail('OpenSpec не подтвердил результат валидации выбранного change.');
  if (!item.valid || result.exitCode || result.summary?.totals?.failed !== 0 || result.summary?.totals?.passed !== 1) {
    fail(`OpenSpec отклонил изменение ${plan.changeId} при валидации.`);
  }
  return true;
}

/** Explicit native creation. A scope lookup never creates or initializes a project. */
export async function createSddChange({ cwd, changeId, env = process.env, signal } = {}) {
  const project = projectRoot(cwd);
  const { root } = project;
  const selection = selectChange(root, { changeId });
  const plan = { ...project, ...selection };
  if (plan.existing) fail('Изменение OpenSpec уже существует. Выберите его для продолжения.');
  const query = openSpecQuery(root, env, signal);
  // OpenSpec 2.3 can scaffold missing project layout during 'new change'.
  if (!scopedStat(root, 'openspec/changes/archive', true) || !scopedStat(root, 'openspec/specs', true) ||
      !(scopedStat(root, 'openspec/config.yaml') || scopedStat(root, 'openspec/config.yml'))) {
    throw new SddCapabilityError('openspec-project-missing',
      'Для создания change выберите уже настроенный проект OpenSpec с config, specs и changes/archive.');
  }
  const { change, root: reportedRoot } = await query('new', 'change', plan.changeId);
  if (!sameAbsolute(root, reportedRoot?.path) || change?.id !== plan.changeId || !sameAbsolute(plan.changeDir, change.path) ||
      !sameAbsolute(path.join(plan.changeDir, '.openspec.yaml'), change.metadataPath) ||
      !scopedStat(root, changePrefix(plan) + '.openspec.yaml')) fail('OpenSpec создал изменение вне согласованного каталога или без метаданных.');
  const created = selectChange(root, { changeId });
  if (!created.existing) fail('OpenSpec не создал выбранное изменение.');
  return loadCliPlan({ ...project, ...created }, query);
}
