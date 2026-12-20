import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { mavenFileLog, projectLogName } from './command-tools.js';

const READ_LIMIT = 64 * 1024;
const LINE_LIMIT = 512;
const KEEP_LINES = 8;
const SAMPLE_BYTES = 256;
const MAVEN = /^(?:\.[/\\])?mvnw?(?:\.cmd)?$/i;
const OPTION = /^(?:-o|--offline|-B|--batch-mode|-ntp|--no-transfer-progress|-e|--errors|-q|--quiet|-am|--also-make|-amd|--also-make-dependents|-fae|--fail-at-end)$/;
const OPTION_VALUE = /^(?:-pl|--projects|-P|--activate-profiles|-T|--threads|-f|--file)$/;
const PROPERTY = /^-D[\w.-]+(?:=[\p{L}\p{N}_.:/\\,+#@*= -]*)?$/u;
const LOG_NAME = /^[\p{L}\p{N}_-][\p{L}\p{N}_ .-]{0,120}\.(?:log|txt)$/iu;
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:[ .]|$)/iu;
const FILTER_TAIL = /^[ \t]*&[ \t]*findstr[ \t]+\/i[ \t]+"BUILD ERROR FAIL"(?:[ \t]+(?:"([^"]+)"|([^ \t|]+)))?(?:[ \t]*\|[ \t]*findstr[ \t]+\/v[ \t]+"jacoco instrument")?[ \t]*$/i;
const PHASE = /^(?:maven-)?(clean|resources|compiler|surefire|failsafe|jar|install)(?:-plugin)?:[\w.-]+:(clean|resources|testResources|compile|testCompile|test|integration-test|verify|jar|install) \([^()]{1,100}\) @ [\w.-]+ ---$/;
const CLASS_NAME = /^(?:[A-Za-z_][A-Za-z0-9_]{0,39}\.)*[A-Za-z_][A-Za-z0-9_$]{0,63}$/;
const REPORT = /^Tests run: (\d{1,8}), Failures: (\d{1,8}), Errors: (\d{1,8}), Skipped: (\d{1,8}), Time elapsed: (\d{1,7}(?:\.\d{1,6})?) s(?: <<< FAILURE!?)? (?:--? )?in (\S+)$/;

const unquote = word => word.startsWith('"') ? word.slice(1, -1) : word;
const pathKey = value => process.platform === 'win32' ? value.toLowerCase() : value;

function localAbsolute(value) {
  return typeof value === 'string' && (process.platform === 'win32' ? /^[a-z]:[/\\]/i.test(value) : /^\/(?!\/)/.test(value));
}

function logPath(command, cwd, home, temp, sentDir) {
  if (typeof command !== 'string' || command.length > 4096 || /[\x00-\x08\x0a-\x1f\x60\x7f^!]/.test(command)) return null;
  const redirect = /^[ \t]*([^<>|&]+?)>[ \t]*(?:"([^"]+)"|([^ \t"<>&|]+))(?=[ \t]|$)(?:[ \t]+2>&1)?(.*)$/.exec(command);
  const option = !redirect && mavenFileLog(command);
  if (!redirect && !option) return null;
  const [, invocation, quoted, bare, suffix] = redirect ?? [null, option.invocation, option.file, null, ''];
  const prefix = invocation.trim().replace(/([ \t])(-D[\w.-]+=)"([^"]+)"/gu, '$1"$2$3"');
  if (prefix.includes('%')) return null;
  const words = prefix.match(/"[^"]+"|[^" \t]+/g) ?? [];
  const executable = unquote(words[0] ?? '');
  const installed = localAbsolute(executable) && path.normalize(executable) === executable &&
    !/[*?;$']/u.test(executable) && path.basename(path.dirname(executable)).toLowerCase() === 'bin' &&
    /^mvn(?:\.cmd)?$/i.test(path.basename(executable));
  if (words.join(' ') !== prefix.replace(/"[^"]+"|[ \t]+/g, match => match[0] === '"' ? match : ' ') ||
      !installed && !MAVEN.test(executable)) return null;
  const args = words.slice(1).map(unquote);
  while (OPTION.test(args.at(-1) ?? '')) args.pop();
  const goal = args.pop();
  if (!['test', 'verify', 'install'].includes(goal)) return null;
  const verifyOnly = goal === 'verify' && args.at(-1) !== 'clean';
  if (goal === 'verify' && !verifyOnly) args.pop();
  for (let i = 0; i < args.length; i++) {
    if (OPTION.test(args[i]) || PROPERTY.test(args[i])) continue;
    if (!OPTION_VALUE.test(args[i]) || !/^[\p{L}\p{N}_.:/\\,+ -]+$/u.test(args[++i] ?? '')) return null;
  }

  const raw = quoted ?? bare;
  const chatLog = localAbsolute(sentDir) && localAbsolute(raw) && path.dirname(raw) === sentDir && projectLogName(path.basename(raw));
  if (verifyOnly && !chatLog) return null;
  const suffixMatch = suffix.trim() && FILTER_TAIL.exec(suffix);
  if (suffix.trim() && !suffixMatch) return null;
  const filterFile = suffixMatch && (suffixMatch[1] ?? suffixMatch[2]);
  if (filterFile && filterFile !== raw) return null;
  if (!localAbsolute(cwd) || !localAbsolute(home) || /[<>"|&*?$;']/u.test(raw) ||
      /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(raw)) return null;
  const temporary = /^%TEMP%\\([^\\/]+)$/iu.exec(raw);
  if (temporary) {
    const name = temporary[1];
    return localAbsolute(temp) && LOG_NAME.test(name) && !DEVICE_NAME.test(name) ? path.join(temp, name) : null;
  }
  if (raw.includes('%')) return null;
  const local = projectLogName(raw);
  if (local && path.basename(raw) === local) return path.join(cwd, local);
  const absolute = localAbsolute(raw);
  if (!absolute && (/^[/\\]/.test(raw) || raw.includes(':'))) return null;
  const file = path.resolve(cwd, raw);
  const base = path.basename(file);
  if (!LOG_NAME.test(base) || DEVICE_NAME.test(base)) return null;
  const parent = pathKey(path.dirname(file));
  if (chatLog && file === raw) return file;
  if (option && localAbsolute(temp) && path.dirname(file) === temp && file === raw && projectLogName(base)) return file;
  if (parent !== pathKey(path.resolve(home, '.gigacode', 'tmp')) &&
      parent !== pathKey(path.resolve(cwd, 'target'))) return null;
  return file;
}

function identity(stat) {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

function checkedPath(file) {
  const root = path.parse(file).root;
  const parts = file.slice(root.length).split(path.sep);
  const directoryIds = [];
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    const dir = fs.lstatSync(current, { bigint: true });
    if (!dir.isDirectory() || !dir.ino) return null;
    directoryIds.push(identity(dir));
  }
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || !stat.ino ||
      pathKey(fs.realpathSync.native(file)) !== pathKey(file)) return null;
  return { stat, key: [...directoryIds, identity(stat)].join('/') };
}

