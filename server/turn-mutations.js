import { confirmedCommitLookup, pullRequestKeys } from './integrations/pr.js';
import { commandName, gitShellName } from './command-tools.js';
import { commandExecutable, commandInvocation, commandSegments } from './check-policy.js';
import { gigaShellFrame } from './launchers.js';

/*
 * Git subcommand parsing and effect-free refusal tracking adapted from stablyai/orca
 * e6d4994, git-command-classification.ts and effect-free-refusal.ts.
 *
 * MIT License
 *
 * Copyright (c) 2026 Lovecast Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
const GIT_GLOBAL_OPTIONS_WITH_VALUE = new Set([
  '-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path',
]);

function findGitSubcommandIndex(args) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (GIT_GLOBAL_OPTIONS_WITH_VALUE.has(arg)) {
      index += 1;
      continue;
    }
    if (!arg.startsWith('-')) return index;
  }
  return -1;
}

function gitWrite(argv, depth = 0) {
  const { command, args, nested } = commandInvocation(argv);
  if (nested) return depth >= 5 || nested.some(words => gitWrite(words, depth + 1));
  let gitArgs = args;
  if (command !== 'git') {
    if (command !== 'sudo' && command !== 'wsl') return false;
    const index = args.findIndex(arg => commandExecutable(arg) === 'git');
    if (index < 0) return false;
    gitArgs = args.slice(index + 1);
  }
  const action = gitArgs[findGitSubcommandIndex(gitArgs)]?.toLowerCase();
  return action === 'commit' || action === 'push';
}

function mayWriteGit(input) {
  const cmd = input?.command ?? input?.cmd;
  const argv = input?.argv ?? (Array.isArray(cmd) ? cmd : null);
  if (Array.isArray(argv) && argv.every(arg => typeof arg === 'string') && gitWrite(argv)) return true;
  if (typeof cmd !== 'string' || !cmd.toLowerCase().includes('git')) return false;
  return commandSegments(cmd).some(args => gitWrite(args));
}

// Old transports can only hint at a possible write. This never establishes a successful write.
const writeActions = ['commit', 'push', 'create_pull_request', 'merge_pull_request', 'close_pull_request',
  'decline_pull_request', 'update_pull_request', 'transition', 'set_status', 'change_status'];

// Errors stay in the transcript. Only a later confirmation of the same
// operation can settle a failed attempt for this turn.
export function mutationTool(tool) {
  if (!tool || tool.status === 'skipped') return false;
  const raw = String(tool.name ?? '');
  const name = raw.split(/__|[.:]/u).at(-1).replace(/([a-z])([A-Z])/g, '$1_$2');
  const token = '_' + name.toLowerCase() + '_';
  return writeActions.some(action => token.includes('_' + action + '_')) ||
    (!!tool.execution || commandName(name)) && mayWriteGit(tool.input);
}

// Only simple invocations. Do not infer success from a pipeline, a dry run,
// another working directory or a command merely echoed by the shell.
function gitAttempt(tool) {
  if (!gitShellName(tool.name) || tool.mcpCall || tool.mcpIdentityConflict) return null;
  const input = tool.input ?? {};
  const command = input.command ?? input.cmd;
  if (typeof command !== 'string' || input.is_background || input.background || input.run_in_background) return null;
  let line = command.trim();
  // A commit message may come from stdin on the failed attempt and a file on retry.
  if (tool.status === 'error' && line.includes('\n')) {
    const [first, ...body] = line.split(/\r?\n/);
    const marker = /(?:-F\s+|--file[=\s]+)-\s*<<\s*(["']?)(\w+)\1$/.exec(first);
    if (!marker || body.pop() !== marker[2] || body.includes(marker[2])) return null;
    line = first.slice(0, first.indexOf('<<')).trimEnd();
  }
  if (line.length > 8192) return null;
  // cmd.exe commonly reports "cd /d <absolute dir> && git ... 2>&1".
  // Keep the directory in the identity. Only the final stderr merge is
  // transparent; other redirections, variable expansion and chains stay out.
  line = line.replace(/[ \t]+2>&1$/, '');
  if (/[\r\n;|`$%<>^()]/.test(line)) return null;
  const cd = /^cd[ \t]+\/d[ \t]+(?:"([a-z]:[\\/][^"\r\n]+)"|([a-z]:[\\/][^"\s&]+))[ \t]+&&[ \t]+/i.exec(line);
  const directory = cd && (cd[1] ?? cd[2]);
  if (cd) {
    if (/[&!]/.test(directory)) return null;
    line = line.slice(cd[0].length);
  }
  const parts = line.split('&&').map(p => p.trim());
  if (parts.length > 2 || parts.some(p => p.includes('&'))) return null;
  const match = /^git\s+((?:-C\s+(?:"[^"]+"|'[^']+'|[^\s"']+)\s+)*)(commit|push)(?:\s+(.+))?$/.exec(parts.at(-1));
  if (!match) return null;
  const [, repo, operation, args = ''] = match;
  const add = parts.length === 2 ? parts[0] : '';
  if (add && (operation !== 'commit' || !add.startsWith('git ' + repo + 'add '))) return null;
  if (/(?:^|\s)(?:--dry-run|--help|-h|-n)(?:\s|$)/.test(args)) return null;
  const target = operation === 'commit'
    ? args.replace(/(?:^|\s)(?:(?:-m|-F|--message|--file)\s+|--(?:message|file)=)(?:"[^"]*"|'[^']*'|[^\s"']+)(?=\s|$)/g, '').trim()
    : args;
  return { operation, args, key: JSON.stringify([input.cwd, input.directory, input.workdir, input.working_directory, input.dir_path, input.env, directory, repo,
    add === 'git ' + repo + 'add -A' ? '' : add, operation, target]) };
}

// A Git option-parser refusal is local to this process. It is not a successful push.
function rejectedPushOption(tool, result) {
  if (tool.status !== 'error' || tool.exitCode !== 129 || tool.unconfirmed || tool.bgShell || tool.stillRunning ||
      tool.timedOut || tool.outputTruncated || tool.inputDeferred || tool.input?.argv != null) return false;
  if (result == null) result = gigaShellFrame(tool.output ?? '', tool.input?.command ?? tool.input?.cmd);
  else if (result.type !== 'shell_result' || result.version !== 1) return false;
  if (result?.exitCode !== 129 || result.error || result.outcome != null && !['completed', 'failed'].includes(result.outcome) ||
      result.signal || result.timedOut || result.timeout || result.truncated || result.execution === 'unknown' ||
      result.code === 'UNKNOWN_OUTCOME' || typeof result.output !== 'string') return false;
  const attempt = gitAttempt(tool);
  if (attempt?.operation !== 'push') return false;
  const option = attempt.args.split(' ', 1)[0];
  if (!option.startsWith('--') || option.length <= 2 || option.includes('=')) return false;
  const [error, usage] = result.output.trimStart().split(/\r?\n/, 2);
  return error === "error: unknown option `" + option.slice(2) + "'" && usage?.startsWith('usage: git push [<options>]');
}

// Only this already-delivered, completed turn can explain a legacy interruption.
// The later push must have used the same checkout and refspec, after the refusal.
export function recordedOptionRetry(messages) {
  const calls = messages.filter(m => m.kind === 'tool' && m.tool);
  if (calls.some(({ tool: t }) => t.unconfirmed || t.timedOut || t.bgShell || t.stillRunning || t.mcpIdentityConflict ||
      !['ok', 'error', 'skipped'].includes(t.status) ||
      t.status === 'ok' && t.execution && mutationTool(t) && t.exitCode !== 0)) return;
  const failures = calls.filter(m => mutationTool(m.tool) && m.tool.status === 'error');
  if (failures.length !== 1) return;
  const failed = failures[0], tool = failed.tool;
  if (!tool.execution || !rejectedPushOption(tool) || !Number.isFinite(failed.at) ||
      !Number.isFinite(tool.durationMs) || tool.durationMs < 0) return;
  const raw = tool.input.command;
  if (typeof raw !== 'string') return;
  const args = gitAttempt(tool).args;
  const target = args.slice(args.indexOf(' ') + 1);
  const [remote, refspec, extra] = target.split(' ');
  const [source, dest, rest] = refspec?.split(':') ?? [];
  const ref = value => !!value && !value.startsWith('-') && !value.includes('..') && /^[\w./-]+$/.test(value);
  const branch = value => ref(value) && value.startsWith('refs/heads/') && value.length > 'refs/heads/'.length;
  if (!ref(remote) || !ref(source) || !branch(dest) || extra != null || rest != null) return;
  const corrected = raw.replace(args, target);
  const later = messages.slice(messages.indexOf(failed) + 1);
  const retry = later.find(m => m.kind === 'tool' && m.tool?.status === 'ok' && mutationTool(m.tool));
  const next = retry?.tool;
  if (!next?.execution || next.exitCode !== 0 || !Number.isFinite(retry.at) || retry.at < failed.at + tool.durationMs ||
      !Number.isFinite(next.durationMs) || next.durationMs < 0 || next.outputTruncated || next.inputDeferred ||
      typeof next.input?.command !== 'string') return;
  const [push, read, more] = next.input.command.split(' && ');
  if (push !== corrected || more != null) return;
  if (read != null) {
    const [git, op, origin, ...refs] = read.split(' ');
    if (git !== 'git' || op !== 'ls-remote' || origin !== remote || !refs.includes(dest) || !refs.every(branch)) return;
  }
  const key = (t, command) => gitAttempt({ ...t, input: { ...t.input, command } })?.key;
  const frame = gigaShellFrame(next.output ?? '', next.input.command);
  const expected = key(tool, corrected);
  if (frame?.exitCode !== 0 || frame.signal || frame.error || frame.directory !== gigaShellFrame(tool.output, raw)?.directory ||
      !expected || expected !== key(next, push)) return;
  if (later.some(m => m.kind === 'error') || !later.some(m => m.kind === 'assistant' && m.at >= retry.at + next.durationMs && m.text?.trim())) return;
  return tool;
}

export function recordGitResult(turn, message, confirmed, prConfig, observation) {
  const tool = message.tool;
  if (!confirmed || tool.unconfirmed || tool.bgShell || tool.stillRunning) return;
  // Evidence for a later read-only check, never authority to repeat a command.
  if (tool.id && tool.execution && tool.name === 'run_shell_command' && !tool.mcpCall && !tool.mcpIdentityConflict &&
      tool.status === 'ok' && tool.exitCode === 0 && !tool.inputDeferred && !tool.outputTruncated && !tool.timedOut &&
      typeof tool.input?.command === 'string' && !tool.input.argv && !tool.input.is_background && !tool.input.run_in_background && !tool.input.background) {
    const frame = observation ?? gigaShellFrame(tool.output, tool.input.command);
    if ((!observation || frame.type === 'shell_result' && frame.version === 1) && frame?.exitCode === 0 &&
        !frame.error && !frame.signal && !frame.truncated && !frame.timeout && !frame.timedOut &&
        (frame.outcome == null || frame.outcome === 'completed') && (frame.execution == null || frame.execution === 'completed') &&
        frame.code !== 'UNKNOWN_OUTCOME' && frame.ok !== false && frame.success !== false && !frame.isError) {
      (turn.completedShell ??= new WeakMap()).set(tool, gitAttempt(tool)?.operation ?? 'command');
    }
  }
  if (confirmedCommitLookup(tool, prConfig, observation) || rejectedPushOption(tool, observation)) {
    // Keep the original error in history. Evidence belongs only to this turn and immutable call instance.
    (turn.effectFree ??= new WeakSet()).add(tool);
    return;
  }
  if (tool.status !== 'error' && (tool.status !== 'ok' || !turn.gitFailures?.size)) return;
  const keys = pullRequestKeys(tool, prConfig);
  if (!keys.length) {
    if (tool.status !== 'error' && tool.exitCode !== 0) return;
    const attempt = gitAttempt(tool);
    if (!attempt) return;
    keys.push(attempt.key);
  }
  if (tool.status === 'error') {
    // Calls already running when the failure arrived cannot be its retry.
    (turn.gitFailures ??= new Map()).set(tool, { key: keys[0], after: turn.tools.size });
    return;
  }
  const position = [...turn.tools.values()].indexOf(message);
  for (const [failure, attempt] of turn.gitFailures) {
    if (position < attempt.after || !keys.includes(attempt.key)) continue;
    (turn.recoveredGit ??= new Map()).set(failure, { message, proof: tool });
    turn.gitFailures.delete(failure);
  }
}

function confirmedNoEffect(turn, tool) {
  return !tool.unconfirmed && !tool.mcpIdentityConflict && !turn.unsettledStep &&
    !turn.acpConflicts?.size && turn.effectFree?.has(tool);
}

export function failedMutation(turn, completed = true) {
  let failure;
  for (const { tool } of turn?.tools?.values() ?? []) {
    if ((!tool?.unconfirmed && tool?.status !== 'error') || !mutationTool(tool)) continue;
    if (completed && confirmedNoEffect(turn, tool)) continue;
    const retry = completed && turn.recoveredGit?.get(tool);
    if (!retry || retry.message.tool !== retry.proof || turn.tools.get(retry.proof.id) !== retry.message) failure = tool;
  }
  return failure;
}

// A later read of the PR list may resolve a completed chat turn only if
// every outstanding effect was a confirmed attempt to open a PR.
export function pendingPullKeys(turn, cfg) {
  if (!turn?.gitFailures?.size || turn.unsettledStep) return [];
  const keys = new Set();
  for (const { tool } of turn.tools.values()) {
    if (!tool || tool.stillRunning || tool.bgShell || tool.unconfirmed || tool.timedOut || tool.mcpIdentityConflict) return [];
    if (tool.status === 'ok' || tool.status === 'skipped' || confirmedNoEffect(turn, tool)) continue;
    const [key] = pullRequestKeys(tool, cfg);
    if (!key || turn.gitFailures.get(tool)?.key !== key) return [];
    keys.add(key);
  }
  return [...keys];
}

// For old receipts, offer a human review only for a matching, sequential
// push. Never infer delivery of a different message or retry any command.
export function recordedPushRetry(messages) {
  const tools = messages.filter(m => m.tool);
  if (tools.some(m => m.tool.stillRunning || m.tool.bgShell || !['ok', 'error', 'skipped'].includes(m.tool.status))) return;
  const errors = tools.filter(m => m.tool.status === 'error');
  if (errors.length !== 1) return;
  const [failed] = errors;
  const first = gitAttempt(failed.tool);
  if (first?.operation !== 'push' || !Number.isInteger(failed.tool.exitCode) || failed.tool.exitCode === 0 ||
      !Number.isFinite(failed.at) || !Number.isFinite(failed.tool.durationMs) || failed.tool.durationMs < 0) return;
  const index = messages.indexOf(failed);
  const retry = messages.findIndex((m, i) => i > index && m.tool?.status === 'ok' && m.tool.exitCode === 0 &&
    m.at >= failed.at + failed.tool.durationMs && gitAttempt(m.tool)?.key === first.key);
  if (retry < 0 || !messages.slice(retry + 1).some(m => m.kind === 'assistant' && m.text?.trim())) return;
  return failed.tool;
}
