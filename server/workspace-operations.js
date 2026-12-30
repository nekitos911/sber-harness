import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { insidePath, samePath } from './workspace-paths.js';
import { git } from './git.js';
import { recordGitWrite } from './commit-scope.js';
import { runCheck } from './checks.js';
import { TESTS_REQUIRED, testCommand } from './check-policy.js';
import { candidateEvidence } from './orchestration-evidence.js';
import { assertPlainPaths, isPlainExcluded, plainFolderIdentity, plainFolderEvidence } from './plain-folder-evidence.js';
import { beginPublicationCheck } from './project-settings.js';
import { redactHistory } from './acp-recovery.js';
import { outsideClipboard } from './clipboard-attachments.js';
import { writeAtomic } from './store.js';
import { zipOperation } from './chat-archives.js';
import { page, searchPage } from './workspace-pages.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
function projectDenied(message, hint) {
  throw Object.assign(new Error(message), { status: 403, details: {
    tool: 'workspace_ops', code: 'ACCESS_DENIED', execution: 'not_executed', retry: 'after_correction', hint,
  } });
}
const workspaceWriteHint = 'Выберите относительный путь из workspace_ops(action="areas").writePaths. ' +
  'Для существующего файла сверьте содержимое и возьмите version через stat или read с zone="workspace". ' +
  'Передайте version в write с тем же путём. При изменении файла перечитайте его перед правкой.';
function workspaceVersionConflict(message) {
  throw Object.assign(new Error(message), { status: 409, details: {
    tool: 'workspace_ops', code: 'ADMISSION_REJECTED', execution: 'not_executed',
    retry: 'after_correction', hint: workspaceWriteHint,
  } });
}
const hash = (data) => createHash('sha256').update(data).digest('hex');
const idOf = (st) => `${st.dev}:${st.ino}`;
const maxBytes = 2 * 1024 * 1024;
const fileKey = (attempt, zone, relative) => `${attempt}/${zone}/${process.platform === 'win32' ? relative.toLowerCase() : relative}`;
const deniedName = /^(?:\.git|\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.gigacode|\.superpowers|harness\.config\.local\.json|secrets?(?:\..*)?|credentials?(?:\..*)?|(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?)$|\.(?:pem|pfx|p12|key|keystore)$/iu;
const lstat = (name) => fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });

function pathParts(input = '') {
  if (typeof input !== 'string' || input.length > 1024 || /[\x00-\x1f:*?"<>|]/u.test(input) || /^[\\/]/u.test(input)) {
    fail(403, 'Укажите точный относительный путь в назначенной области');
  }
  const parts = input ? input.split(/[\\/]/u) : [];
  if (parts.some((part) => !part || part === '.' || /[ .]$/u.test(part) || deniedName.test(part))) {
    fail(403, 'Недопустимый сегмент пути');
  }
  return parts;
}

function realEntry(name, st) {
  if (st.isSymbolicLink() || !samePath(fs.realpathSync.native(name), name)) fail(403, 'Ссылка или reparse point выходит за полномочия');
  return st;
}

function locate(root, input, { missing = false, makeDirs = false, missingParents = false } = {}) {
  const parts = pathParts(input);
  let abs = path.resolve(root);
  let st = lstat(abs);
  if (!st?.isDirectory() || !realEntry(abs, st)) fail(403, 'Корень области недоступен');
  for (const [index, part] of parts.entries()) {
    if (!st?.isDirectory()) fail(403, 'Родитель не является папкой');
    abs = path.join(abs, part);
    st = lstat(abs);
    if (!st && makeDirs) {
      try { fs.mkdirSync(abs, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      st = lstat(abs);
    }
    if (!st && missingParents) {
      abs = path.join(abs, ...parts.slice(index + 1));
      break;
    }
    if (!st && missing && index === parts.length - 1) break;
    if (!st) fail(404, 'Путь не найден');
    realEntry(abs, st);
  }
  return { abs, st, relative: parts.join('/') };
}

export function workspaceAttempt(actor) {
  return hash(JSON.stringify([actor.id, actor.plan?.planId, actor.plan?.nodeId, actor.plan?.revision, actor.plan?.attemptId])).slice(0, 24);
}

export const workspaceFenced = (actor) => !!(actor?.plan || actor?.readOnly || actor?.workflowVerifier || actor?.role === 'reviewer' ||
  actor?.role === 'coordinator' && actor.workRoute?.executionMode === 'team' ||
  actor?.investigationOnly || actor?.role === 'worker' && (actor.inWorktree || actor.plainRootId));
export const autonomyModes = new Set(['consult', 'independent', 'no_questions']);
const taskCommand = /^(?:сделай|выполни|исправь|доработай|доделай|реализуй|продолжай|проверь|закончи|подготовь)\s+[^«»`"'?!,;]+$/iu;
const modeNames = { 'согласование': 'consult', 'самостоятельно': 'independent', 'без вопросов': 'no_questions' };
const modeNegation = /(?:^|[\s,;])не\s+(?:меняй|переключай|включай|выставляй|применяй)\s+(?:(?:этот|текущий)\s+)?(?:режим|самостоятельность|автономность)(?=$|[\s.,;!?])/iu;

function autonomyClause(text) {
  const clause = text.trim().replace(/[.!]+$/u, '').trimEnd();
  const explicit = /^(?:автономность:\s*|(?:верни|включи|выбери|переключись в) режим\s+)(согласование|самостоятельно|без вопросов|«(?:согласование|самостоятельно|без вопросов)»)$/iu.exec(clause);
  if (explicit) return modeNames[explicit[1].replace(/[«»]/gu, '').toLowerCase()];
  if (/^(?:(?:теперь|снова)\s+)?(?:не задавай вопросов|работай без вопросов|действуй без вопросов)(?:,\s*сам решай как лучше)?$/iu.test(clause)) return 'no_questions';
  if (/^(?:(?:теперь|снова)\s+)?(?:работай самостоятельно|действуй самостоятельно|решай сам|сам решай как лучше)$/iu.test(clause)) return 'independent';
  if (/^(?:(?:теперь|снова)\s+)?(?:согласовывай существенные решения|спрашивай меня о существенных решениях)$/iu.test(clause)) return 'consult';
  return null;
}

export function autonomyDirective(text) {
  const source = outsideClipboard(String(text ?? ''));
  if (modeNegation.test(source)) return null;
  const line = source.split(/\r?\n/u, 1)[0].trim();
  const comma = line.indexOf(',');
  if (comma >= 0 && taskCommand.test(line.slice(0, comma))) return autonomyClause(line.slice(comma + 1));
  return autonomyClause(line);
}

export function autonomyProposal(text, instruction) {
  const source = outsideClipboard(text);
  const known = autonomyClause(instruction);
  const outsideModeNames = source.replace(/«(?:согласование|самостоятельно|без вопросов)»/giu, '');
  if (!known || modeNegation.test(source) || /[«»"'`]/u.test(outsideModeNames) ||
      /(?:^|\n)\s*(?:>|~{3}|(?:пример|например|цитата|обсуждение|шаблон)(?=\s|:))/iu.test(source)) return null;
  const lead = source.trimStart().split(/[,.;!?\n]/u, 1)[0].trimEnd();
  if (!taskCommand.test(lead) && autonomyDirective(source) !== known) return null;
  const clauses = (source.match(/[^.!?\r\n]+[.!?]?/gu) ?? []).map((part) => part.trim());
  const found = clauses.some((part) => part === instruction || taskCommand.test(part.split(',', 1)[0]) &&
    part.slice(part.indexOf(',') + 1).trim() === instruction);
  if (!found || clauses.some((part) => autonomyDirective(part) && autonomyDirective(part) !== known)) return null;
  return known;
}

const scratchDirectory = actor => `runs/${actor.id}/scratch/${workspaceAttempt(actor)}`;

export function workspaceAreas(dataDir, actor) {
  const relative = scratchDirectory(actor);
  return {
    temp: locate(fs.realpathSync.native(dataDir), relative + '/files', { makeDirs: true }).abs,
    runtime: locate(fs.realpathSync.native(dataDir), relative + '/runtime', { makeDirs: true }).abs,
  };
}

// A native editor can work on a helper in this attempt's files directory.
// The runtime, data store, other attempts and artifacts managed by workspace_ops
// remain separate. Recheck all ancestors, including the scratch root itself.
export function nativeScratchRoot(dataDir, actor, input) {
  if (typeof input !== 'string' || !path.isAbsolute(input)) return null;
  const base = fs.realpathSync.native(dataDir);
  const relative = scratchDirectory(actor) + '/files';
  const root = path.join(base, relative);
  if (!insidePath(root, input) || samePath(root, input)) return null;
  const name = pathParts(path.relative(root, input)).join('/');
  if (actor.workspaceArtifacts?.[fileKey(workspaceAttempt(actor), 'temp', name)]) return null;
  const folder = locate(base, relative);
  return folder.st.isDirectory() ? folder.abs : null;
}

function ordinaryFile(st) {
  if (!st?.isFile() || st.nlink !== 1n) fail(403, 'Нужен обычный файл без дополнительных ссылок');
}

/** Validate existing ancestors without creating anything during a permission request. */
export function nativeWritePath(root, input) {
  const parts = pathParts(path.isAbsolute(input) ? path.relative(root, input) : input);
  if (!parts.length) fail(403, 'Укажите файл внутри рабочей области');
  let current = path.resolve(root);
  let st = lstat(current);
  if (!st?.isDirectory()) fail(403, 'Папка недоступна');
  realEntry(current, st);
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    st = lstat(current);
    if (!st) break;
    realEntry(current, st);
    if (index === parts.length - 1) ordinaryFile(st);
    else if (!st.isDirectory()) fail(403, 'Родитель не является папкой');
  }
  return path.join(root, ...parts);
}

