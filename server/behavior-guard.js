import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { candidateEvidence } from './orchestration-evidence.js';
import { samePath } from './workspace-paths.js';
import { localWorktree } from './git.js';
import { testCommand } from './check-policy.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const transient = /timed?\s*out|timeout|retry.after|temporar|rate.limit|\b429\b|ECONN|unknown.delivery|unknown.result|ожида|таймаут/i;
const permanent = /invalid (?:argument|param|input)|validation error|required (?:field|argument)|missing required|permission denied|access denied|forbidden|лишнее поле|нет прав|доступ запрещён/i;
// Queries for stable data only. Repeated polls, shell commands and writes can be useful even with identical output.
const query = /^(?:read_file|readfile|glob|grep|search_file_content|list_directory|(?:mcp__harness__|harness\.)(?:mcp_search|mcp_describe|workspace_list|read_chat_history|workflow_read_source|mcp_call))$/i;
export const successfulQuery = tool => tool.status === 'ok' && query.test(tool.name) && !tool.outputTruncated;
const shell = /^(?:run_shell_command|bash|shell|exec_command|exec)$/i;
const build = /^(?:(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:run\s+)?(?:build|test|typecheck)|(?:(?:\.[/\\])?(?:mvnw?|gradlew?)(?:\.bat|\.cmd)?|cargo|dotnet|go|cmake|make)\s+(?:test|build|check|compile|--build))\b/i;
let sampling = false;

// Remember only the command identities selected for this turn. No history or Git read on a timer.
const proposed = new WeakMap();
export function rememberChecks(session, checks) {
  const prior = proposed.get(session);
  const commands = new Set(prior && prior.turn === session.turnCount ? prior.commands : []);
  for (const row of checks) if (Array.isArray(row.command)) commands.add(row.command.join(' '));
  proposed.set(session, { turn: session.turnCount, commands: [...commands].slice(-32) });
}

export function isCheck(cmd, planned) {
  if (planned?.includes(cmd) || build.test(cmd)) return true;
  if (/^(?:node(?:\.exe)?\s+--test(?:\s|$)|(?:python(?:\d+(?:\.\d+)?)?|py)(?:\.exe)?\s+-m\s+(?:pytest|unittest)\b|(?:pytest|vitest|jest|ctest|phpunit|dotnet test)\b)/i.test(cmd)) return true;
  const [runner, ...args] = cmd.split(/\s+/);
  return ['mvn', 'mvn.cmd', 'mvnw', 'mvnw.cmd', './mvnw', '.\\mvnw.cmd'].includes(runner) &&
    args.some(arg => ['test', 'verify', 'test-compile'].includes(arg));
}

export function checkCommands(session, db) {
  const hints = proposed.get(session);
  const method = db.nativeWorkflows?.[session.id]?.method;
  return [...(hints && hints.turn === session.turnCount ? hints.commands : []),
    ...(method?.checks ?? []).filter(row => Array.isArray(row.command)).map(row => row.command.join(' '))];
}

export function unfinishedChecks(tools, cwd, planned, previous = [], skipTests = false) {
  const pending = new Set(previous);
  if (skipTests) {
    for (const command of planned || []) if (testCommand(command, cwd)) pending.delete(digest(command.trim()));
  }
  for (const t of tools) {
    if (!t || !shell.test(t.name) || !localBuild(t, cwd, t.observation?.directory, planned)) continue;
    const cmd = digest((t.input.command ?? t.input.cmd).trim());
    if (t.status === 'skipped' || skipTests && testCommand(t.input.command ?? t.input.cmd, cwd)) {
      pending.delete(cmd);
      continue;
    }
    const code = t.observation?.exitCode ?? t.exitCode;
    if (t.timedOut || t.observation?.timedOut || t.observation?.outcome && t.observation.outcome !== 'completed' || t.observation?.signal) pending.add(cmd);
    else if (t.status === 'ok' && code === 0) pending.delete(cmd);
    else if (t.status === 'error' || Number.isInteger(code) && code !== 0) pending.add(cmd);
  }
  return [...pending];
}

