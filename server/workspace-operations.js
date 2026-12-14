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

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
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

function locate(root, input, { missing = false, makeDirs = false } = {}) {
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
    if (!st && missing && index === parts.length - 1) break;
    if (!st) fail(404, 'Путь не найден');
    realEntry(abs, st);
  }
  return { abs, st, relative: parts.join('/') };
}

export function workspaceAttempt(actor) {
  return hash(JSON.stringify([actor.id, actor.plan?.planId, actor.plan?.nodeId, actor.plan?.revision, actor.plan?.attemptId])).slice(0, 24);
}

export const workspaceFenced = (actor) => !!(actor?.plan || actor?.readOnly || actor?.workflowVerifier ||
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

export function workspaceAreas(dataDir, actor) {
  const relative = `runs/${actor.id}/scratch/${workspaceAttempt(actor)}`;
  return {
    temp: locate(fs.realpathSync.native(dataDir), relative + '/files', { makeDirs: true }).abs,
    runtime: locate(fs.realpathSync.native(dataDir), relative + '/runtime', { makeDirs: true }).abs,
  };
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

function opened(root, relative, mode, perform) {
  const item = locate(root, relative);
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

export function createWorkspaceOperations({ store, sessions, authorize, acceptedProducer, configuredCheck }) {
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
    const zone = args.zone ?? 'workspace';
    if (zone !== 'temp' && zone !== 'workspace') fail(400, 'Неизвестная область');
    if (args.action === 'artifact_read') {
      const owner = acceptedProducer(actor, args.source_node);
      const temp = workspaceAreas(store.dataDir, owner).temp;
      const { relative } = locate(temp, args.path);
      const artifact = owner.workspaceArtifacts?.[fileKey(workspaceAttempt(owner), 'temp', relative)];
      if (!artifact?.kept || artifact.directory) fail(403, 'Файл не сохранён как итоговый артефакт принятого узла');
      return opened(temp, relative, fs.constants.O_RDONLY, (fd, st) => {
        const content = bytesOf(fd, st);
        if (idOf(st) !== artifact.identity || hash(content) !== artifact.version) fail(409, 'Сохранённый артефакт изменился');
        return { content: content.toString(args.encoding === 'base64' ? 'base64' : 'utf8'), version: artifact.version };
      });
    }
    const areas = workspaceAreas(store.dataDir, actor);
    if (args.action === 'areas') return { temporary: areas.temp, workspace: context.root, access: context.write ? 'writer' : 'read-only' };
    const root = zone === 'temp' ? areas.temp : context.root;
    if (!root) fail(403, 'Для сессии не назначено дерево. Доступна собственная временная область');
    const attempt = workspaceAttempt(actor);
    const action = args.action;
    const input = action === 'list' && args.path === '.' ? '' : args.path;
    const projects = zone === 'workspace' && context.readableProjects;
    const canRead = (file, listing, allowed = projects) => !insidePath(store.dataDir, file) &&
      allowed.some(dir => insidePath(dir, file) || listing && insidePath(file, dir));
    if (projects) {
      if (!['list', 'stat', 'read', 'search', 'keep'].includes(action)) {
        fail(403, 'Для результатов используйте zone="temp". Сборки запускайте из соответствующего проекта через run_shell_command.');
      }
      const target = path.join(root, ...pathParts(input));
      if (!canRead(target, action === 'list')) fail(403, 'Выберите зарегистрированный проект через workspace_list.');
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
        const result = await runCheck({ cwd: root, command, timeoutMs: context.timeoutMs, skipTests: sessions.skipTests?.(actor),
          env: { TEMP: areas.runtime, TMP: areas.runtime, TMPDIR: areas.runtime } });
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
      const { st } = entry();
      return { size: Number(st.size), directory: st.isDirectory() };
    }
    if (action === 'read' || action === 'search') {
      if (action === 'search' && (typeof args.text !== 'string' || !args.text.length || args.text.length > 500)) fail(400, 'Нужна строка поиска до 500 символов');
      return opened(root, args.path, fs.constants.O_RDONLY, (fd, st) => {
        const bytes = bytesOf(fd, st);
        const encoding = action === 'read' && args.encoding === 'base64' ? 'base64' : 'utf8';
        if (encoding === 'utf8' && bytes.includes(0)) fail(400, 'Файл содержит бинарные данные');
        if (action === 'search') return { matches: bytes.toString('utf8').split('\n')
          .flatMap((line, index) => line.includes(args.text) ? [{ line: index + 1, text: line.slice(0, 1000) }] : []).slice(0, 100) };
        const version = hash(bytes);
        if (args.if_read === undefined) return { content: bytes.toString(encoding), version };
        // A read ID only suppresses delivery. It never grants access or replaces the write version.
        if (stillAuthorized && !stillAuthorized()) fail(403, 'Попытка MCP уже завершилась');
        const now = authorize(actor);
        if (!sameProject(now) || now.root !== context.root || now.turn !== context.turn || workspaceAttempt(actor) !== attempt) {
          fail(409, 'Область чтения изменилась');
        }
        if (projects && !canRead(path.join(root, ...pathParts(input)), false, now.readableProjects || [])) {
          fail(403, 'Проект больше недоступен для чтения');
        }
        const readId = hash(JSON.stringify([attempt, actor.workspaceId, plainRootId, root, zone, args.path, encoding, version]));
        if (args.if_read === readId) return { unchanged: true, version };
        return { content: bytes.toString(encoding), version, readId };
      });
    }
    const item = locate(root, args.path, { missing: true });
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
    if (action === 'write') {
      if (typeof args.text !== 'string' || args.text.length > Math.ceil(maxBytes / 3) * 4) fail(400, 'Нужно содержимое до 2 МБ');
      const bytes = Buffer.from(args.text, args.encoding === 'base64' ? 'base64' : 'utf8');
      if (bytes.length > maxBytes || args.encoding === 'base64' && bytes.toString('base64') !== args.text) fail(400, 'Некорректное содержимое файла');
      if (args.temporary && zone === 'workspace') await assertUntracked(root, item.relative, context.baseline);
      const gitBlob = useTemporary && zone === 'workspace'
        ? (await git(root, ['hash-object', '--path=' + item.relative, '--stdin'], { input: bytes })).stdout.trim() : null;
      assertWriteScope(authorize(actor));
      if (!item.st) fs.writeFileSync(locate(root, item.relative, { missing: true }).abs, bytes, { flag: 'wx', mode: 0o600 });
      else {
        if (useTemporary && !own) fail(403, 'Файл существовал до начала операции');
        opened(root, item.relative, fs.constants.O_RDWR, (fd, st) => {
          const version = hash(bytesOf(fd, st));
          if (args.version !== version || (own && (own.identity !== idOf(st) || own.version !== version))) fail(409, 'Версия или принадлежность файла изменилась');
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
      fs.mkdirSync(item.abs, { mode: 0o700 });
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
      record(actor, key, { ...own, kept: true });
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