function opened(root, relative, mode, perform, action) {
  const item = locate(root, relative);
  if (action === 'search' && item.st.isDirectory()) {
    throw Object.assign(new Error('Для поиска в тексте нужен файл. В path указана папка.'), { status: 400, details: {
      tool: 'workspace_ops', code: 'ADMISSION_REJECTED', execution: 'not_executed', retry: 'after_correction',
      hint: 'Вызовите workspace_ops с action="list" для папки, затем search с путём конкретного файла.',
    } });
  }
  ordinaryFile(item.st);
  const fd = fs.openSync(item.abs, mode | (fs.constants.O_NOFOLLOW || 0));
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    ordinaryFile(st);
    const current = locate(root, relative);
    if (idOf(st) !== idOf(item.st) || idOf(current.st) !== idOf(st)) fail(409, 'Путь изменился при открытии');
    return perform(fd, st);
  } finally { fs.closeSync(fd); }
}

function bytesOf(fd, st) {
  if (st.size > BigInt(maxBytes)) fail(413, 'Превышен лимит файла 2 МБ');
  const bytes = Buffer.alloc(Number(st.size) + 1);
  const n = fs.readSync(fd, bytes, 0, bytes.length, 0);
  if (n !== Number(st.size) || fs.fstatSync(fd, { bigint: true }).mtimeNs !== st.mtimeNs) fail(409, 'Файл изменился при чтении');
  return bytes.subarray(0, n);
}

// An ACP permission and the later file request must each match the assigned physical folder.
export async function assertPlainAccess(ws, root, rootId, input, exclude = []) {
  const identity = await plainFolderIdentity(ws, root);
  if (identity.rootId !== rootId) fail(409, 'Область проекта изменилась');
  if (!input) return;
  const parts = pathParts(typeof input === 'string' && path.isAbsolute(input) ? path.relative(root, input) : input);
  assertPlainPaths([parts.join('/')], exclude);
  let target = root;
  for (const part of parts) {
    target = path.join(target, part);
    const st = lstat(target);
    if (st && realEntry(target, st).isDirectory() && lstat(path.join(target, '.git'))) fail(403, 'Путь принадлежит вложенному репозиторию');
  }
}

export function safeNativeRead(root, call) {
  if (!root || !['read_file', 'read_text_file'].includes(call?.name) || !call.input ||
      Object.keys(call.input).some((key) => !['path', 'file_path', 'offset', 'limit', 'line'].includes(key))) return false;
  for (const key of ['offset', 'limit', 'line']) {
    if (key in call.input && (!Number.isSafeInteger(call.input[key]) || call.input[key] < 0 || call.input[key] > 200000)) return false;
  }
  const input = call.input.path ?? call.input.file_path;
  if (typeof input !== 'string' || ('path' in call.input && 'file_path' in call.input)) return false;
  try {
    const rel = path.isAbsolute(input) ? path.relative(root, input) : input;
    return opened(root, rel, fs.constants.O_RDONLY, (_, st) => st.size <= BigInt(maxBytes));
  } catch { return false; }
}

const gitArgs = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '--no-optional-locks'];
export function readWorkspaceText(root, input) {
  if (typeof input !== 'string') fail(400, 'Нужен путь к файлу');
  const rel = path.isAbsolute(input) ? path.relative(root, input) : input;
  return opened(root, rel, fs.constants.O_RDONLY, (fd, st) => bytesOf(fd, st).toString('utf8'));
}

async function assertGitRoot(cwd) {
  const { stdout } = await git(cwd, [...gitArgs, 'rev-parse', '--show-toplevel']);
  if (!samePath(fs.realpathSync.native(stdout.trim()), cwd)) fail(403, 'Git-дерево выходит за назначенную область');
}
async function actualStatus(cwd) {
  await assertGitRoot(cwd);
  return (await git(cwd, [...gitArgs, 'status', '--porcelain=v1', '-b', '--ignore-submodules=all'])).stdout;
}
async function assertUntracked(cwd, file, baseline) {
  await assertGitRoot(cwd);
  const [index, ...trees] = await Promise.all([
    git(cwd, [...gitArgs, '--literal-pathspecs', 'ls-files', '-z', '--', file]),
    ...[...new Set([baseline ?? 'HEAD', 'HEAD'])].map((ref) =>
      git(cwd, [...gitArgs, '--literal-pathspecs', 'ls-tree', '-r', '-z', '--name-only', ref, '--', file])),
  ]);
  if ([index, ...trees].some((item) => item.stdout)) fail(403, 'Путь принадлежит базовому снимку или индексу Git');
}

