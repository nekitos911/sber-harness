import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { git, isService, localWorktree } from './git.js';
import { insidePath, samePath } from './workspace-paths.js';
import { redactHistory } from './acp-recovery.js';
import { resolveInside } from './fs.js';
import { inspectToolResult } from './required-mcp.js';
import { checkShellName, commandName } from './command-tools.js';
import { mutationTool } from './turn-mutations.js';

export function reviewVerdict({ status, summary, verdict, findings }) {
  if (status !== 'done') return 'INCONCLUSIVE';
  if (verdict != null) {
    if (!Array.isArray(findings) || !findings.every((item) =>
      item && ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(item.severity) && typeof item.message === 'string' && item.message.trim())) {
      return 'INCONCLUSIVE';
    }
    if (verdict === 'APPROVED' && findings.some((item) => ['CRITICAL', 'HIGH'].includes(item.severity))) return 'INCONCLUSIVE';
    return ['APPROVED', 'CHANGES_REQUESTED'].includes(verdict) ? verdict : 'INCONCLUSIVE';
  }

  const lines = String(summary).trim().split(/\r?\n/);
  const marker = /^\s*VERDICT:/i;
  const last = lines.pop()?.match(/^VERDICT: (APPROVED|CHANGES_REQUESTED)$/);
  if (!last || lines.some((line) => marker.test(line))) return 'INCONCLUSIVE';
  if (last[1] === 'APPROVED' && lines.some((line) => /^\s*(?:[-*]\s*)?(?:\*\*)?(?:CRITICAL|HIGH)\b/i.test(line))) return 'INCONCLUSIVE';
  return last[1];
}

export async function parentBaseline(cwd, exclude = []) {
  const { stdout } = await git(cwd, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ':/', ...exclude.map((pattern) => `:(top,exclude)${pattern}`)]);
  if (stdout) throw Object.assign(new Error('В родительском дереве есть незакоммиченные правки. Сохрани их на месте. Не очищай дерево для допуска плана.'), { status: 409, code: 'DIRTY_PARENT' });
  return (await git(cwd, ['rev-parse', '--verify', 'HEAD'])).stdout.trim();
}

