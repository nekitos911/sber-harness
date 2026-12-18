import { createHash } from 'node:crypto';
import { localBuild } from './behavior-guard.js';
import { checkShellName } from './command-tools.js';
import { sameEvidenceTree } from './orchestration-evidence.js';

// A CLI observation is local evidence for the reviewer. It never grants
// publication, substitutes a configured check, or runs a model-supplied command.
export function planCommandEvidence(snapshot) {
  const calls = new WeakMap();
  function identify(worker, tool) {
    if (!worker.plan?.attemptId || !tool?.id || !checkShellName(tool.name) ||
        tool.mcpCall || tool.mcpIdentityConflict || tool.input?.remote || tool.input?.run_in_background ||
        tool.input?.background || tool.bgShell?.id || !localBuild(tool, worker.cwd, tool.observation?.directory)) return;
    const cmd = tool.input.command ?? tool.input.cmd;
    if (/(?:^|\s)(?:--(?:help|version|list(?:Tests)?|collect-only|dry-run)|-[h?])(?:\s|$)|(?:^|[\s"'\/\\])\.\.[\\/]/i.test(cmd)) return;
    return createHash('sha256').update(JSON.stringify([worker.plan.attemptId, worker.turnCount, worker.mcpLease?.id,
      worker.cwd, tool.id, tool.name, cmd])).digest('hex');
  }
  function before(worker, tool) {
    const key = identify(worker, tool);
    if (!key || calls.get(worker)?.key === key) return;
    calls.set(worker, { key, attemptId: worker.plan.attemptId, turn: worker.turnCount, cwd: worker.cwd,
      before: snapshot(worker).catch(() => null) });
  }
  function after(worker, tool) {
    const call = calls.get(worker);
    if (!call || call.key !== identify(worker, tool)) return;
    const result = tool.observation;
    if (call.receipt || tool.status !== 'ok' || tool.exitCode !== 0 || tool.timedOut || tool.unconfirmed ||
        result && (result.type !== 'shell_result' || result.version !== 1 || result.outcome !== 'completed' ||
          result.signal || result.error || result.timedOut || result.exitCode !== 0 || !sameEvidenceTree(result.directory, worker.cwd))) {
      calls.delete(worker);
      return;
    }
    call.receipt = Promise.all([call.before, snapshot(worker).catch(() => null)]).then(([start, end]) =>
      start?.fingerprint && start.fingerprint === end?.fingerprint ? {
        toolId: tool.id, attemptId: call.attemptId, code: 0, fingerprint: end.fingerprint,
        head: end.head, cwd: call.cwd,
      } : null);
  }
  async function current(worker, candidate) {
    const call = calls.get(worker);
    const receipt = await call?.receipt;
    return receipt && calls.get(worker) === call && worker.turnCount === call.turn && receipt.attemptId === worker.plan?.attemptId &&
      sameEvidenceTree(receipt.cwd, candidate.cwd) && receipt.head === candidate.head &&
      receipt.fingerprint === candidate.fingerprint ? receipt : null;
  }
  return { before, after, current };
}
