import path from 'node:path';
import { git } from './git.js';
import { samePath } from './workspace-paths.js';
import { failedMutation, mutationTool } from './turn-mutations.js';
import { commandSegments } from './check-policy.js';
import { gigaShellFrame } from './launchers.js';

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

// A compound shell invocation has one exit code for several operations.
// Classify each segment separately. Never execute the recorded command.
function shellReceipt(tool, cwd) {
  const input = tool.input;
  const command = input?.command;
  if (!tool.execution || tool.name !== 'run_shell_command' || tool.mcpCall || tool.inputDeferred ||
      typeof command !== 'string' || command.length > 8192 || tool.outputTruncated ||
      Object.keys(input).some(k => !['command', 'description', 'timeout', 'timeout_ms', 'directory', 'cwd'].includes(k))) return;
  for (const dir of [input.directory, input.cwd]) {
    if (dir != null && (typeof dir !== 'string' || !samePath(path.resolve(cwd, dir), cwd))) return;
  }
  const frame = gigaShellFrame(tool.output, command);
  if (!frame || frame.signal || frame.error || frame.exitCode !== tool.exitCode ||
      /[\r\n\x00;<>^()!$\x60]|\|\||%(?!H\b)/.test(command) || command.replaceAll('&&', '').includes('&')) return;
  const parts = commandSegments(command);
  if (parts[0]?.[0].toLowerCase() === 'cd') {
    const [, ...args] = parts.shift();
    if (args[0]?.toLowerCase() === '/d') args.shift();
    if (args.length !== 1 || !samePath(args[0], cwd)) return;
  }
  return { parts, lines: frame.output.split(/\r?\n/) };
}

// Like Orca's tool-call-side-effects, reject option abbreviations that
// could redirect output or launch another command.
const unsafeReadFlags = ['--output', '--exec', '--ext-diff', '--textconv', '--upload-pack', '--receive-pack'];
function readOnlyCheck([name, action, ...args]) {
  if (name === 'git') return ['log', 'status', 'show', 'rev-parse', 'diff'].includes(action) &&
    args.every(a => !/^-[^-]*[oO]/.test(a) && !(a.startsWith('--') && a.length > 2 &&
      unsafeReadFlags.some(flag => flag.startsWith(a.split('=', 1)[0]))));
  // On Windows find is a text filter. POSIX find can run commands.
  if (name === 'find') return /^\/[cvin]$/i.test(action) && args.every(a => !a.startsWith('-'));
  return ['findstr', 'grep', 'wc'].includes(name);
}

/** Reconcile only the failed commit, never a failed push. Both live and
 * restored turns must supply the original receipts and a matching checkout.
 * The remote observation belongs to the turn. This check is entirely local. */
export async function publishedCommit(messages, cwd) {
  const calls = messages.filter(m => m.kind === 'tool' && m.tool);
  if (calls.some(({ tool: t }) => t.unconfirmed || t.timedOut || t.bgShell || t.stillRunning ||
      t.mcpIdentityConflict || !['ok', 'error', 'skipped'].includes(t.status))) return;
  const writes = calls.filter(m => mutationTool(m.tool));
  if (writes.length !== 2) return;
  const [failed, pushed] = writes;
  const tool = failed.tool;
  if (tool.status !== 'error' || !Number.isInteger(tool.exitCode) || tool.exitCode <= 0 ||
      pushed.tool.status !== 'ok' || pushed.tool.exitCode !== 0 ||
      !Number.isFinite(failed.at) || !Number.isFinite(pushed.at) || pushed.at < failed.at) return;
  const first = shellReceipt(tool, cwd), second = shellReceipt(pushed.tool, cwd);
  if (!first || !second) return;
  const steps = first.parts;
  if (steps[0]?.[0] === 'git' && steps[0][1] === 'add') steps.shift();
  const commit = steps.shift();
  if (commit?.[0] !== 'git' || commit[1] !== 'commit' || commit.includes('--dry-run') ||
      !steps.length || !steps.every(readOnlyCheck)) return;
  const summary = /^\[([^\s\]]+) ([0-9a-f]{7,64})\] (.+)$/.exec(first.lines[0]);
  if (!summary) return;
  const [, branch, short, subject] = summary;
  const head = first.lines.find(line => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(line) && line.startsWith(short));
  if (!head || !/^[\w][\w./-]*$/.test(branch) || branch.includes('..')) return;
  const pushes = second.parts.filter(args => args[0] === 'git' && args[1] === 'push');
  if (pushes.length !== 1 || pushes[0].length !== 4) return;
  const [, , remote, refspec] = pushes[0];
  if (!/^[\w][\w.-]*$/.test(remote) || remote.includes('..')) return;
  const ref = 'refs/heads/' + branch;
  if (![branch, 'HEAD:' + ref, branch + ':' + ref].includes(refspec)) return;
  const readsRef = ([cmd, op, name, target, ...rest]) => cmd === 'git' && op === 'ls-remote' &&
    name === remote && target === ref && !rest.length;
  // The host can report the ref in the same shell call or a later one.
  // A subsequent conflicting or incomplete observation invalidates it.
  let confirmed = false;
  for (const msg of calls.slice(calls.indexOf(pushed))) {
    const receipt = msg === pushed ? second : shellReceipt(msg.tool, cwd);
    if (!receipt) continue;
    const start = msg === pushed ? second.parts.indexOf(pushes[0]) + 1 : 0;
    if (!receipt.parts.slice(start).some(readsRef)) continue;
    const refs = receipt.lines.filter(line => line.endsWith('\t' + ref));
    if (msg.tool.status !== 'ok' || msg.tool.exitCode !== 0 || refs.length !== 1 || refs[0] !== head + '\t' + ref) return;
    confirmed = true;
  }
  if (!confirmed) return;
  const tracking = 'refs/remotes/' + remote + '/' + branch;
  const tip = await git(cwd, ['--no-replace-objects', 'rev-parse', '--verify', tracking], { timeoutSec: 5 });
  if (tip.stdout.trim() !== head) return;
  const actual = await snapshot(cwd);
  if (actual?.branch !== branch || actual.head !== head || actual.subject !== subject ||
      failed.tool !== tool || pushed.tool.status !== 'ok' || pushed.tool.exitCode !== 0) return;
  return { failed, pushed, head, remote, branch };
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