// Only simple local commands have a useful Git snapshot. Explicitly redirected builds have unknown inputs.
export function localBuild(tool, cwd, directory, planned) {
  const cmd = tool.input?.command ?? tool.input?.cmd;
  if (!cwd || typeof cmd !== 'string' || !isCheck(cmd.trim(), planned) || /[;&|\r\n<>$`]|--(?:prefix|project|workspace|manifest-path|build-directory)\b|(?:^|\s)-(?:C|f|p)\b/.test(cmd)) return false;
  const framedDir = /^Command: [^\r\n]+\r?\nDirectory: ([^\r\n]+)/.exec(tool.output)?.[1];
  return [directory, framedDir === '(root)' ? null : framedDir, tool.input.directory, tool.input.cwd, tool.input.workdir, tool.input.working_directory, tool.input.dir_path]
    .every(value => value == null || typeof value === 'string' && samePath(path.resolve(cwd, value), cwd));
}

export function behaviorRevision(session, db) {
  const task = session.taskId && db.tasks.find(item => item.id === session.taskId);
  const plan = db.orchestrationPlans?.[session.plan?.planId] ?? session.orchestrationPlan;
  const native = session.nativeWorkflow;
  return JSON.stringify([session.taskId, task?.updatedAt, native?.revision, native?.methodRevision,
    native?.phase, native?.verified, native?.openIssues, session.routingId, db.workRuns?.[session.routingId]?.revision,
    session.plan?.attemptId, plan?.revision, plan?.nodes?.filter(node => node.state === 'accepted').length]);
}

export function resetBehavior(state) {
  if (!state) return;
  state.sequence = (state.sequence ?? 0) + 1;
  state.steps = [];
  state.pending = null;
  state.snapshot = null;
}

// Historical facts only. Never retry a lost receipt or interrupt a tool. All state belongs to this turn.
export async function observeBehavior(state, tool, revision, { cwd, observation, planned, snapshot = candidateEvidence } = {}) {
  const output = tool.output;
  if (state.collecting) { resetBehavior(state); return; }
  if (state.revision !== revision) { resetBehavior(state); state.revision = revision; }
  const failedExit = Number.isInteger(tool.exitCode) && tool.exitCode !== 0;
  const success = successfulQuery(tool) && !failedExit;
  if ((!success && !failedExit && tool.status !== 'error') || typeof output !== 'string' || output.length > 8192 ||
      (!success && (!output || transient.test(output) || (!failedExit && !permanent.test(output))))) { resetBehavior(state); return; }
  if (state.ids?.includes(tool.id)) return;
  (state.ids ??= []).push(tool.id);
  if (state.ids.length > 16) state.ids.shift();
  if (state.issued && !state.pending) return;
  const args = JSON.stringify(tool.input ?? {});
  if (args.length > 8192) { resetBehavior(state); return; }
  const op = digest(JSON.stringify([tool.name, args]));
  let diagnostic = output;
  if (success && /(?:__|\.)(?:workflow_read_source|mcp_call)$/.test(tool.name)) {
    let result;
    try { result = JSON.parse(output); } catch { /* An opaque gateway reply cannot prove a repeated success. */ }
    if (!(result?.status === 'read' || result?.status === 'verified' && result.passed === true)) { resetBehavior(state); return; }
    // The observation timestamp changes on each read. Keep the actual data, address, verdict and other metadata.
    const { readAt, ...observed } = result;
    diagnostic = JSON.stringify(observed);
  }
  const isShell = shell.test(tool.name);
  if (isShell) {
    if (!failedExit || !localBuild(tool, cwd, observation?.directory, planned) || sampling ||
        (snapshot === candidateEvidence && !localWorktree(cwd)) ||
        (state.samples ?? 0) >= 6 || observation?.truncated || observation?.signal ||
        observation?.outcome && observation.outcome !== 'completed') { resetBehavior(state); return; }
    // A single outstanding scan across sessions, up to six failed builds per turn. Successful commands cost no Git IO.
    state.samples = (state.samples ?? 0) + 1;
    const seq = state.sequence;
    state.collecting = true;
    let fingerprint;
    sampling = true;
    try { fingerprint = (await snapshot(cwd)).fingerprint; } catch { /* Missing evidence breaks the sequence. */ }
    finally { sampling = false; state.collecting = false; }
    if (seq !== state.sequence) return;
    if (!fingerprint) { resetBehavior(state); return; }
    if (state.snapshot && state.snapshot !== fingerprint) resetBehavior(state);
    state.snapshot = fingerprint;
    if (observation?.type === 'shell_result' && observation.exitCode === tool.exitCode &&
        typeof observation.output === 'string' && observation.output.trim()) diagnostic = observation.output + '\n' + (observation.error ?? '');
    else diagnostic = output.replace(/\r?\nProcess Group PGID: \d+\s*$/, '');
    if (diagnostic.length > 8192 || transient.test(diagnostic)) { resetBehavior(state); return; }
  }
  const key = digest(JSON.stringify([op, success, tool.exitCode, diagnostic]));
  const steps = state.steps ??= [];
  if (state.issued) {
    if (!steps.some(step => step.key === key)) state.pending = null;
    return;
  }
  steps.push({ op, key, success });
  if (steps.length > 4) steps.shift();
  const [a, b, c, d] = steps;
  const repeat = steps.length >= 3 && steps.slice(-3).every(step => step.key === key);
  const cycle = d && steps.every(step => step.success === success) && a.op !== b.op && a.key === c.key && b.key === d.key;
  if (!repeat && !cycle) return;
  state.issued = true;
  if (success) return state.pending = {
    text: 'Повторные запросы чтения вернули те же данные. Используй уже полученный результат или уточни, какие новые сведения нужны.',
    expires: Date.now() + 60000,
  };
  const text = cycle ? 'Два неудачных вызова повторились в порядке A/B/A/B с прежними результатами.'
    : isShell ? 'Три сборки вернули одну ошибку. После каждой наблюдался тот же Git-снимок.'
      : 'Три одинаковых вызова вернули одну ошибку.';
  return state.pending = { text: text + ' Не повторяй тот же вызов. Сверь причину, измени подход и проверь результат. Продолжи независимые пункты.', expires: Date.now() + 60000 };
}
// Recheck only once at the safe delivery point. The caller revalidates the live turn, user queue and lease afterwards.
export async function verifyBuildAdvice(state, cwd, snapshot = candidateEvidence) {
  const pending = state.pending;
  if (!pending || state.checking) return false;
  if (sampling || Date.now() >= pending.expires) { state.pending = null; return false; }
  sampling = state.checking = true;
  try {
    if ((await snapshot(cwd)).fingerprint === state.snapshot && state.pending === pending) return true;
  } catch { /* An unavailable workspace cannot confirm the earlier snapshot. */ }
  finally { sampling = state.checking = false; }
  if (state.pending === pending) state.pending = null;
  return false;
}

export function reserveAdvice(state, binding, revision) {
  if (!state?.pending || state.revision !== revision || Date.now() >= state.pending.expires) return null;
  const text = '\n\n[harness] ' + state.pending.text + '\n' + JSON.stringify({ adviceReceipt: randomUUID() });
  state.flight = { ...binding, text, note: state.pending.note };
  state.pending = null;
  return { text };
}

export function confirmAdvice(state, binding, output) {
  const flight = state?.flight;
  if (!flight || binding.id !== flight.id || binding.name !== flight.name || binding.lease !== flight.lease) return;
  state.flight = null;
  if (typeof output === 'string' && output.endsWith(flight.text)) return flight;
}