// An approved output folder is separate from Git and private scratch.
// All paths here have already passed the same component checks as workspace_ops.
const outputTypes = new Set(['.json', '.md', '.txt', '.csv', '.tsv', '.yaml', '.yml', '.xml', '.log']);
function outputPath(area, input = '') {
  if (typeof input !== 'string') fail(400, 'Укажите путь в папке результатов.');
  if (path.isAbsolute(input)) input = path.relative(area.path, input);
  const parts = pathParts(input === '.' ? '' : input);
  if (!area.direct && parts[0] && samePath(path.join(path.dirname(area.path), parts[0]), area.path)) parts.shift();
  if (area.direct && !area.permits(path.join(area.path, ...parts))) fail(403, 'Используйте рабочую область проекта для его собственных файлов.');
  if (!area.direct && parts.some(part => part.startsWith('.') || part.toLowerCase() === 'node_modules')) fail(403, 'Служебные каталоги вне папки результатов.');
  let at = area.path;
  for (const part of parts.slice(0, -1)) {
    at = path.join(at, part);
    const st = lstat(at);
    if (!st) break;
    if (!realEntry(at, st).isDirectory() || lstat(path.join(at, '.git'))) fail(403, 'Папка результатов не включает репозитории.');
  }
  return parts.join('/');
}

function checkDocument(bytes, file) {
  const text = bytes.toString('utf8');
  if (bytes.includes(0) || !bytes.equals(Buffer.from(text)) || !text.trim()) return 'invalid_text';
  if (path.extname(file).toLowerCase() === '.json') {
    try { JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text); }
    catch { return 'invalid_json'; }
  }
  return 'ok';
}

function missingCopySource(zone) {
  const hint = zone === 'temp'
    ? 'Проверьте path через stat в temp. Для копии внутри папки результатов используйте action="copy", zone="output", path и destination.'
    : 'Сверьте path через list в output. Для файла из своей временной области используйте export, для принятого шага — artifact_copy с source_node.';
  throw Object.assign(new Error('Исходный файл не найден в ' + zone + '.'), { status: 404, details: {
    tool: 'workspace_ops', code: 'ADMISSION_REJECTED', execution: 'not_executed', retry: 'after_correction', hint,
  } });
}

function assertOutputFile(file, area) {
  if (!file || !area.direct && !area.full && !outputTypes.has(path.extname(file).toLowerCase())) fail(403, 'Допустимы текстовые отчёты, данные и спецификации.');
}

function storedResult(message, actor) {
  const tool = message?.tool;
  if (message?.sessionId !== actor.id || message.kind !== 'tool' || !tool?.mcpCall ||
      tool.mcpIdentityConflict || tool.mcpArtifact || tool.status !== 'ok' || tool.stillRunning ||
      typeof tool.output !== 'string' || !tool.output || tool.mcpCall.startsWith('mcp__harness__') ||
      actor.plan && (tool.mcpAttempt !== actor.plan.attemptId || !tool.evidenceLease)) return null;
  return { message_id: message.id, tool: tool.mcpCall, turn: message.turn, bytes: Buffer.byteLength(tool.output) };
}

function outputOperation(area, args, dataDir, actor) {
  const root = area.path;
  const { action } = args;
  const file = outputPath(area, args.path);
  const listed = rel => !area.evidence || area.evidence.has(rel) ||
    [...area.evidence.keys()].some(key => key.startsWith(rel ? rel + '/' : ''));
  if (area.evidence && (!['stat', 'read', 'search', 'list', 'verify_files'].includes(action) || !listed(file))) {
    fail(403, 'Ревьюеру доступны только принятые результаты его зависимостей.');
  }
  const read = rel => {
    const bytes = opened(root, rel, fs.constants.O_RDONLY, bytesOf, action);
    if (area.evidence && area.evidence.get(rel) !== hash(bytes)) fail(409, 'Проверяемый файл изменился после приёмки.');
    return bytes;
  };
  if (action === 'mkdir' && area.direct) {
    if (!file || !area.allows(file)) fail(403, 'Выберите папку для создания.');
    locate(root, file, { makeDirs: true });
    return { path: file, directory: true };
  }
  if (action === 'list' || action === 'verify_files') {
    const dir = locate(root, file);
    if (!dir.st.isDirectory() || lstat(path.join(dir.abs, '.git'))) fail(403, 'Выберите обычную папку с результатами.');
    const entries = [];
    let scanned = 0, bytes = 0;
    const stream = fs.opendirSync(dir.abs);
    try {
      while (scanned++ < 5000) {
        const next = stream.readSync();
        if (!next) return { zone: 'output', entries, more: false };
        if (next.isSymbolicLink() || next.name.startsWith('.') || deniedName.test(next.name) ||
            next.name.toLowerCase() === 'node_modules') continue;
        if (!listed(file ? file + '/' + next.name : next.name)) continue;
        if (next.isDirectory()) {
          if (action === 'list' && !lstat(path.join(dir.abs, next.name, '.git'))) entries.push({ name: next.name, directory: true });
        } else if (next.isFile() && (area.direct && action === 'list' || outputTypes.has(path.extname(next.name).toLowerCase()))) {
          const info = { name: next.name, directory: false };
          if (action === 'verify_files') {
            const rel = file ? file + '/' + next.name : next.name;
            const content = read(rel);
            bytes += content.length;
            Object.assign(info, { bytes: content.length, state: checkDocument(content, rel), version: hash(content) });
          }
          entries.push(info);
        }
        if (entries.length >= 200 || bytes >= 16 * maxBytes) break;
      }
    } finally { stream.closeSync(); }
    return { zone: 'output', entries, more: true };
  }
  assertOutputFile(file, area);
  if (action === 'read' || action === 'stat' || action === 'search') {
    const content = read(file);
    const version = hash(content);
    const state = checkDocument(content, file);
    if (action === 'stat') return { size: content.length, directory: false, state, version };
    if (state === 'invalid_text') fail(400, 'Для чтения нужен текстовый файл.');
    const text = content.toString(action === 'read' && args.encoding === 'base64' ? 'base64' : 'utf8');
    if (action === 'search') return searchPage(text, args);
    return { zone: 'output', path: file, version, state, ...page(text, args) };
  }
  if (action === 'replace') {
    if (!area.allows(file)) fail(403, 'Файл не назначен для записи.');
    if (!args.version || !args.find || typeof args.text !== 'string' || args.encoding === 'base64') {
      fail(400, 'Для точечной правки нужны version, непустой find и новый текст в text.');
    }
    const original = read(file);
    if (hash(original) !== args.version) fail(409, 'Файл изменился. Сверьте version через stat.');
    if (checkDocument(original, file) === 'invalid_text') fail(400, 'Для правки нужен текстовый файл.');
    const text = original.toString('utf8');
    const start = text.indexOf(args.find);
    if (start < 0 || text.indexOf(args.find, start + 1) !== -1) fail(409, 'Фрагмент find должен встречаться ровно один раз.');
    const bytes = Buffer.from(text.slice(0, start) + args.text + text.slice(start + args.find.length));
    if (bytes.length > maxBytes) fail(413, 'Превышен лимит файла 2 МБ.');
    return saveOutput(area, file, bytes, args.version, dataDir, actor);
  }
  if (action === 'copy') {
    const destination = outputPath(area, args.destination);
    assertOutputFile(destination, area);
    if (samePath(path.join(root, file), path.join(root, destination))) fail(400, 'Для копии укажите другой destination.');
    if (!locate(root, file, { missingParents: true }).st) missingCopySource('output');
    const bytes = read(file);
    if (checkDocument(bytes, file) !== 'ok') fail(400, 'Проверьте содержимое исходного файла в output перед копированием.');
    const saved = saveOutput(area, destination, bytes, args.version, dataDir, actor);
    return { ...saved, sourceZone: 'output', sourcePath: file };
  }
  if (action !== 'write') fail(403, 'В папке результатов разрешены чтение, проверка, копирование и запись файлов.');
  if (typeof args.text !== 'string' || args.text.length > 2 * maxBytes) fail(400, 'Нужен текст до 2 МБ.');
  const bytes = Buffer.from(args.text, args.encoding === 'base64' ? 'base64' : 'utf8');
  if (bytes.length > maxBytes || args.encoding === 'base64' && bytes.toString('base64') !== args.text) fail(400, 'Некорректное содержимое.');
  return saveOutput(area, file, bytes, args.version, dataDir, actor);
}