function read(fd, start, length) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const size = fs.readSync(fd, buffer, offset, length - offset, start + offset);
    if (size === 0) break;
    offset += size;
  }
  return buffer.subarray(0, offset);
}

function fingerprint(fd, size) {
  const hash = createHash('sha256');
  hash.update(read(fd, 0, Math.min(size, SAMPLE_BYTES)));
  if (size > SAMPLE_BYTES) {
    const start = Math.max(SAMPLE_BYTES, size - SAMPLE_BYTES);
    hash.update(read(fd, start, size - start));
  }
  return hash.digest('hex');
}

function emptyProgress(updatedAt, partial = false) {
  return { updatedAt, tests: null, failed: null, errors: null, skipped: null, reports: null, partial, lines: [] };
}

function safeClass(name) {
  return name.length <= 160 && CLASS_NAME.test(name) &&
    /(?:^|\.)(?:[A-Z][A-Za-z0-9_$]*|[A-Za-z_][A-Za-z0-9_]*(?:Test|Tests|TestCase|IT|ITCase)(?:\$[A-Za-z0-9_$]+)?)$/.test(name);
}

function summarize(progress, raw) {
  const line = raw.replace(/\x1b\[(?:\d{1,3}(?:;\d{1,3}){0,7})?m/g, '').trimEnd();
  const record = /^\[(INFO|WARNING|ERROR)\] (.+)$/.exec(line);
  if (!record) return;
  const [, level, body] = record;
  const running = level === 'INFO' && /^Running (\S+)$/.exec(body);
  const report = REPORT.exec(body);
  const phase = level === 'INFO' && body.startsWith('--- ') && PHASE.exec(body.slice(4));
  let safe;
  if (running && safeClass(running[1])) {
    safe = 'Running ' + running[1];
  } else if (report && safeClass(report[6])) {
    const [tests, failed, errors, skipped] = report.slice(1, 5).map(Number);
    if (failed + errors + skipped > tests) return;
    if (!progress.partial) {
      progress.tests = (progress.tests ?? 0) + tests;
      progress.failed = (progress.failed ?? 0) + failed;
      progress.errors = (progress.errors ?? 0) + errors;
      progress.skipped = (progress.skipped ?? 0) + skipped;
      progress.reports = (progress.reports ?? 0) + 1;
    }
    safe = 'Tests run: ' + tests + ', Failures: ' + failed + ', Errors: ' + errors + ', Skipped: ' + skipped +
      ', Time elapsed: ' + Number(report[5]) + ' s -- in ' + report[6];
  } else if (phase) {
    safe = phase[1] + ':' + phase[2];
  } else if (level === 'INFO' && /^(?:BUILD SUCCESS|BUILD FAILURE)$/.test(body)) {
    safe = body;
  } else if (level === 'INFO' && /^Total time: {1,3}\d{1,7}(?:\.\d{1,6})? s$/.test(body)) {
    safe = 'Total time: ' + Number(body.slice(11, -2)) + ' s';
  }
  if (safe) {
    progress.lines.push(safe);
    if (progress.lines.length > KEEP_LINES) progress.lines.shift();
  }
}

/** For a confirmed live process. Keep the returned cursor in memory for that process only. */
export function observeBuildLog(command, { cwd, home, temp, sentDir, startedAt, now }, prior) {
  const file = logPath(command, cwd, home, temp, sentDir);
  if (!file || !Number.isFinite(startedAt) || !Number.isFinite(now) || now < startedAt) return null;
  const previous = prior?.startedAt === startedAt ? prior : null;
  if (previous?.lost) return { progress: previous.progress, cursor: previous };
  const unavailable = () => {
    if (!previous) return null;
    const progress = emptyProgress(now, true);
    return { progress, cursor: { file, startedAt, lost: true, progress } };
  };
  if (previous && previous.file !== file) return unavailable();
  let fd;
  try {
    const candidate = checkedPath(file);
    if (!candidate || candidate.stat.mtimeMs < startedAt || candidate.stat.size > BigInt(Number.MAX_SAFE_INTEGER) ||
        previous && candidate.key !== previous.key) return unavailable();
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || identity(stat) !== identity(candidate.stat) ||
        checkedPath(file)?.key !== candidate.key || stat.mtimeMs < startedAt ||
        stat.size > BigInt(Number.MAX_SAFE_INTEGER)) return unavailable();
    const size = Number(stat.size);
    if (previous && (size < previous.size || fingerprint(fd, previous.size) !== previous.fingerprint ||
        size === previous.size && stat.mtimeNs !== previous.mtimeNs)) return unavailable();
    if (previous && size === previous.size) return { progress: previous.progress, cursor: previous };

    const start = Math.max(previous?.offset ?? 0, size - READ_LIMIT);
    const omitted = start > (previous?.offset ?? 0);
    let discard = omitted || previous?.discard === true;
    const content = read(fd, start, size - start);
    const sample = fingerprint(fd, size);
    const final = fs.fstatSync(fd, { bigint: true });
    if (content.length !== size - start || final.size < stat.size ||
        final.size === stat.size && final.mtimeNs !== stat.mtimeNs ||
        checkedPath(file)?.key !== candidate.key) return unavailable();

    const old = previous?.progress;
    const progress = omitted || !old ? emptyProgress(now, omitted) : { ...old, lines: [...old.lines] };
    let position = 0;
    for (let newline = content.indexOf(10); newline !== -1; newline = content.indexOf(10, position)) {
      if (!discard && newline - position <= LINE_LIMIT) summarize(progress, content.toString('utf8', position, newline));
      discard = false;
      position = newline + 1;
    }
    // Reread a short unfinished row after the next append. Never store raw log bytes in the cursor.
    if (content.length - position > LINE_LIMIT || discard) {
      position = content.length;
      discard = true;
    }
    const changed = !old || progress.partial !== old.partial || progress.reports !== old.reports ||
      progress.lines.length !== old.lines.length || progress.lines.some((line, i) => line !== old.lines[i]);
    const result = changed ? { ...progress, updatedAt: now } : old;
    return { progress: result, cursor: {
      file, startedAt, key: candidate.key, size, offset: start + position, discard,
      fingerprint: sample, mtimeNs: stat.mtimeNs, progress: result,
    } };
  } catch {
    return unavailable();
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