export async function candidateEvidence(cwd, exclude = []) {
  const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).stdout.trim();
  const head = (await git(root, ['rev-parse', '--verify', 'HEAD'])).stdout.trim();
  const diff = ['--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv', '--binary', '--no-color', '--ignore-submodules=none'];
  const paths = ['--', ':/', ...exclude.map((pattern) => `:(top,exclude)${pattern}`)];
  const [index, worktree, untracked] = await Promise.all([
    git(root, [...diff, '--cached', head, ...paths]),
    git(root, [...diff, ...paths]),
    git(root, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const hash = createHash('sha256');
  const append = (value) => hash.update(String(Buffer.byteLength(value))).update(':').update(value);
  append(head);
  append(index.stdout);
  append(worktree.stdout);
  let bytes = 0, entries = 0;
  async function capture(file, nested = false) {
    if (isService(file, exclude)) return;
    const absolute = path.resolve(root, file);
    if (!insidePath(root, absolute) || samePath(root, absolute)) throw new Error('Путь вне снимка');
    const stat = await fs.lstat(absolute).catch(error => {
      if (nested && error.code === 'ENOENT') return null; // a deleted tracked file
      throw error;
    });
    append(file);
    if (!stat) { append('deleted'); return; }
    append(String(stat.mode));
    if (stat.isDirectory() && !nested && file.endsWith('/')) {
      // Git reports an untracked repository as a single directory. Never run its diff filters.
      const marker = path.join(absolute, '.git');
      if (!samePath(absolute, await fs.realpath(absolute))) {
        throw new Error('Подменён каталог вложенного репозитория');
      }
      const markerStat = await fs.lstat(marker);
      if (!markerStat.isDirectory()) {
        const pointer = markerStat.isFile() && markerStat.size <= 4096 &&
          /^gitdir: (.+)$/u.exec((await fs.readFile(marker, 'utf8')).trim());
        const dir = pointer && path.resolve(absolute, pointer[1]);
        if (!dir || !insidePath(root, dir) || !samePath(dir, await fs.realpath(dir))) {
          throw new Error('Не подтверждены границы вложенного репозитория: ' + file);
        }
      }
      const tree = localWorktree(absolute);
      if (!tree || !samePath(tree.root, absolute) || !insidePath(root, tree.commonDir)) {
        throw new Error('Не подтверждены границы вложенного репозитория: ' + file);
      }
      const run = (...args) => git(absolute, ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], { maxBuffer: 8 * 1024 * 1024 });
      const [revision, staged, files] = await Promise.all([
        run('rev-parse', '--verify', 'HEAD'), run('ls-files', '--stage', '-z'),
        run('ls-files', '--cached', '--others', '--exclude-standard', '-z'),
      ]);
      append('repository');
      append(tree.commonDir);
      append(tree.branch ?? '');
      append(revision.stdout);
      append(staged.stdout);
      const names = [...new Set(files.stdout.split('\0').filter(Boolean))].sort();
      entries += names.length;
      if (entries > 50000) throw new Error('Снимок вложенных репозиториев превышает 50 000 файлов');
      for (const name of names) {
        const parent = path.dirname(path.resolve(absolute, name));
        if (!insidePath(absolute, parent)) throw new Error('Путь вне вложенного репозитория');
        await capture(file + name, true);
      }
    } else if (stat.isSymbolicLink()) append(await fs.readlink(absolute));
    else if (stat.isFile()) {
      if (nested && !samePath(absolute, await fs.realpath(absolute))) throw new Error('Подменён путь файла в снимке');
      bytes += stat.size;
      if (bytes > 64 * 1024 * 1024) throw new Error('Снимок непроиндексированных файлов превышает 64 МиБ');
      const content = createHash('sha256');
      let length = 0;
      for await (const chunk of createReadStream(absolute)) {
        length += chunk.length;
        if (length > stat.size) throw new Error('Файл изменился при снятии снимка');
        content.update(chunk);
      }
      const after = await fs.lstat(absolute);
      if (length !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ino !== stat.ino) throw new Error('Файл изменился при снятии снимка');
      append(content.digest('hex'));
    } else throw new Error('Неподдерживаемый тип файла в снимке: ' + file);
  }
  for (const file of untracked.stdout.split('\0').filter(Boolean).sort()) await capture(file);
  return { head, fingerprint: hash.digest('hex') };
}


const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const canonical = (value) => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value;
const scalar = (value) => value === null || ['string', 'number', 'boolean'].includes(typeof value);
const sensitive = /(?:password|credential|secret|authorization|token|api[_-]?key|cookies?)/i;

// Only the provider's existing structured result or a JSON document in its output. Never infer outcome from prose.
export function structuredObservation(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  try {
    let encoded = JSON.stringify(raw);
    if (Buffer.byteLength(encoded) > 32768) {
      if (raw.type !== 'shell_result' || raw.version !== 1 || typeof raw.text !== 'string' || raw.text !== raw.output) return undefined;
      // Keep the full output for verdict checks and drop only its exact duplicate.
      const { text, ...compact } = raw;
      encoded = JSON.stringify(compact);
      if (Buffer.byteLength(encoded) > 32768) return undefined;
    }
    const observation = JSON.parse(encoded, (key, value) => sensitive.test(key) ? undefined
      : typeof value === 'string' ? redactHistory(value) : value);
    return Buffer.byteLength(JSON.stringify(observation)) <= 32768 ? observation : undefined;
  } catch { return undefined; }
}

function observedData(tool) {
  if (tool.observation) return tool.observation;
  if (typeof tool.output !== 'string' || Buffer.byteLength(tool.output) > 32768) return undefined;
  try { return structuredObservation(JSON.parse(tool.output)); } catch { return undefined; }
}

export function observedShell(message, data = observedData(message.tool)) {
  return data?.type === 'shell_result' && data.version === 1 && data.outcome === 'completed' && !data.signal &&
    !data.error && data.truncated === false && Number.isInteger(data.exitCode) && typeof data.directory === 'string' ? data : null;
}

function confirmedShell(message, cwd, data) {
  const { tool } = message;
  const shell = observedShell(message, data);
  if (!shell || tool.mcpCall || tool.mcpIdentityConflict || tool.unconfirmed || tool.timedOut ||
      tool.isError || tool.outputTruncated || !sameEvidenceTree(shell.directory, cwd) ||
      (tool.exitCode != null && tool.exitCode !== shell.exitCode) ||
      (tool.status !== 'ok' && !(tool.status === 'error' && shell.exitCode !== 0))) return null;
  return shell;
}

export function sameEvidenceTree(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !path.isAbsolute(a) || !path.isAbsolute(b)) return false;
  const normalize = (value) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalize(a) === normalize(b);
}

