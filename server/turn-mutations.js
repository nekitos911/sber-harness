import { pullRequestKeys } from './integrations/pr.js';
import { commandName, gitShellName } from './command-tools.js';

// Errors stay in the transcript. Only a later confirmation of the same
// operation can settle a failed attempt for this turn.
export function mutationTool(tool) {
  if (!tool || tool.status === 'skipped') return false;
  const name = String(tool.name ?? '').split(/__|[.:]/u).at(-1).replace(/([a-z])([A-Z])/g, '$1_$2');
  if (/(?:^|_)(?:commit|push|(?:create|merge|close|decline|update)_pull_request|transition|set_status|change_status)(?:_|$)/i.test(name)) return true;
  return (tool.execution || commandName(name)) &&
    /\bgit\s+(?:[^\n;&|]*?\s)?(?:commit|push)\b/i.test(tool.input?.command ?? tool.input?.cmd ?? '');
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
  return { operation, key: JSON.stringify([input.cwd, input.directory, input.workdir, input.working_directory, input.env, directory, repo,
    add === 'git ' + repo + 'add -A' ? '' : add, operation, target]) };
}

export function recordGitResult(turn, message, confirmed, prConfig) {
  const tool = message.tool;
  if (!confirmed || tool.bgShell || tool.stillRunning) return;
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

export function failedMutation(turn, completed = true) {
  let failure;
  for (const { tool } of turn?.tools?.values() ?? []) {
    if (tool?.status !== 'error' || !mutationTool(tool)) continue;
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
    if (!tool || tool.stillRunning || tool.bgShell || tool.mcpIdentityConflict) return [];
    if (tool.status === 'ok' || tool.status === 'skipped') continue;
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