function saveOutput(area, file, bytes, version, dataDir, actor) {
  const root = area.path;
  const read = rel => opened(root, rel, fs.constants.O_RDONLY, bytesOf);
  if (!area.allows(file)) fail(403, 'Путь занят другим шагом или выходит за writePaths исполнителя.');
  const state = checkDocument(bytes, file);
  if (state !== 'ok') fail(400, state === 'invalid_json' ? 'JSON не разбирается. Сверьте данные перед сохранением.' : 'Нужен непустой текст UTF-8.');
  const item = locate(root, file, { missingParents: true });
  const result = { zone: 'output', path: file, version: hash(bytes), bytes: bytes.length };
  if (item.st) {
    const previous = read(file);
    if (previous.equals(bytes)) return { ...result, unchanged: true };
    if (version !== hash(previous)) fail(409, 'Файл результатов уже существует. Прочитайте его и передайте актуальную version для обновления.');
    const backupRoot = workspaceAreas(dataDir, actor).runtime;
    const backup = locate(backupRoot, 'output-backup', { makeDirs: true });
    const copy = locate(backup.abs, version + '.bak', { missing: true });
    if (!copy.st) fs.writeFileSync(copy.abs, previous, { mode: 0o600, flag: 'wx', flush: true });
    if (!opened(backup.abs, copy.relative, fs.constants.O_RDONLY, bytesOf).equals(previous) || !read(file).equals(previous)) {
      fail(409, 'Файл изменился во время сохранения резерва.');
    }
    writeAtomic(item.abs, bytes, false, true);
    result.backup = copy.abs;
  } else {
    if (version != null) fail(409, 'Указанный файл больше не существует.');
    const parent = path.posix.dirname(file);
    if (parent !== '.') locate(root, parent, { makeDirs: true });
    fs.writeFileSync(locate(root, file, { missing: true }).abs, bytes, { mode: 0o600, flag: 'wx', flush: true });
  }
  if (!read(file).equals(bytes)) fail(409, 'Не удалось подтвердить содержимое результата. Сверьте файл перед повтором.');
  return result;
}

// A worker can present a result it wrote or explicitly inspected in this
// attempt. A later change invalidates that observation, even at the same path.
export function verifyOutputFiles(area, expected) {
  if (!area || !expected || area.id !== expected.binding) fail(409, 'Папка результатов изменилась.');
  for (const { path, version } of expected.files) {
    const info = outputOperation(area, { action: 'stat', path });
    if (info.version !== version || info.state !== 'ok') fail(409, 'Результат изменился. Сверьте файл через workspace_ops в зоне output.');
  }
}

