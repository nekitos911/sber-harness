import fs from 'node:fs';
import path from 'node:path';
import { samePath } from './workspace-paths.js';

// Only a single literal Git invocation is evidence. Shell expressions and wrappers are ambiguous.
export function pendingWorktreeCreation(session, call, workspaces) {
  const command = call.input?.command;
  if (call.name !== 'run_shell_command' || call.input?.run_in_background || typeof command !== 'string' || !command.includes('worktree add') ||
      /[\r\n;&|<>`$%!^*?{}()~]/u.test(command)) return null;
  const tokens = command.match(/"[^"]*"|'[^']*'|[^\s'"]+/gu);
  if (!tokens || tokens.join(' ') !== command.trim()) return null;
  const args = tokens.map(token => /^['"]/.test(token) ? token.slice(1, -1) : token);
  if (args.shift() !== 'git') return null;
  const directory = call.input.dir_path ?? call.input.cwd ?? '.';
  if (typeof directory !== 'string') return null;
  const base = path.resolve(session.cwd, directory);
  let repo = base;
  if (args[0] === '-C') {
    args.shift();
    if (!args[0]) return null;
    repo = path.resolve(base, args.shift());
  }
  if (!workspaces.some(ws => ws.isGit && samePath(ws.path, repo)) ||
      args.shift() !== 'worktree' || args.shift() !== 'add') return null;
  const option = args.shift();
  if (option !== '-b' && option !== '--detach') return null;
  const branch = option === '-b' ? args.shift() : null;
  if (option === '-b' && (!branch || branch.startsWith('-'))) return null;
  if (args[0] === '--') args.shift();
  if (args.length < 1 || args.length > 2 || args.some(arg => !arg || arg.startsWith('-'))) return null;
  const target = path.resolve(repo, args[0]);
  return fs.existsSync(target) ? null : { repo, target, branch, command };
}
