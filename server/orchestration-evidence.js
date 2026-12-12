import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { git, isService } from './git.js';
import { redactHistory } from './acp-recovery.js';
import { resolveInside } from './fs.js';
import { inspectToolResult } from './required-mcp.js';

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
  if (stdout) throw Object.assign(new Error('В родительском дереве есть незакоммиченные правки. Продолжи в этом дереве одним исполнителем или укажи согласованный снимок.'), { status: 409 });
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
  let bytes = 0;
  for (const file of untracked.stdout.split('\0').filter(Boolean).sort()) {
    if (isService(file, exclude)) continue;
    const absolute = path.join(root, file);
    const stat = await fs.lstat(absolute);
    append(file);
    append(String(stat.mode));
    if (stat.isSymbolicLink()) append(await fs.readlink(absolute));
    else if (stat.isFile()) {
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
    } else throw new Error('Неподдерживаемый тип файла в снимке');
  }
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
    const encoded = JSON.stringify(raw);
    if (Buffer.byteLength(encoded) > 32768) return undefined;
    return JSON.parse(encoded, (key, value) => sensitive.test(key) ? undefined
      : typeof value === 'string' ? redactHistory(value) : value);
  } catch { return undefined; }
}

function observedData(tool) {
  if (tool.observation) return tool.observation;
  if (typeof tool.output !== 'string' || Buffer.byteLength(tool.output) > 32768) return undefined;
  try { return structuredObservation(JSON.parse(tool.output)); } catch { return undefined; }
}

export function observedShell(message) {
  const data = observedData(message.tool);
  return data?.type === 'shell_result' && data.version === 1 && data.outcome === 'completed' && !data.signal &&
    !data.error && data.truncated === false && Number.isInteger(data.exitCode) && typeof data.directory === 'string' ? data : null;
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
  if (typeof tool !== 'string' || !/^[\w.:-]{1,120}$/.test(tool) || /^(?:(?:mcp__)?harness[_.]|workflow_|worker_|question_|task_)|^(?:agent|fork|tool_search|read_chat_history|inspect_context|send_message|workspace_list|plan_status|whoami)$/i.test(tool) ||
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
  const shell = observedShell(message);
  const { path: keys, op, value } = probe.expect;
  if (((raw?.type === 'shell_result' || /^(?:run_shell_command|shell|exec)$/i.test(tool.name)) && !shell) ||
      (shell && !sameEvidenceTree(shell.directory, cwd))) return { state: 'unknown' };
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

export function outcomeOfProbes(verification, actor, messages) {
  const cwd = verification.candidate?.cwd ?? actor.cwd;
  const checks = Object.values(verification.probes ?? {}).map((probe) => {
    const offset = probe.after ? messages.findIndex((message) => message.id === probe.after) : -1;
    const matches = probe.actor === actor.id && probe.turn === (actor.turnCount ?? 0) && probe.lease && (!actor.mcpLease?.id || actor.mcpLease.id === probe.lease) && (!probe.after || offset >= 0) ? messages.slice(offset + 1).filter((message) =>
      message.kind === 'tool' && message.sessionId === actor.id && message.turn === probe.turn &&
      message.tool?.evidenceLease === probe.lease && message.at >= verification.at && ['running', 'ok', 'error'].includes(message.tool?.status) &&
      message.tool.name === probe.tool && digest(canonical(message.tool.input ?? {})) === probe.selector) : [];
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
    const unresolved = last?.state === 'passed' ? null : results.findLast((candidate) => candidate.state === 'failed') ?? results.findLast((candidate) => candidate.state === 'unavailable');
    return { ...probe, ...(unresolved ?? last ?? { state: 'unknown' }) };
  });
}

export function applyObservedFindings(outcomes, findings) {
  for (const finding of findings) {
    if (!['HIGH', 'CRITICAL'].includes(finding.severity) || typeof finding.quote !== 'string' || !finding.quote.trim() ||
      finding.quote.length > 300 || redactHistory(finding.quote) !== finding.quote) continue;
    const outcome = outcomes.find((probe) => probe.key === finding.probeId && probe.requirementId === finding.requirementId &&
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

export function installedVerificationOutcome(messages, verification, actor, resource, change) {
  const cli = resource.kind === 'cli';
  const delivery = verification.procedure;
  const loaded = cli || (delivery?.id === verification.id && delivery?.actor === actor.id &&
    delivery.turn === actor.turnCount && delivery.lease && delivery.lease === actor.mcpLease?.id &&
    delivery.file === resource.file && delivery.digest === verification.resourceDigest);
  if (!loaded) return { passed: false, loaded: false, outcomes: [] };
  // Literal commands are matched against observations only. The method is never executed as a script.
  const commands = cli ? ['openspec validate ' + change + ' --strict'] :
    resource.text.split(/\r?\n/).map((line) => line.trim()).filter((line) =>
      /^(?:node|openspec)\s/.test(line) && line.includes(change) && !isOpenSpecValidate(line) &&
      !/^openspec\s+instructions(?:\s|$)/i.test(line));
  const calls = attemptToolMessages(messages, verification, actor).filter((message) =>
    message.at >= (delivery?.at ?? verification.at) && /^(?:run_shell_command|shell|exec)$/i.test(message.tool.name));
  const outcomes = [...new Set(commands)].flatMap((command) => {
    const tool = calls.findLast((message) => message.tool.input?.command?.trim?.() === command);
    const shell = tool && observedShell(tool);
    if (!shell || !sameEvidenceTree(shell.directory, verification.candidate?.cwd) ||
        (shell.exitCode === 0 && tool.tool.status !== 'ok')) return [];
    return [{ key: digest([cli ? 'spec-validation' : 'installed', resource.name, change, command]), observation: tool.id,
      tool: cli ? 'openspec validate' : resource.name, ...(shell.exitCode !== 0 ? { actual: shell.exitCode } : {}),
      state: shell.exitCode === 0 ? 'passed' : 'failed' }];
  });
  return { loaded: true, outcomes, passed: outcomes.length === new Set(commands).size && outcomes.every((outcome) => outcome.state === 'passed') };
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
