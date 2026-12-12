// Only these roles share operational status. Review, verification and repair run in isolation.
export function sharesActivity(s) {
  return s?.kind === 'chat' && !s.virtual && !s.continuedTo && !s.continuityRootId &&
    !s.blindReview && s.role !== 'reviewer' && !s.workflowVerifier && !s.sddParticipant &&
    !s.targetRepair && !s.investigationOnly;
}

const finished = new Set(['completed', 'exited', 'failed', 'lost']);
const stopped = new Set(['stopped', 'cancelled', 'canceled', 'killed']);

// Project a closed vocabulary of states only. Tool arguments, process identifiers, paths and
// output (including the wake text) stay in the originating transcript.
export function workerActivity(s, store) {
  const active = s.bgShells?.length ?? 0;
  let last = null;
  let lastStoppedAt = null;
  // Cards are ordered by launch. A command started first may have settled last.
  for (const message of store.messages(s.id)) {
    const shell = message.tool?.bgShell;
    if (!shell) continue;
    const state = stopped.has(shell.state) ? 'stopped' : finished.has(shell.state) ? shell.state : null;
    if (!state) continue;
    const endedAt = Number.isSafeInteger(shell.endedAt) ? shell.endedAt : null;
    if (!last || endedAt >= last.endedAt) last = { state, endedAt };
    if (state === 'stopped' && endedAt > lastStoppedAt) lastStoppedAt = endedAt;
  }
  return { stopping: !!s.stopping, background: { active, last, lastStoppedAt } };
}
