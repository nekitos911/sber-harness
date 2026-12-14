// Tool errors stay in the transcript. Only a later, independently confirmed retry
// of the same Git operation can settle a failed attempt for this turn.
export function mutationTool(tool) {
  if (!tool || tool.status === 'skipped') return false;
  const name = String(tool.name ?? '').split(/__|[.:]/u).at(-1).replace(/([a-z])([A-Z])/g, '$1_$2');
  if (/(?:^|_)(?:commit|push|(?:create|merge|close|decline|update)_pull_request|transition|set_status|change_status)(?:_|$)/i.test(name)) return true;
  return /^(?:run_shell_command|shell|exec)$/i.test(name) &&
    /\bgit\s+(?:[^\n;&|]*?\s)?(?:commit|push)\b/i.test(tool.input?.command ?? tool.input?.cmd ?? '');
}

// Only simple invocations. Do not infer success from a pipeline, a dry run,
// another working directory or a command merely echoed by the shell.
function gitAttempt(tool) {
  if (!/^(?:run_shell_command|shell|exec)$/i.test(tool.name)) return null;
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
  if (/[\r\n;|`$%<>^()]/.test(line)) return null;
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
  return JSON.stringify([input.cwd, input.directory, input.workdir, input.working_directory, input.env, repo,
    add === 'git ' + repo + 'add -A' ? '' : add, operation, target]);
}

export function recordGitResult(turn, message, confirmed) {
  const tool = message.tool;
  if (!confirmed || tool.bgShell || tool.stillRunning) return;
  if (tool.status !== 'error' && (tool.status !== 'ok' || tool.exitCode !== 0 || !turn.gitFailures?.size)) return;
  if (!mutationTool(tool)) return;
  const key = gitAttempt(tool);
  if (!key) return;
  if (tool.status === 'error') {
    // Calls already running when the failure arrived cannot be its retry.
    (turn.gitFailures ??= new Map()).set(tool, { key, after: turn.tools.size });
    return;
  }
  const position = [...turn.tools.values()].indexOf(message);
  for (const [failure, attempt] of turn.gitFailures) {
    if (attempt.key !== key || position < attempt.after) continue;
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