function evidenceInputInTree(input, root) {
  const isPath = /^(?:path|file|file_path|filepath|filename|cwd|directory|paths|absolute_path|relative_path|dir_path|workspace_path)$/i;
  const inside = (value) => {
    if (typeof value !== 'string') return true;
    if (/^https?:\/\//i.test(value)) return true;
    if (!root || value.includes('://') || /^[a-z]:[^/\\]/i.test(value)) return false;
    try { resolveInside(root, value); return true; } catch { return false; }
  };
  return Object.entries(input).every(([key, value]) => {
    if (isPath.test(key)) return (Array.isArray(value) ? value : [value]).every(inside);
    return !value || typeof value !== 'object' || evidenceInputInTree(value, root);
  });
}

export function makeEvidenceProbe(args, requirementKey, actor, messages, cwd) {
  const { requirementId, tool, input, expect } = args;
  const keyPath = expect?.path;
  const projectRead = /^(?:mcp__harness__|harness\.)workspace_ops$/.test(tool) && input?.action === 'read' &&
    (input.zone ?? 'workspace') === 'workspace' && typeof input.path === 'string' && input.path.trim() &&
    Object.keys(input).every(k => ['action', 'zone', 'path', 'offset', 'limit'].includes(k)) &&
    keyPath?.length === 1 && keyPath[0] === 'content' && typeof expect.value === 'string' && expect.value.trim();
  if (typeof tool !== 'string' || !/^[\w.:-]{1,120}$/.test(tool) || !projectRead && /^(?:(?:mcp__)?harness[_.]|workflow_|worker_|question_|task_)|^(?:agent|fork|tool_search|read_chat_history|inspect_context|send_message|workspace_list|plan_status|whoami)$/i.test(tool) ||
    !input || typeof input !== 'object' || Array.isArray(input) || Buffer.byteLength(JSON.stringify(input)) > 4096 || !evidenceInputInTree(input, cwd) ||
    !Array.isArray(keyPath) || keyPath.length < 1 || keyPath.length > 8 || keyPath.some((key) => typeof key !== 'string' ||
      !/^(?:\$text|[\w-]{1,80})$/.test(key) || sensitive.test(key) || ['constructor', 'prototype', '__proto__'].includes(key)) ||
    !['equals', 'contains'].includes(expect.op) || !scalar(expect.value) ||
    (typeof expect.value === 'string' && (expect.value.length > 500 || redactHistory(expect.value) !== expect.value)) ||
    (expect.op === 'contains' && (typeof expect.value !== 'string' || !expect.value.length)) ||
    (keyPath.includes('$text') && keyPath.length !== 1) ||
    (keyPath.length === 1 && keyPath[0] === 'exitCode' &&
      !(keyPath[0] === 'exitCode' && expect.op === 'equals' && Number.isInteger(expect.value) && expect.value > 0))) return null;
  if (JSON.stringify(input, (key, item) => sensitive.test(key) ? '[redacted]' : typeof item === 'string' ? redactHistory(item) : item) !== JSON.stringify(input)) return null;
  const selector = digest(canonical(input));
  const assertion = { path: keyPath, op: expect.op, value: expect.value };
  return {
    key: digest([requirementKey, tool, selector, assertion]), requirementId, requirementKey, tool, selector, input: canonical(input), expect: assertion,
    actor: actor.id, turn: actor.turnCount ?? 0, lease: actor.mcpLease?.id, after: messages.at(-1)?.id ?? null,
  };
}

const httpStatusFields = ['status', 'statusCode', 'httpStatus', 'httpStatusCode'];
const httpStatus = (value) => Number.isInteger(value) && value >= 100 && value <= 599;
const temporarilyUnavailable = new Set([408, 425, 429, 502, 503, 504]);

function responseStatus(raw) {
  return [raw?.response, raw].flatMap((response) => httpStatusFields.map((key) => response?.[key])).find(httpStatus);
}

// File contents can themselves be examples of failed responses.
const fileRead = (tool) => /(?:^|[_.])read_file$/i.test(tool.name);

function evaluateProbe(probe, message, cwd, expectedRejection = false) {
  const { tool } = message;
  const raw = observedData(tool);
  const shell = confirmedShell(message, cwd, raw);
  const { path: keys, op, value } = probe.expect;
  if (!shell && (tool.execution || commandName(tool.name) || raw?.type === 'shell_result')) return { state: 'unknown' };
  if (shell?.exitCode && keys[0] !== 'exitCode' && !expectedRejection) return { state: 'failed', actual: shell.exitCode };
  if (tool.status === 'running') return { state: 'unknown' };
  const actual = keys[0] === '$text' ? (shell?.output ?? tool.output) : keys.reduce((node, key) =>
    node != null && typeof node === 'object' && Object.hasOwn(node, key) ? node[key] : undefined, raw);
  const passed = actual !== undefined && scalar(actual) &&
    (op === 'contains' ? typeof actual === 'string' && actual.includes(value) : actual === value);
  const statusOnly = httpStatusFields.includes(keys.at(-1)) && httpStatus(actual);
  const statusPath = keys.length === 1 || keys.length === 2 && keys[0] === 'response';
  const negativeHttp = statusOnly && statusPath && actual >= 400 && actual === responseStatus(raw);
  if (passed && (negativeHttp || shell?.exitCode > 0 && keys[0] === 'exitCode')) {
    return { state: 'passed', expectedRejection: true };
  }
  const status = responseStatus(raw);
  if (temporarilyUnavailable.has(status) && !expectedRejection) return { state: 'unavailable', actual: status };
  const inspection = !shell && !expectedRejection && !fileRead(tool) ? inspectToolResult(tool) : null;
  if (inspection && inspection.state !== 'passed') return { state: inspection.state };
  const caution = inspection?.warnings ? { warnings: true } : {};
  if ((tool.status !== 'ok' && !shell) || actual === undefined || !scalar(actual)) return { state: 'unknown' };
  if (statusOnly && passed) return { state: 'supporting', ...caution };
  return passed ? { state: 'passed', ...caution } : { state: 'failed', actual: typeof actual === 'string' ? redactHistory(actual).slice(0, 300) : actual };
}

function matchesProbeInput(probe, tool) {
  const input = tool.input ?? {};
  if (digest(canonical(input)) === probe.selector) return true;
  // The native runner may append a display label after workflow_expect. Keep
  // the original selector and log intact, including explicitly requested fields.
  if (probe.tool !== 'run_shell_command' || tool.mcpCall || tool.mcpIdentityConflict ||
      typeof input.description !== 'string' || typeof input.command !== 'string' || !input.command.trim() ||
      Object.hasOwn(probe.input ?? {}, 'description')) return false;
  const { description, ...execution } = input;
  return digest(canonical(execution)) === probe.selector;
}

export function outcomeOfProbes(verification, actor, messages) {
  const cwd = verification.candidate?.cwd ?? actor.cwd;
  const checks = Object.values(verification.probes ?? {}).map((probe) => {
    const offset = probe.after ? messages.findIndex((message) => message.id === probe.after) : -1;
    const matches = probe.actor === actor.id && probe.turn === (actor.turnCount ?? 0) && probe.lease && (!actor.mcpLease?.id || actor.mcpLease.id === probe.lease) && (!probe.after || offset >= 0) ? messages.slice(offset + 1).filter((message) =>
      message.kind === 'tool' && message.sessionId === actor.id && message.turn === probe.turn &&
      message.tool?.evidenceLease === probe.lease && message.at >= verification.at && ['running', 'ok', 'error'].includes(message.tool?.status) &&
      message.tool.name === probe.tool && matchesProbeInput(probe, message.tool)) : [];
    return { probe, matches };
  });
  const rejections = new Set();
  for (const { probe, matches } of checks) {
    if (probe.expect.op !== 'equals' || !Number.isInteger(probe.expect.value) ||
        !['exitCode', ...httpStatusFields].includes(probe.expect.path.at(-1))) continue;
    for (const message of matches) {
      if (evaluateProbe(probe, message, cwd).expectedRejection) rejections.add(digest([probe.requirementKey, message.id]));
    }
  }
  return checks.map(({ probe, matches }) => {
    const results = matches.map((message) => ({
      ...evaluateProbe(probe, message, cwd, rejections.has(digest([probe.requirementKey, message.id]))),
      observation: message.id, text: redactHistory(message.tool.output ?? ''),
    }));
    const last = results.at(-1);
    // Loading a method or inspecting a change can support, but never prove, a behavior.
    if (verification.resource && last?.state === 'passed' && procedureMetadata(probe, matches.at(-1))) last.state = 'supporting';
    const unresolved = last?.state === 'passed' ? null : results.findLast((candidate) => candidate.state === 'failed') ?? results.findLast((candidate) => candidate.state === 'unavailable');
    return { ...probe, ...(unresolved ?? last ?? { state: 'unknown' }) };
  });
}

export function applyObservedFindings(outcomes, findings) {
  for (const finding of findings) {
    if (!['HIGH', 'CRITICAL'].includes(finding.severity) || typeof finding.quote !== 'string' || !finding.quote.trim() ||
      finding.quote.length > 300 || redactHistory(finding.quote) !== finding.quote) continue;
    const outcome = outcomes.find((probe) => (probe.ref ?? probe.key) === finding.probeId && probe.requirementId === finding.requirementId &&
      probe.observation === finding.observation && typeof probe.text === 'string' && probe.text.includes(finding.quote));
    if (!outcome || outcome.state === 'unavailable') continue;
    Object.assign(outcome, { state: 'failed', quote: finding.quote, actual: finding.quote });
  }
}

export function applyObservedResolutions(outcomes, issues, resolutions = []) {
  for (const resolution of resolutions) {
    const issue = issues?.[resolution.issueId];
    const quote = resolution.quote;
    if (!issue?.quote || typeof quote !== 'string' || !quote.trim() || quote.length > 300 ||
      redactHistory(quote) !== quote || quote.includes(issue.quote)) continue;
    const outcome = outcomes.find((probe) => probe.key === issue.key && probe.state === 'passed' &&
      probe.observation === resolution.observation && typeof probe.text === 'string' &&
      quote !== probe.expect?.value && probe.text.includes(quote) && !probe.text.includes(issue.quote));
    if (outcome) outcome.confirmation = quote;
  }
}

export function updateVerificationIssues(previous, outcomes, scope) {
  const issues = { ...(previous ?? {}) };
  for (const result of outcomes) {
    const prior = issues[result.key];
    const passed = result.state === 'passed' || (result.state === 'supporting' && prior?.kind === 'infrastructure' &&
      outcomes.some((other) => other.state === 'passed' && other.requirementId === result.requirementId && other.observation === result.observation));
    if (passed && prior?.state === 'open' && prior.observation !== result.observation &&
      (prior.kind === 'infrastructure' || prior.tree !== scope.tree) &&
      (!prior.quote || result.confirmation)) {
      issues[result.key] = { ...prior, state: 'resolved', resolution: { ...scope, observation: result.observation, ...(result.confirmation ? { quote: result.confirmation } : {}) } };
    } else if (result.state === 'failed' || (result.state === 'unavailable' && (!prior || prior.state !== 'open' || prior.kind === 'infrastructure'))) {
      issues[result.key] = {
        state: 'open', kind: result.state === 'unavailable' ? 'infrastructure' : 'defect',
        key: result.key, requirementId: result.requirementId, requirementKey: result.requirementKey,
        observation: result.observation, tool: result.tool, actual: result.actual,
        ...(result.expect ? { probe: { input: result.input, expect: result.expect } } : {}),
        ...(result.quote ? { quote: result.quote } : {}), ...scope,
      };
    }
  }
  return issues;
}

export const openVerificationIssues = (record) => Object.values(record.issues ?? {}).filter((issue) => issue.state === 'open');


export function attemptToolMessages(messages, verification, actor) {
  return messages.filter((message) => message.at >= verification.at && message.kind === 'tool' && message.sessionId === actor.id &&
    message.turn === actor.turnCount && message.tool?.evidenceLease && (!actor.mcpLease?.id || message.tool.evidenceLease === actor.mcpLease.id));
}

export function isOpenSpecValidate(command) {
  return typeof command === 'string' && /(?:^|[\s"'\\/])openspec(?:\.(?:cmd|bat|exe|[cm]?js)|@[\w.-]+)?["']?\s+validate(?:\s|$)/i.test(command);
}

const specMetadata = /(?:^|[\s"'\\/])openspec(?:\.(?:cmd|bat|exe|[cm]?js)|@[\w.-]+)?["']?\s+(?:status|list|instructions)(?:\s|$)/i;
function procedureMetadata({ tool, input, expect }, message) {
  if (/^skill$/i.test(tool)) return true;
  if (!observedShell(message)) return false;
  const command = input?.command ?? input?.cmd;
  return isOpenSpecValidate(command) || specMetadata.test(command) ||
    expect.path.length === 1 && ['type', 'version', 'outcome', 'command', 'status', 'exitCode', 'directory', 'truncated'].includes(expect.path[0]);
}

// Normalize only explicit shell continuations and quoting of the bounded change ID.
const continued = text => text.replace(/[ \t][\\^\x60]\r?\n[ \t]*/g, ' ');
const commandKey = (command, change) => command.trim().replace(/(^|[\s=])(["'])([\w.-]+)\2(?=\s|$)/g,
  (match, prefix, _quote, value) => value === change ? prefix + change : match);

// Read only flat command metadata. The delivery digest always covers the original file.
function tomlVerifyPrompt(text) {
  const src = text.trimStart().replaceAll('\r\n', '\n') + '\n';
  const fields = new Map();
  let at = 0;
  const spaces = () => { while (src[at] === ' ' || src[at] === '\t') at++; };
  while (at < src.length) {
    spaces();
    if (src[at] !== '#' && src[at] !== '\n') {
      const start = at;
      while (src[at] >= 'a' && src[at] <= 'z') at++;
      const key = src.slice(start, at);
      if ((key !== 'prompt' && key !== 'description') || fields.has(key)) return null;
      spaces();
      if (src[at++] !== '=') return null;
      spaces();
      const quote = src[at];
      if (quote !== '"' && quote !== "'") return null;
      const delimiter = src.startsWith(quote.repeat(3), at) ? quote.repeat(3) : quote;
      at += delimiter.length;
      let value = '';
      while (at < src.length && !src.startsWith(delimiter, at)) {
        const c = src[at++];
        if (c === '\x7f' || c < ' ' && c !== '\t' && !(c === '\n' && delimiter.length === 3)) return null;
        if (c !== '\\' || quote === "'") { value += c; continue; }
        if (delimiter.length === 3) {
          spaces();
          if (src[at] === '\n') {
            do { at++; spaces(); } while (src[at] === '\n');
            continue;
          }
        }
        const escape = src[at++];
        if (escape === 'U' || escape === 'u') {
          const digits = escape === 'U' ? 8 : 4;
          const hex = src.slice(at, at + digits);
          if (hex.length !== digits || ![...hex].every(ch => '0123456789abcdefABCDEF'.includes(ch))) return null;
          const point = parseInt(hex, 16);
          if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return null;
          value += String.fromCodePoint(point);
          at += digits;
        } else {
          if (!'"\\btnfr'.includes(escape)) return null;
          value += JSON.parse('"\\' + escape + '"');
        }
      }
      if (at >= src.length) return null;
      fields.set(key, value);
      at += delimiter.length;
      spaces();
    }
    if (src[at] === '#') at = src.indexOf('\n', at);
    if (src[at++] !== '\n') return null;
  }
  const prompt = fields.get('prompt')?.trim();
  return prompt && !prompt.includes('!{') && !prompt.includes('@{') ? prompt : null;
}

function procedureCommands(resource, change) {
  const text = resource.stage !== 'validate' && resource.kind === 'command' && path.extname(resource.file).toLowerCase() === '.toml'
    ? tomlVerifyPrompt(resource.text) : resource.text;
  if (!text) return null;
  const commands = new Set();
  const slot = /\{\{args\}\}|\$ARGUMENTS\b|<(?:name|change(?:[-_]?(?:name|id))?)>/gi;
  const lines = continued(text).replace(slot, () => change).split(/\r?\n/);
  // shortcut: outside shell fences only recognize explicit runner syntax; extend with structured procedure declarations.
  const runner = /^(?:(?:node|npm|npx|pnpm|yarn|openspec)(?:\.(?:exe|cmd|bat))?\s|\.{1,2}[\\/])/i;
  const add = line => {
    if (resource.stage === 'validate' && isOpenSpecValidate(line)) return; // strict CLI gate in native-workflow
    commands.add(commandKey(line, change));
  };
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    const marker = /^(\x60{3,}|~{3,})\s*([\w-]*)/.exec(line);
    if (marker) {
      if (!fence) fence = { delimiter: marker[1], language: marker[2], shell: /^(?:sh|bash|shell|zsh|powershell|pwsh|cmd|bat|console)$/i.test(marker[2]) };
      else if (line.startsWith(fence.delimiter)) fence = null;
      continue;
    }
    if (!line || line.startsWith('#') || (fence?.language && !fence.shell)) continue;
    line = line.replace(/^(?:[-*+]|\d+[.)])\s+/, '').replace(/^\x60([^\x60]+)\x60[.,;]?$/, '$1').replace(/^\$\s+/, '');
    if (!fence?.shell && !runner.test(line)) {
      for (const [, snippet] of line.matchAll(/\x60([^\x60]+)\x60/g)) {
        if (runner.test(snippet) && commandKey(snippet, change).split(/[\s=]+/).includes(change)) add(snippet);
      }
      continue;
    }
    const next = lines[i + 1]?.trim();
    if (next && commandKey(next.split(/\s+/, 1)[0], change) === change) line += ' ' + lines[++i].trim();
    add(line);
  }
  // A preparatory step must not suppress the caller's strict CLI fallback.
  if (resource.stage === 'validate' && commands.size && !isOpenSpecValidate(resource.text) &&
      ![...commands].some(cmd => /^(?:node|openspec)\s/.test(cmd) && !specMetadata.test(cmd) && cmd.split(/[\s=]+/).includes(change))) {
    return new Set(['openspec validate ' + change + ' --strict', ...commands]);
  }
  return commands;
}

export function installedVerificationOutcome(messages, verification, actor, resource, change) {
  const cli = resource.kind === 'cli';
  const delivery = verification.procedure;
  const assigned = verification.id && change && !verification.stopped && !verification.checking && verification.verifier === actor.id &&
    actor.mcpLease?.id && (!actor.workflowVerifier || actor.workflowVerifier.id === verification.id);
  const loaded = assigned && (cli || (resource.file && resource.text?.trim() && verification.resourceDigest && delivery?.id === verification.id && delivery.actor === actor.id &&
    delivery.turn === actor.turnCount && delivery.lease === actor.mcpLease.id &&
    delivery.file === resource.file && delivery.digest === verification.resourceDigest &&
    (delivery.at == null || delivery.at >= verification.at)));
  if (!loaded) return { passed: false, loaded: false, outcomes: [] };
  // Literal commands are matched against observations only. The method is never executed as a script.
  const commands = cli ? new Set(['openspec validate ' + change + ' --strict']) : procedureCommands(resource, change);
  if (!commands) return { loaded: true, passed: false, outcomes: [] };
  const calls = new Map();
  for (const message of attemptToolMessages(messages, verification, actor)) {
    if (message.at < (delivery?.at ?? verification.at) ||
        !(message.tool.execution || commandName(message.tool.name))) continue;
    const command = message.tool.input?.command ?? message.tool.input?.cmd;
    if (typeof command === 'string') calls.set(commandKey(continued(command), change), message);
  }
  const outcomes = [...commands].flatMap((command) => {
    const message = calls.get(command);
    // Validate the last invocation. A conflicting retry must not expose an earlier success.
    const shell = message?.id && checkShellName(message.tool.name) && confirmedShell(message, verification.candidate?.cwd);
    if (!shell) return [];
    const report = observedData({ output: shell.output });
    if ([...command.matchAll(/(?:^|\s)--change(?:=|\s+)(\S+)/g)].some(([, id]) => id !== change) ||
        (specMetadata.test(command) && report?.changeName != null && report.changeName !== change)) return [];
    const result = inspectToolResult({ observation: shell, resultBlocks: report });
    return [{ key: digest([cli ? 'spec-validation' : 'installed', resource.name, change, command]), observation: message.id,
      tool: cli ? 'openspec validate' : resource.name, ...(shell.exitCode !== 0 ? { actual: shell.exitCode } : {}),
      state: shell.exitCode === 0 ? result.state : 'failed' }];
  });
  return { loaded: true, outcomes, passed: outcomes.length === commands.size && outcomes.every((outcome) => outcome.state === 'passed') };
}

export function unboundNegativeResults(messages, verification, actor, outcomes) {
  const bound = new Set(outcomes.map((item) => item.observation));
  const calls = new Map();
  for (const message of attemptToolMessages(messages, verification, actor)) {
    const { tool, id } = message;
    const shell = observedShell(message);
    let failed;
    if (shell) {
      if (!sameEvidenceTree(shell.directory, verification.candidate?.cwd ?? actor.cwd)) continue;
      failed = shell.exitCode !== 0;
    } else {
      if (tool.status !== 'ok' || fileRead(tool)) continue;
      const { state, bodies } = inspectToolResult(tool);
      if (state === 'unknown' || !bodies.length && (state !== 'failed' || !tool.name?.startsWith('mcp__'))) continue;
      failed = state === 'failed';
    }
    calls.set(digest([tool.name, canonical(tool.input ?? {})]), { id, failed });
  }
  return [...calls.values()].filter(({ id, failed }) => failed && !bound.has(id)).map(({ id }) => id);
}

const reportName = name => /^(?:mcp__harness__|harness\.)(workflow_verify|worker_done)$/.exec(name)?.[1];
const replyText = tool => tool.output.startsWith('"') ? JSON.parse(tool.output) : tool.output;

function reportConflict(tool, notice = false) {
  const name = reportName(tool.name);
  if (!name || tool.mcpCall && reportName(tool.mcpCall) !== name || !tool.evidenceLease || tool.status !== 'error' ||
      tool.mcpIdentityConflict || tool.unconfirmed || tool.outputTruncated || tool.timedOut || typeof tool.output !== 'string') return;
  try {
    let response;
    const output = replyText(tool);
    const prefix = "MCP tool '" + name + "' reported tool error for function call: ";
    if (output.startsWith(prefix)) {
      const separator = ' with response: ';
      const split = output.lastIndexOf(separator + '[');
      if (split < prefix.length) return;
      const call = JSON.parse(output.slice(prefix.length, split));
      const result = JSON.parse(output.slice(split + separator.length));
      const reply = result?.length === 1 && result[0]?.functionResponse;
      const error = reply?.response?.error;
      if (call.name !== name || call.args?.id !== tool.input?.id || reply?.name !== name ||
          error?.isError !== true || error.content?.[0]?.type !== 'text' ||
          notice && (!Array.isArray(error.content) || error.content.length !== 1 || !isDeepStrictEqual(call.args, tool.input))) return;
      response = JSON.parse(error.content[0].text);
    } else response = JSON.parse(output);
    if (notice && (response.execution !== 'unconfirmed' || response.retry !== 'after_reconciliation' ||
        Object.keys(response).some(key => !['error', 'code', 'execution', 'retry', 'hint', 'tool'].includes(key)) ||
        tool.observation != null && !isDeepStrictEqual(tool.observation, response) ||
        !/^Проверьте каждый обязательный пункт(?:$|\. Передайте все \d+ пунктов в одном items без повторов\.)/u.test(response.error))) return;
    if (response?.code === 'STATE_CONFLICT' && [undefined, 'not_executed', 'unconfirmed'].includes(response.execution) &&
        (!response.tool || response.tool === name) &&
        typeof response.error === 'string') return response.error;
  } catch { /* Missing or truncated receipts never authorize a retry. */ }
}

export const UNFINISHED_TOOL = 'Ход закончился без результата этого вызова.';

function missingResult(tool) {
  return !tool || tool.stillRunning || tool.timedOut || tool.unconfirmed || tool.mcpIdentityConflict ||
    !['ok', 'error'].includes(tool.status) || tool.status === 'error' && tool.output === UNFINISHED_TOOL;
}

function unsettledCall(message) {
  const { tool } = message;
  if (missingResult(tool) || mutationTool(tool)) return true;
  if (tool.execution || commandName(tool.name)) return !observedShell(message);
  return tool.status === 'error' && !reportConflict(tool);
}

// A standalone chat's parent resolves to the user. Only the two original
// replies can establish this tail, never a delivery to another session.
function checklistNotice(last, check, send, before) {
  const { evidenceLease, input } = last.tool;
  if (input.outcome !== 'passed' || !Array.isArray(input.items) || last.turn < 1 ||
      typeof evidenceLease !== 'string' || !evidenceLease.trim() || !Number.isFinite(check.at) || !Number.isFinite(send.at) ||
      check.at < last.at || send.at < check.at || send.at > before) return false;
  for (const { tool, turn, imported } of [last, check, send]) {
    if (imported || turn !== last.turn || tool.evidenceLease !== evidenceLease || tool.mcpCall ||
        tool.execution || tool.exitCode != null || tool.bgShell || tool.subSessionId || tool.outputTruncated ||
        tool.resultBlocks || tool.displayInput != null) return false;
  }
  const ping = check.tool;
  const mail = send.tool;
  if (ping.name !== 'mcp__harness__check_in' || ping.status !== 'ok' || ping.isError ||
      ping.input !== null && !isDeepStrictEqual(ping.input, {}) ||
      mail.name !== 'mcp__harness__send_message' || mail.status !== 'ok' || mail.isError || mail.input?.to !== 'parent' ||
      typeof mail.input.body !== 'string' || !mail.input.body.trim() || Object.keys(mail.input).length !== 2) return false;
  try {
    const text = replyText(mail);
    const { id, at } = JSON.parse(text).receipt;
    const published = { accepted: true, target: 'user', receipt: { id, state: 'published', at } };
    return replyText(ping) === '{"ok":true}' && (ping.observation == null || isDeepStrictEqual(ping.observation, { ok: true })) &&
      typeof id === 'string' && /^agent-[a-f0-9]{40}$/.test(id) && Number.isSafeInteger(at) && at >= check.at && at <= before &&
      text === JSON.stringify(published) && (mail.observation == null || isDeepStrictEqual(mail.observation, published));
  } catch { return false; }
}

// Old runtimes discarded the registrations on restart. Only refusals
// issued before the project command can distinguish this case from a check
// interrupted while running. Neither a generic 409 nor prose is sufficient.
export function rejectedChecklist(messages, actorId, attemptId, before) {
  const calls = messages.filter(m => m.kind === 'tool' && m.sessionId === actorId);
  const last = calls.findLast(m => reportName(m.tool?.name) === 'workflow_verify' || reportName(m.tool?.mcpCall) === 'workflow_verify');
  if (!last || !Number.isFinite(before) || !Number.isFinite(last.at) || last.at > before ||
      !Number.isInteger(last.turn) || last.tool.input?.id !== attemptId) return false;
  if (calls.some(m => m.turn === last.turn && unsettledCall(m))) return false;
  const tail = messages.slice(messages.indexOf(last) + 1);
  const later = tail.filter(m => m.kind === 'tool');
  if (later.some(m => m.sessionId !== actorId)) return false;
  if (later.every(({ tool }) => reportName(tool?.name) === 'worker_done' &&
      tool.evidenceLease === last.tool.evidenceLease && reportConflict(tool))) {
    return /^(?:Проверьте каждый обязательный пункт|Чужое, устаревшее или неподтверждённое наблюдение пункта |Результат пункта \S+ не подтверждён наблюдением)/u.test(reportConflict(last.tool));
  }
  if (later.length !== 2 || !reportConflict(last.tool, true) || calls.some(({ tool }) =>
      tool?.status === 'ok' && reportName(tool.name) === 'workflow_verify' && tool.input?.id === attemptId)) return false;
  for (const m of tail) {
    // Steer text moves to a separate input. The user's retry itself opens a later turn.
    if (m.agentMessage || m.kind === 'question' || m.kind === 'user' &&
        (m.sessionId !== actorId || !(m.turn > last.turn) || m.from !== 'user' || m.deliveryVia === 'mcp')) return false;
    if (m.outgoingMessage && (m.sessionId !== actorId || m.turn !== last.turn ||
        !isDeepStrictEqual(m.outgoingMessage, { to: 'parent', targets: ['user'], subtype: 'info' }))) return false;
  }
  return checklistNotice(last, later[0], later[1], before);
}

// Evaluate the abandoned registrations against their original turns only to
// retain negative evidence. None of these observations can pass the new run.
export function inspectChecklist(attempt, actor, messages) {
  const failures = [];
  let unresolved = false;
  const turns = new Set();
  // Old attempts have no turn stamp. The transcript includes the user
  // message opening the turn even when no probes have been registered.
  const start = attempt.turn ?? messages.findLast(m => m.sessionId === actor.id && m.at <= attempt.at && m.turn)?.turn;
  if (start) turns.add(start);
  for (const probe of Object.values(attempt.probes ?? {})) {
    if (probe.actor !== actor.id || !probe.lease || !Number.isInteger(probe.turn) ||
        probe.after && !messages.some(m => m.id === probe.after)) unresolved = true;
    turns.add(probe.turn);
  }
  for (const message of messages) {
    if (message.sessionId !== actor.id || message.kind !== 'tool') continue;
    if (message.at < attempt.at) {
      // An unfinished write can straddle beginVerify. Only inspect its
      // disposition here. The original observation window stays unchanged.
      if (turns.has(message.turn) && missingResult(message.tool)) unresolved = true;
      continue;
    }
    if (unsettledCall(message)) unresolved = true;
    turns.add(message.turn);
  }
  for (const turnCount of turns) {
    const owner = { id: actor.id, cwd: actor.cwd, turnCount };
    const outcomes = outcomeOfProbes(attempt, owner, messages);
    if (unboundNegativeResults(messages, attempt, owner, outcomes).length) unresolved = true;
    failures.push(...outcomes.filter(item => item.state === 'failed' || item.state === 'unavailable'));
  }
  return { failures, unresolved };
}

// Compare only bound observations for the same requirement and exact probe. Text similarity is insufficient.
export function incompatibleIntegrationAssertions(authors) {
  const seen = new Map();
  for (const { id, candidate, requirementIds, verification } of authors) {
    if (!verification?.passed || !candidate?.fingerprint || verification.candidate?.fingerprint !== candidate.fingerprint) continue;
    const proofs = new Map((verification.items ?? []).flatMap((item) =>
      (item.observations ?? []).map((ref) => [ref.key, ref.observation])));
    for (const probe of Object.values(verification.probes ?? {})) {
      if (!requirementIds?.some((key) => probe.requirementId === 'coverage:' + key) ||
        !probe.requirementKey || !probe.selector || probe.expect?.op !== 'equals' || !proofs.has(probe.key)) continue;
      const key = JSON.stringify([probe.requirementId, probe.requirementKey, probe.tool, probe.selector, probe.expect.path]);
      const prior = seen.get(key);
      const ref = { nodeId: id, requirementId: probe.requirementId, observation: proofs.get(probe.key), probe: probe.key };
      if (prior && prior.ref.nodeId !== id && prior.value !== probe.expect.value) return [prior.ref, ref];
      seen.set(key, { value: probe.expect.value, ref });
    }
  }
  return [];
}