export function createWorkspaceOperations({ store, sessions, authorize, acceptedProducer, resultProducer, configuredCheck, outputFolders, prepareBase }) {
  const activeChecks = new Map();
  function record(actor, key, value) {
    actor.workspaceArtifacts ||= {};
    if (value) actor.workspaceArtifacts[key] = value;
    else delete actor.workspaceArtifacts[key];
    store.commitDb();
  }

  return async function operate(actor, args, stillAuthorized) {
    const context = authorize(actor);
    if (args.if_read !== undefined && args.action !== 'read') fail(400, 'if_read доступен только для read');
    if (args.prepare_branch && (args.action !== 'git_status' || !actor.atRoot || !sessions.rootShellAllowed?.(actor) || actor.approvalMode === 'plan')) {
      fail(400, 'prepare_branch работает только в git_status для выбранного проекта общей папки');
    }
    const zone = args.zone ?? 'workspace';
    const scopedGitWriter = !!(actor.plan && context.git && context.write && context.writePaths?.length);
    if (args.action === 'replace' && zone !== 'output') fail(400, 'Для точечной правки результата укажите zone="output".');
    if (!['temp', 'workspace', 'output'].includes(zone)) fail(400, 'Неизвестная область');
    if (['zip_list', 'zip_read', 'zip_extract'].includes(args.action)) {
      if (stillAuthorized && !stillAuthorized()) fail(403, 'Попытка MCP уже завершилась');
      const archive = sessions.attachedZip(actor, args.path);
      return zipOperation(archive, args, args.action === 'zip_extract' ? workspaceAreas(store.dataDir, actor).temp : null);
    }
    const recover = ['list_results', 'save_result', 'export'].includes(args.action) &&
      (args.source_attempt !== undefined || args.source_node !== undefined);
    if (args.source_attempt !== undefined && !recover) fail(400, 'Для предыдущей попытки используйте list_results, save_result или export.');
    const source = recover && resultProducer(actor, args.source_node, args.source_attempt);
    if (args.action === 'list_results' || args.action === 'save_result') {
      const producer = source ? source.worker : actor;
      const history = sessions.messages(producer.id);
      if (args.action === 'list_results') {
        const results = [];
        const offset = args.offset ?? 0, limit = Math.min(args.limit ?? 50, 50);
        let seen = 0;
        for (let i = history.length - 1; i >= 0; i--) {
          const item = storedResult(history[i], producer);
          if (!item || seen++ < offset) continue;
          if (results.length === limit) return { results, nextOffset: offset + limit };
          results.push(item);
        }
        return { results, nextOffset: null };
      }
      if (!args.path || !args.message_id) fail(400, 'Для save_result укажите message_id из list_results и path.');
      const message = history.find(m => m.id === args.message_id);
      const result = storedResult(message, producer);
      if (!result) fail(404, 'Нет доступного результата этого вызова в текущем чате.');
      if (result.bytes > maxBytes) fail(413, 'Превышен лимит сохранения результата 2 МБ.');
      const text = message.tool.output;
      if (redactHistory(text) !== text) fail(403, 'Результат содержит защищённые данные.');
      const saved = await operate(actor, { action: 'write', path: args.path, zone, text, version: args.version }, stillAuthorized);
      return { ...saved, message_id: message.id };
    }
    if (args.action === 'request_output') {
      if (!args.path?.trim()) fail(400, 'Укажите путь к папке результатов.');
      if (stillAuthorized && !stillAuthorized()) fail(403, 'Попытка MCP уже завершилась');
      return outputFolders.request(actor, args.path);
    }
    // A named producer must always be checked against the accepted plan.
    // Without one, an explicit output-to-output copy needs no worker or temp file.
    if (args.action === 'artifact_copy' && zone === 'output' && args.source_node === undefined) {
      args = { ...args, action: 'copy' };
    }
    if (args.action === 'export' && source) {
      const { worker, node } = source;
      const file = pathParts(args.path).join('/');
      if (!file || !worker.inWorktree || !node.writerTree || !samePath(worker.cwd, node.writerTree) ||
          !node.writePaths?.includes(file) || !outputTypes.has(path.extname(file).toLowerCase())) {
        fail(403, 'Можно получить только объявленный файл результата из дерева этого шага.');
      }
      await assertUntracked(worker.cwd, file, node.writerBase);
      const current = resultProducer(actor, args.source_node, args.source_attempt);
      if (current.node !== node || current.worker !== worker) fail(409, 'Источник изменился. Обновите plan_status.');
      const bytes = opened(worker.cwd, file, fs.constants.O_RDONLY, bytesOf);
      const text = bytes.toString('utf8');
      if (checkDocument(bytes, file) !== 'ok' || redactHistory(text) !== text) fail(409, 'Проверьте содержимое отчёта перед переносом.');
      const saved = await operate(actor, { action: 'write', zone: 'output', path: args.destination ?? file,
        text, version: args.version }, stillAuthorized);
      return { ...saved, sourceZone: 'worktree', sourcePath: file, sourceAttempt: node.attemptId };
    }
    if (args.action === 'export') {
      const { temp } = workspaceAreas(store.dataDir, actor);
      const file = locate(temp, args.path, { missingParents: true });
      const own = actor.workspaceArtifacts?.[fileKey(workspaceAttempt(actor), 'temp', file.relative)];
      if (file.st) {
        const bytes = opened(temp, file.relative, fs.constants.O_RDONLY, bytesOf);
        if (own && (own.identity !== idOf(file.st) || own.version !== hash(bytes))) fail(409, 'Временный файл изменился. Сверьте результаты.');
        const saved = await operate(actor, { action: 'write', zone: 'output', path: args.destination ?? args.path,
          encoding: 'base64', text: bytes.toString('base64'), version: args.version }, stillAuthorized);
        return { ...saved, sourceZone: 'temp', sourcePath: file.relative };
      }
      if (own) fail(409, 'Временный файл больше не существует. Сверьте источник перед повтором.');
      if (zone !== 'output' || !args.destination) missingCopySource('temp');
      args = { ...args, action: 'copy' };
    }
    if (['artifact_read', 'artifact_list', 'artifact_copy'].includes(args.action)) {
      const owner = acceptedProducer(actor, args.source_node);
      if (args.action === 'artifact_list') {
        const prefix = fileKey(workspaceAttempt(owner), 'temp', '');
        const files = Object.entries(owner.workspaceArtifacts ?? {}).flatMap(([key, info]) =>
          key.startsWith(prefix) && info.kept && !info.directory
            ? [{ path: info.relative ?? key.slice(prefix.length), version: info.version }] : []);
        return { files };
      }
      const temp = workspaceAreas(store.dataDir, owner).temp;
      const { relative } = locate(temp, args.path);
      const artifact = owner.workspaceArtifacts?.[fileKey(workspaceAttempt(owner), 'temp', relative)];
      if (!artifact?.kept || artifact.directory) fail(403, 'Файл не сохранён как итоговый артефакт принятого узла');
      const bytes = opened(temp, relative, fs.constants.O_RDONLY, (fd, st) => {
        const content = bytesOf(fd, st);
        if (idOf(st) !== artifact.identity || hash(content) !== artifact.version) fail(409, 'Сохранённый артефакт изменился');
        return content;
      });
      if (args.action === 'artifact_read') return { ...page(bytes.toString(args.encoding === 'base64' ? 'base64' : 'utf8'), args), version: artifact.version };
      if (args.zone === 'workspace' || !args.destination) fail(400, 'Для копии укажи destination в temp или output.');
      // Share bytes only after revalidating their producer. Keep a single
      // write path with the normal ownership, size and overwrite checks.
      const result = await operate(actor, { action: 'write', zone: args.zone ?? 'temp', path: args.destination,
        version: args.version, encoding: 'base64', text: bytes.toString('base64') }, stillAuthorized);
      return { ...result, zone: args.zone ?? 'temp' };
    }
    const areas = workspaceAreas(store.dataDir, actor);
    if (args.zone === undefined && typeof args.path === 'string' && path.isAbsolute(args.path) &&
        insidePath(areas.temp, args.path) && ['stat', 'list', 'read', 'search', 'write', 'keep'].includes(args.action)) {
      return operate(actor, { ...args, zone: 'temp', path: path.relative(areas.temp, args.path) }, stillAuthorized);
    }
    if (actor.atRoot && zone === 'workspace' && ['write', 'mkdir', 'remove', 'copy'].includes(args.action)) {
      const hint = sessions?.pendingDispatch?.(actor);
      if (hint) throw Object.assign(new Error('Для правки нужен принятый план команды.'), { status: 409, details: {
        tool: 'workspace_ops', code: 'ADMISSION_REJECTED', execution: 'not_executed', retry: 'after_correction', hint,
      } });
    }
    if (args.action === 'areas') {
      const output = outputFolders?.access(actor, context.write);
      const shellAvailable = sessions.rootShellAllowed?.(actor) === true;
      return { temporary: areas.temp, workspace: context.root ?? (output?.direct ? output.path : null), access: context.write || actor.atRoot && (output?.direct || output?.full) ? 'writer' : 'read-only',
      ...((actor.atRoot || actor.plan || actor.role === 'reviewer' || actor.workRoute?.executionMode === 'team') && {
        shellAvailable, ...(shellAvailable && { shellTool: 'run_shell_command' }),
        checkAvailable: !!(context.check && configuredCheck(actor.workspaceId)),
      }),
      ...(output ? { output: { path: output.path, zone: 'output', writePaths: output.writePaths, write: output.write !== false },
        handoff: output.evidence ? 'Проверь принятые результаты через list и read в зоне output. Доступны файлы прямых зависимостей.'
          : output.direct ? 'Полный доступ. Создавай файлы по абсолютному пути без request_output. Для общей папки используй zone="output" и относительный путь от output.path.'
          : 'Внутри output используй action="copy", zone="output", path и destination. Из temp в output используй export. Файлы принятого шага забирай через artifact_copy с source_node.' }
        : shellAvailable ? { handoff: 'Для файлов доступен run_shell_command. При необходимости общую папку для исполнителей можно предложить через request_output.' }
        : actor.atRoot ? { handoff: 'Для общей папки результатов вызови request_output с путём каталога. До подтверждения доступна запись в zone="temp".' } : {}),
      ...(context.write && context.writePaths && { writePaths: context.writePaths }),
      ...(scopedGitWriter && { workspaceWrite: { zone: 'workspace', action: 'write', pathFormat: 'relative',
        existingFileVersionFrom: 'stat', hint: workspaceWriteHint } }),
      ...(actor.plan && !output && { handoff: 'Для отчёта за пределами проекта используй write и keep с zone="temp". Передай относительный путь в worker_done. Координатор получит файл через artifact_read после приёмки.' }) };
    }
    const binding = outputFolders && (actor.plan ? sessions.find(actor.parentId) : actor)?.outputFolder;
    const namedOutput = binding && zone === 'workspace' && typeof args.path === 'string' &&
      (path.isAbsolute(args.path) ? insidePath(binding.path, args.path) :
        samePath(path.join(path.dirname(binding.path), args.path.split(/[\\/]/u)[0]), binding.path));
    const absolute = typeof args.path === 'string' && path.isAbsolute(args.path);
    const fileAction = ['read', 'stat', 'write', 'list', 'search', 'verify_files', 'mkdir', 'copy', 'replace'].includes(args.action);
    const direct = fileAction && zone !== 'temp' && !namedOutput && (absolute || !binding || zone === 'workspace') &&
      !(absolute && binding && insidePath(binding.path, args.path)) && outputFolders?.direct?.(actor, context.write, args.path);
    const sharedTarget = direct && path.resolve(direct.path, args.path || '.');
    const top = direct && args.path?.split(/[\\/]/u)[0];
    const shared = direct && direct.permits(sharedTarget) && (absolute || zone === 'output' || actor.atRoot && !!args.path && args.path !== '.' ||
      actor.plan && top && direct.writePaths?.some(f => f.startsWith(top + '/')) &&
      lstat(path.join(direct.path, top))?.isDirectory() && !lstat(path.join(actor.cwd, top)));
    if (zone === 'output' || namedOutput || shared) {
      if (stillAuthorized && !stillAuthorized()) fail(403, 'Попытка MCP уже завершилась');
      const output = shared ? direct : outputFolders?.access(actor, context.write);
      if (!output) fail(403, 'Папка результатов не подключена. Ведущий чат может вызвать request_output. До выбора доступна запись в temp.');
      const result = outputOperation(output, args, store.dataDir, actor);
      if (actor.plan && !output.external && !output.evidence && (!output.direct || !binding)) {
        // stat and verify_files read and hash the same bytes as read. Only
        // explicitly assigned files can be claimed by inspection alone.
        const prior = actor.observedOutputs;
        const files = prior?.binding === output.id && prior.attempt === actor.plan.attemptId ? prior.files : {};
        const changes = [];
        const observe = (file, info, wrote = false) => {
          if (info.version && (!info.state || info.state === 'ok') && files[file] !== info.version &&
              (wrote || output.writePaths?.includes(file)) && output.allows(file)) changes.push([file, info.version]);
        };
        if (args.action === 'verify_files') {
          const folder = outputPath(output, args.path);
          for (const entry of result.entries) observe(folder ? folder + '/' + entry.name : entry.name, entry);
        } else if (['stat', 'read'].includes(args.action)) observe(outputPath(output, args.path), result);
        else if (['write', 'copy', 'replace'].includes(args.action)) observe(result.path, result, true);
        if (changes.length) {
          actor.observedOutputs = { binding: output.id, attempt: actor.plan.attemptId, files: { ...files, ...Object.fromEntries(changes) } };
          try { store.commitDb(); } catch (error) { actor.observedOutputs = prior; throw error; }
        }
      }
      return result;
    }
    if (scopedGitWriter && zone === 'workspace' && absolute && args.action === 'write') {
      projectDenied('Запись в назначенном дереве требует относительного пути.', workspaceWriteHint);
    }
    const root = zone === 'temp' ? areas.temp : context.root;
    if (!root && actor.atRoot && ['list', 'stat', 'read', 'search', 'git_status'].includes(args.action)) {
      projectDenied('В этом ходе не назначено дерево для запрошенной операции.',
        'Сверьте workspace_ops(action="areas") и workspace_list. Используйте назначенную рабочую копию. Отказ чтения не даёт разрешения публиковать через другой инструмент.');
    }
    if (!root) fail(403, actor.atRoot && binding
      ? 'Для результата используй zone="output" и путь от выбранной папки. Для промежуточных файлов выбери zone="temp".'
      : 'Для сессии не назначено дерево. Доступна собственная временная область');
    const attempt = workspaceAttempt(actor);
    const action = args.action;
    const projects = zone === 'workspace' && context.readableProjects;
    // Both workspace_list and areas return absolute paths. For reads only,
    // resolve them through the same component and scope checks as relative paths.
    let input = action === 'list' && args.path === '.' ? '' : args.path;
    if (zone === 'workspace' && absolute && (['list', 'stat', 'read', 'search'].includes(action) || projects && action === 'git_status')) {
      if (!insidePath(root, input) || input.split(/[\\/]/).includes('..')) fail(403, 'Укажите путь внутри назначенной папки.');
      input = path.relative(root, input);
    }
    const canRead = (file, listing, allowed = projects) => !insidePath(store.dataDir, file) &&
      allowed.some(dir => insidePath(dir, file) || listing && insidePath(file, dir));
    if (projects) {
      if (action === 'git_status') {
        const target = path.join(root, ...pathParts(input));
        const selected = scope => actor.atRoot && sessions.rootShellAllowed?.(actor) && scope.root === root &&
          scope.readableProjects?.some(dir => samePath(dir, target)) && !insidePath(store.dataDir, target) &&
          store.db.workspaces.some(w => w.isGit && w.path && samePath(w.path, target));
        if (!selected(context)) projectDenied('Для git_status нужен корень выбранного Git-проекта.',
          'Сверьте workspace_list и укажите в path путь доступного проекта. Общая папка не является его рабочим деревом.');
        if (stillAuthorized && !stillAuthorized()) fail(409, 'Область чтения изменилась');
        const dir = locate(root, input);
        const branchBase = args.prepare_branch ? await prepareBase?.(actor, dir.abs) : undefined;
        const status = await actualStatus(dir.abs);
        const now = authorize(actor);
        if (!selected(now) || context.turn !== now.turn || workspaceAttempt(actor) !== attempt || stillAuthorized && !stillAuthorized()) {
          fail(409, 'Область чтения изменилась');
        }
        return { stdout: redactHistory(status.slice(0, 20000)), ...(branchBase && { branchBase }) };
      }
      if (!['list', 'stat', 'read', 'search', 'keep'].includes(action)) {
        fail(403, 'Для результатов используйте zone="temp". Сборки запускайте из соответствующего проекта через run_shell_command.');
      }
      const target = path.join(root, ...pathParts(input));
      if (!canRead(target, action === 'list')) projectDenied('Проект вне области чтения.',
        'Выберите доступный проект через workspace_list. Укажите путь от общей папки или полный путь внутри проекта.');
    }
    const entry = () => locate(root, input);
    const plain = context.plainWorkspace;
    const plainRootId = context.plainRootId ?? actor.plainRootId;
    const scopedPlain = zone === 'workspace' && (!!plain || !!plainRootId && workspaceFenced(actor));
    const sameProject = (now) => !plain || (!now.git && now.plainWorkspace === plain && now.plainRootId === context.plainRootId &&
      plain.id === actor.workspaceId && !plain.kind && !plain.isGit && store.db.workspaces.includes(plain));
    if (scopedPlain) {
      const ws = store.db.workspaces.find(w => w.id === actor.workspaceId);
      await assertPlainAccess(ws, root, plainRootId, input, context.excludeFromCommit);
      if (!sameProject(authorize(actor)) || workspaceAttempt(actor) !== attempt || !store.db.workspaces.includes(ws)) {
        fail(409, 'Область проекта изменилась');
      }
    }
    if (action === 'git_status') {
      if (zone !== 'workspace' || !context.git) fail(403, 'Git доступен только в назначенном дереве');
      return { stdout: redactHistory((await actualStatus(root)).slice(0, 20000)) };
    }
    if (['check_start', 'check_status', 'check_wait'].includes(action)) {
      if (zone !== 'workspace' || !context.check || !context.git && !plain) fail(403, 'Проверка требует полномочий на назначенный проект');
      const snapshot = () => plain ? plainFolderEvidence(plain, root, context.excludeFromCommit) : candidateEvidence(root);
      const current = actor.workspaceCheck;
      if (action !== 'check_start' && (!args.id || current?.id !== args.id || current.attempt !== attempt)) {
        fail(404, 'Проверка не принадлежит этой попытке');
      }
      if (current?.attempt === attempt && ['queued', 'running'].includes(current.state) && !activeChecks.has(current.id)) {
        current.state = 'interrupted';
        store.commitDb();
        return current;
      }
      const refresh = async () => {
        if (current.state === 'passed' && (!current.fingerprint || current.commandDigest !== hash(configuredCheck(actor.workspaceId) || '') ||
            current.fingerprint !== (await snapshot().catch(() => null))?.fingerprint)) {
          current.state = 'stale';
          store.commitDb();
        }
        return current;
      };
      if (action !== 'check_start') {
        const pending = activeChecks.get(current.id);
        if (action === 'check_wait' && pending) {
          await sessions.withWorkerWait(actor.id, async () => {
            let timer;
            try { await Promise.race([pending, new Promise((resolve) => { timer = setTimeout(resolve, 10000); })]); }
            finally { clearTimeout(timer); }
          });
        }
        return refresh();
      }
      const command = configuredCheck(actor.workspaceId);
      if (!command) fail(409, 'Для проекта не настроена разрешённая проверка');
      if (current?.attempt === attempt && ['queued', 'running'].includes(current.state)) return current;
      if (sessions.skipTests?.(actor) && testCommand(command, root)) return { state: 'skipped', reason: TESTS_REQUIRED };
      const commandDigest = hash(command);
      if (current?.attempt === attempt && current.commandDigest === commandDigest && !args.retry) return refresh();
      if (!plain) await assertGitRoot(root);
      if (actor.workspaceCheck !== current) fail(409, 'Другой вызов уже зарезервировал проверку');
      const check = { id: hash(`${attempt}:${Date.now()}:${process.hrtime.bigint()}`), attempt, commandDigest, state: 'queued' };
      actor.workspaceCheck = check;
      const finish = plain ? null : beginPublicationCheck(store, root, command, true);
      store.commitDb();
      const valid = () => {
        try { const now = authorize(actor); return actor.workspaceCheck === check && now.check && now.root === root && sameProject(now) &&
          workspaceAttempt(actor) === attempt && configuredCheck(actor.workspaceId) === command; } catch { return false; }
      };
      const pending = sessions.integrationExecution(actor, check.id, valid, async () => {
        check.state = 'running';
        store.commitDb();
        const before = await snapshot();
        if (!valid() || plain && before.rootId !== context.plainRootId) fail(409, 'Область проверки изменилась');
        // A subprocess may still own temporary files when a check returns. Never reuse
        // that directory for a new receipt or recursively delete a child's resources.
        const scratch = fs.mkdtempSync(path.join(workspaceAreas(store.dataDir, actor).runtime, 'check-'));
        let result;
        try {
          result = await runCheck({ cwd: root, command, timeoutMs: context.timeoutMs, skipTests: sessions.skipTests?.(actor),
            env: { TEMP: scratch, TMP: scratch, TMPDIR: scratch } });
        } finally {
          try { if (fs.lstatSync(scratch).isDirectory()) fs.rmdirSync(scratch); } catch { /* retained or in use */ }
        }
        const after = await snapshot();
        return { ...result, ...before, stale: !valid() || before.fingerprint !== after.fingerprint };
      }).then(({ ok, code, output, timedOut, stale, skipped, head, fingerprint }) => {
        Object.assign(check, { state: skipped ? 'skipped' : stale ? 'stale' : ok ? 'passed' : 'failed', head, fingerprint, code, timedOut, output: redactHistory(output) });
      }, () => { check.state = 'interrupted'; }).finally(() => {
        activeChecks.delete(check.id);
        finish?.({ ...check, ok: check.state === 'passed', fullTree: true });
        store.commitDb();
        sessions.hooks.claimBackgroundSettled?.(actor);
      });
      activeChecks.set(check.id, pending);
      void pending.catch(() => {});
      return check;
    }
    if (action === 'list') {
      const item = entry();
      if (!item.st.isDirectory()) fail(400, 'Нужна папка');
      const dir = fs.opendirSync(item.abs);
      const entries = [];
      try {
        for (let scanned = 0; scanned < 300; scanned++) {
          const next = dir.readSync();
          if (!next) break;
          if (next.isSymbolicLink() || deniedName.test(next.name)) continue;
          if (projects && !canRead(path.join(item.abs, next.name), next.isDirectory())) continue;
          if (scopedPlain) {
            const rel = item.relative ? item.relative + '/' + next.name : next.name;
            if (isPlainExcluded(rel, context.excludeFromCommit)) continue;
          }
          entries.push({ name: next.name, directory: next.isDirectory() });
        }
      } finally { dir.closeSync(); }
      return { entries };
    }
    if (action === 'stat') {
      const { st, relative } = entry();
      if (zone === 'workspace' && scopedGitWriter && st.isFile() && st.size <= BigInt(maxBytes) &&
          context.writePaths.some(file => samePath(path.join(root, file), path.join(root, relative)))) {
        return opened(root, relative, fs.constants.O_RDONLY, (fd, current) =>
          ({ size: Number(current.size), directory: false, version: hash(bytesOf(fd, current)) }));
      }
      return { size: Number(st.size), directory: st.isDirectory() };
    }
    if (action === 'read' || action === 'search') {
      return opened(root, input, fs.constants.O_RDONLY, (fd, st) => {
        const bytes = bytesOf(fd, st);
        const encoding = action === 'read' && args.encoding === 'base64' ? 'base64' : 'utf8';
        if (encoding === 'utf8' && bytes.includes(0)) fail(400, 'Файл содержит бинарные данные');
        if (action === 'search') return searchPage(bytes.toString('utf8'), args);
        const version = hash(bytes);
        if (args.if_read === undefined) return { ...page(bytes.toString(encoding), args), version };
        // A read ID only suppresses delivery. It never grants access or replaces the write version.
        if (stillAuthorized && !stillAuthorized()) fail(403, 'Попытка MCP уже завершилась');
        const now = authorize(actor);
        if (!sameProject(now) || now.root !== context.root || now.turn !== context.turn || workspaceAttempt(actor) !== attempt) {
          fail(409, 'Область чтения изменилась');
        }
        if (projects && !canRead(path.join(root, ...pathParts(input)), false, now.readableProjects || [])) {
          fail(403, 'Проект больше недоступен для чтения');
        }
        const readId = hash(JSON.stringify([attempt, actor.workspaceId, plainRootId, root, zone, pathParts(input).join('/'), encoding, version,
          ...(args.offset != null || args.limit != null ? [args.offset, args.limit] : [])]));
        if (args.if_read === readId) return { unchanged: true, version };
        return { ...page(bytes.toString(encoding), args), version, readId };
      }, action);
    }
    // Validate the entire target and the existing ancestors first. A missing
    // parent is not a separate grant to create directories in the project.
    const item = locate(root, args.path, { missing: true, missingParents: action === 'write' || action === 'mkdir' && zone === 'temp' });
    if (!item.relative) fail(403, 'Корень области защищён');
    const key = fileKey(attempt, zone, item.relative);
    const own = actor.workspaceArtifacts?.[key];
    // A project file already exists independently of the artifact registry.
    // This is a read-only explanation, never a claim, Git operation or proof
    // that a final artifact has been stored. Owned files still require all
    // write-scope, identity and version checks below.
    if (action === 'keep' && zone === 'workspace' && !own && item.st?.isFile() && !args.temporary) {
      return { kept: false, reason: 'not_temporary',
        hint: 'Файл не зарегистрирован как временный в этой попытке. Для обычных файлов проекта keep не нужен. Если готовите коммит, сверьте статус Git.' };
    }
    if (projects) fail(403, 'Сохранять артефакты можно только в собственной временной области');
    const useTemporary = zone === 'temp' || args.temporary === true || !!own;
    if (plain && zone === 'workspace' && useTemporary) fail(403, 'Для временных файлов используйте область temp');
    const assertWriteScope = (current) => {
      if (workspaceAttempt(actor) !== attempt || zone === 'workspace' &&
          (!current.write || !sameProject(current) || !current.git && !plain || current.root !== root || current.turn !== context.turn ||
            !current.allows(item.relative))) fail(403, 'Путь вне области записи исполнителя');
    };
    assertWriteScope(context);
    if (own?.kept) fail(409, 'Сохранённый артефакт защищён');
    if (['write', 'mkdir', 'remove'].includes(action) && actor.workspaceCheck?.attempt === attempt &&
        activeChecks.has(actor.workspaceCheck.id)) fail(409, 'Артефакт может использоваться активной проверкой');
    const prepareParent = () => {
      if (stillAuthorized && !stillAuthorized()) fail(403, 'Попытка MCP уже завершилась');
      assertWriteScope(authorize(actor));
      const parent = path.posix.dirname(item.relative);
      if (parent !== '.') locate(root, parent, { makeDirs: true });
      return locate(root, item.relative, { missing: true }).abs;
    };
    if (action === 'write') {
      if (typeof args.text !== 'string' || args.text.length > Math.ceil(maxBytes / 3) * 4) fail(400, 'Нужно содержимое до 2 МБ');
      const bytes = Buffer.from(args.text, args.encoding === 'base64' ? 'base64' : 'utf8');
      if (bytes.length > maxBytes || args.encoding === 'base64' && bytes.toString('base64') !== args.text) fail(400, 'Некорректное содержимое файла');
      if (args.temporary && zone === 'workspace') await assertUntracked(root, item.relative, context.baseline);
      const gitBlob = useTemporary && zone === 'workspace'
        ? (await git(root, ['hash-object', '--path=' + item.relative, '--stdin'], { input: bytes })).stdout.trim() : null;
      if (!item.st) {
        if (args.version != null || own) fail(409, 'Файл изменился или был удалён. Сверьте его состояние перед записью');
        fs.writeFileSync(prepareParent(), bytes, { flag: 'wx', mode: 0o600 });
      }
      else {
        if (stillAuthorized && !stillAuthorized()) fail(403, 'Попытка MCP уже завершилась');
        assertWriteScope(authorize(actor));
        if (useTemporary && !own) fail(403, 'Файл существовал до начала операции');
        opened(root, item.relative, fs.constants.O_RDWR, (fd, st) => {
          const version = hash(bytesOf(fd, st));
          if (args.version !== version || (own && (own.identity !== idOf(st) || own.version !== version))) {
            if (scopedGitWriter && zone === 'workspace' && !useTemporary) {
              workspaceVersionConflict('Версия файла не указана или изменилась.');
            }
            fail(409, 'Версия или принадлежность файла изменилась');
          }
          fs.ftruncateSync(fd);
          fs.writeFileSync(fd, bytes);
        });
      }
      const version = hash(bytes);
      if (useTemporary) record(actor, key, { identity: idOf(entry().st), version, directory: false, ...(gitBlob && { gitBlob }) });
      else if (!plain) recordGitWrite(store, item.abs, version, actor.id);
      return { path: item.relative, version };
    }
    if (action === 'mkdir') {
      if (zone !== 'temp' || item.st) fail(403, 'Можно создать только новую папку собственной временной области');
      fs.mkdirSync(prepareParent(), { mode: 0o700 });
      record(actor, key, { identity: idOf(entry().st), directory: true });
      return { path: item.relative };
    }
    if (!own || !item.st || own.identity !== idOf(item.st) || own.directory !== item.st.isDirectory()) fail(403, 'Принадлежность артефакта не подтверждена');
    if (action === 'remove' && zone === 'workspace') {
      if (!Object.entries(actor.workspaceArtifacts).some(([name, artifact]) => name.startsWith(attempt + '/') && artifact.kept)) {
        fail(409, 'Сначала сохраните итоговый артефакт в этой попытке');
      }
      await assertUntracked(root, item.relative, context.baseline);
    }
    assertWriteScope(authorize(actor));
    const latest = entry();
    if (idOf(latest.st) !== own.identity) fail(409, 'Артефакт изменился');
    if (!own.directory) opened(root, item.relative, fs.constants.O_RDONLY, (fd, st) => {
      if (hash(bytesOf(fd, st)) !== own.version) fail(409, 'Содержимое артефакта изменилось');
    });
    if (action === 'keep') {
      if (own.directory) fail(400, 'Сохраните конкретный итоговый файл');
      record(actor, key, { ...own, relative: item.relative, kept: true });
      return { path: item.relative, kept: true, version: own.version };
    }
    if (action !== 'remove') fail(400, 'Неизвестная операция');
    if (own.directory) fs.rmdirSync(latest.abs); // only an empty directory; never descend through a foreign entry
    else fs.unlinkSync(latest.abs);
    if (lstat(latest.abs)) fail(409, 'Удаление артефакта не подтверждено');
    record(actor, key, null);
    return { removed: item.relative, ...(zone === 'workspace' ? { status: redactHistory((await actualStatus(root)).slice(0, 20000)) } : {}) };
  };
}
