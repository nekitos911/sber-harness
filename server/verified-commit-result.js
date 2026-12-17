import path from 'node:path';
import { git } from './git.js';
import { samePath } from './workspace-paths.js';
import { failedMutation, mutationTool } from './turn-mutations.js';

// Recognize a narrow local operation, never evaluate shell syntax or read
// the message file supplied by the agent. Anything else stays unresolved.
function subjectOf(tool, cwd) {
  const input = tool.input;
  if (tool.name !== 'run_shell_command' || tool.mcpCall || tool.mcpIdentityConflict ||
      tool.unconfirmed || tool.bgShell || tool.stillRunning || tool.timedOut ||
      !input || typeof input.command !== 'string' || input.command.length > 4096 ||
      Object.keys(input).some(k => !['command', 'description', 'timeout', 'timeout_ms', 'directory', 'cwd'].includes(k))) return;
  for (const dir of [input.directory, input.cwd]) {
    if (dir != null && (typeof dir !== 'string' || !samePath(path.resolve(cwd, dir), cwd))) return;
  }
  const line = input.command.trim();
  if (/[\r\n|;$%&<>!^()]/.test(line.replace('>', '').replace('&&', ''))) return;
  const direct = /^git +commit +-m +"([^"&<>]+)"$/.exec(line);
  if (direct) return direct[1].trim();
  const file = /^echo +([^"&<>]+?) *> *"([^"&<>]+)" *&& *git +commit +-F +"\2"$/i.exec(line);
  if (!file || !/^\.git[\\/][\w.-]+\.txt$/i.test(file[2])) return;
  return file[1].trim();
}

async function snapshot(cwd) {
  const read = async args => (await git(cwd, args, { maxBuffer: 128 * 1024, timeoutSec: 5 })).stdout.trim();
  if (!samePath(await read(['rev-parse', '--show-toplevel']), cwd)) return null;
  const branch = await read(['rev-parse', '--abbrev-ref', 'HEAD']);
  const [head, parent, subject] = (await read(['--no-replace-objects', 'log', '-1', '--format=%H%x00%P%x00%s'])).split('\0');
  return { branch, head, parent, subject };
}

export function captureLocalCommit(turn, tool, cwd) {
  if (turn.localCommit || tool.status !== 'running') return;
  const subject = subjectOf(tool, cwd);
  if (!subject) return;
  const before = snapshot(cwd).catch(() => null);
  turn.localCommit = { id: tool.id, command: tool.input.command, cwd, subject, before };
  return before;
}

export async function reconcileLocalCommit(turn, cwd) {
  const proof = turn?.localCommit;
  if (!proof || proof.cwd !== cwd || turn.unsettledStep || turn.acpConflicts?.size || turn.acpOrphans?.size) return null;
  const msg = turn.tools.get(proof.id);
  const tool = msg?.tool;
  if (!tool || tool !== failedMutation(turn) || tool.input?.command !== proof.command ||
      subjectOf(tool, cwd) !== proof.subject || !Number.isInteger(tool.exitCode) || tool.exitCode === 0 ||
      [...turn.tools.values()].some(m => m.tool.status === 'running' || m.tool !== tool && mutationTool(m.tool))) return null;
  const before = await proof.before;
  if (!before?.head) return null;
  const after = await snapshot(cwd);
  if (!after || after.branch !== before.branch || after.parent !== before.head || after.subject !== proof.subject) return null;
  const status = await git(cwd, ['--no-optional-locks', 'status', '--porcelain', '-uall'], { maxBuffer: 128 * 1024, timeoutSec: 5 });
  if (status.stdout || (await snapshot(cwd))?.head !== after.head || msg.tool !== tool) return null;
  (turn.recoveredGit ??= new Map()).set(tool, { message: msg, proof: tool });
  return after.head;
}
