import { samePath } from './workspace-paths.js';

export const settledWorkSession = (s) => ['done', 'failed', 'stopped'].includes(s.status) || (s.status === 'idle' && !!s.report);

const WORKER_GRACE_MS = 2 * 60_000;

export function managedWorkerChat(s) {
  return s.kind === 'chat' && !!s.parentId && ['worker', 'reviewer'].includes(s.role) &&
    !s.virtual && !s.system && !s.archived && s.origin !== 'cli' && !s.continuedTo && !s.continuityRootId;
}

// Taskless workers are also marked persistent when a plan only needs a reader in the owner's checkout.
export function keepsWorkerOpen(s, find, assignment) {
  if (s.workerKeepOpen != null) return s.workerKeepOpen;
  if (!s.persistent) return false;
  if (assignment && s.plan?.access === 'write' && s.inWorktree) return false;
  if (s.taskId || s.placement !== 'current' || s.plan?.access !== 'read') return true;
  const owner = find(s.parentId);
  // A shared-folder reader uses the target project's checkout rather than the coordinator's directory.
  if (owner?.atRoot && s.cwd && s.workspaceId && !s.inWorktree) return false;
  return !owner?.cwd || !s.cwd || owner.workspaceId !== s.workspaceId ||
    !samePath(owner.worktreePath || owner.cwd, s.worktreePath || s.cwd);
}

export function protectedWorker(s, db) {
  return !!(s.pinnedAt || s.askedParent || s.awaitedBy ||
    s.report?.turn != null && s.report.turn !== s.turnCount ||
    s.stopping || s.turnClosing || s.pid || s.waitingFor || s.openQuestionCount || s.pendingQuestion ||
    s.deferredQuestionCount || s.queued || s.queue?.length || s.bgShells?.length || s.shellWakes?.length ||
    s.interrupted || s.acpRecovery || s.startBlocked || s.reconciliation || s.startRetryAt || s.revive?.due ||
    s.workerLiveness && s.workerLiveness.state !== 'settled' ||
    s.workerMcpRequest || db.acpInFlight?.[s.id] || db.headlessInFlight?.[s.id] || db.steerInFlight?.[s.id]);
}

// Hiding a worker is purely visual. Keep ownership, reports, mail, tabs in other
// projects and the working tree independent of the archive/purge lifecycle.
export function workerVisibility({ db, config, find, busy, changed }) {
  const timers = new Map();
  const keepFinished = () => config.orchestration?.showFinishedSubagents ?? config.orchestration?.subagentRetention === 'keep';
  function settled(s) {
    if (!managedWorkerChat(s) || keepFinished() || protectedWorker(s, db) || busy(s) || !find(s.parentId)) return false;
    const assignment = s.plan && s.taskId && db.tasks.find(t => t.id === s.taskId && t.planAssignment);
    if (keepsWorkerOpen(s, find, assignment)) return false;
    const success = ['done', 'idle'].includes(s.status) && s.report?.status === 'done' &&
      (!s.report.verdict || s.report.verdict === 'APPROVED');
    if (!s.plan) return success;
    const plan = db.orchestrationPlans?.[s.plan.planId];
    const node = plan?.nodes.find(n => n.id === s.plan.nodeId);
    if (plan?.owner !== s.parentId || !node || node.unknown || node.recovery || node.clarification ||
        node.sessionId !== s.id || node.attemptId !== s.plan.attemptId) return false;
    if (node.state === 'accepted') return success;
    // Keep an unsuccessful attempt visible until its outcome belongs to the parent's completed plan.
    return !!(assignment && plan.settledAt && ['failed', 'blocked', 'cancelled'].includes(node.state) &&
      ['failed', 'idle', 'done', 'stopped'].includes(s.status) && s.finishedAt &&
      (s.turnStartedAt ?? s.finishedAt) <= plan.settledAt);
  }
  function cancel(s) {
    clearTimeout(timers.get(s.id));
    timers.delete(s.id);
    delete s.workerClosesAt;
    delete s.workerCloseRun;
  }
  function sync(s) {
    if (!s.parentId && !s.workerClosesAt && !s.workerAutoClosed) return;
    const run = JSON.stringify([s.parentId, s.turnCount, s.plan?.attemptId]);
    if (!settled(s)) {
      if (s.workerAutoClosed) {
        delete s.workerAutoClosed;
        delete s.sidebarHidden;
      }
      cancel(s);
      return;
    }
    if (s.sidebarHidden) return cancel(s);
    if (s.workerCloseRun !== run || !Number.isFinite(s.workerClosesAt)) {
      cancel(s);
      s.workerCloseRun = run;
      s.workerClosesAt = Date.now() + WORKER_GRACE_MS;
    }
    if (timers.has(s.id)) return;
    const wake = setTimeout(() => {
      if (timers.get(s.id) !== wake) return;
      timers.delete(s.id);
      if (find(s.id) !== s) return;
      // Recheck identity and admission at expiry. A stale timer can never
      // close a replacement attempt or a worker which has resumed work.
      if (s.workerCloseRun === run && Date.now() >= s.workerClosesAt && !s.sidebarHidden && settled(s)) {
        cancel(s);
        s.sidebarHidden = s.workerAutoClosed = true;
      } else sync(s);
      changed(s);
    }, Math.max(0, Math.min(WORKER_GRACE_MS, s.workerClosesAt - Date.now())));
    wake.unref?.();
    timers.set(s.id, wake);
  }
  return {
    sync,
    restore() {
      for (const s of db.sessions) {
        if (s.workerClosesAt || s.workerAutoClosed || s.plan && (s.report || s.finishedAt)) sync(s);
      }
    },
    close() { for (const timer of timers.values()) clearTimeout(timer); timers.clear(); },
  };
}

export function workParents(s) {
  return [...new Set([s.parentId, s.sddParticipant?.owner, s.sddImplementationOwner].filter(id => typeof id === 'string' && id && id !== s.id))];
}

/** Historical records can outlive a session. Protect only work that can still use its chats. */
export function retainedWorkSessions(db, { explicit = false, sessions = new Map(db.sessions.map(s => [s.id, s])) } = {}) {
  const protectedIds = new Set();
  const trees = new Set();
  const tasks = new Map(db.tasks.map((task) => [task.id, task]));
  const plans = Object.values(db.orchestrationPlans ?? {});
  const planOwners = new Map(plans.map((plan) => [plan.owner, plan]));
  const protect = (...ids) => { for (const id of ids) if (id) protectedIds.add(id); };
  for (const task of db.tasks) {
    if (task.status !== 'done') protect(task.assigneeSessionId);
    if (['running', 'interrupted'].includes(task.checks?.state)) protect(task.checks.workerSessionId, task.assigneeSessionId);
    if (task.review?.state === 'reviewing' ||
        task.review?.state === 'changes_requested' && task.status !== 'done' && task.review.workerSessionId === task.assigneeSessionId) {
      protect(task.review.reviewerSessionId, task.review.workerSessionId, task.assigneeSessionId);
    }
    if (task.status !== 'done') for (const id of task.deps ?? []) protect(tasks.get(id)?.assigneeSessionId);
  }
  for (const run of Object.values(db.workRuns ?? {})) {
    if (!run?.owner || !['ready', 'selection_required'].includes(run.state)) continue;
    const plan = planOwners.get(run.owner);
    const owner = sessions.get(run.owner);
    const task = run.taskId && tasks.get(run.taskId);
    if (!owner || plan?.settledAt || db.nativeWorkflows?.[run.owner]?.phase === 'done') continue;
    // An ordinary completed conversation at the projects root can remain
    // resumable indefinitely. This protects it from automatic retention,
    // while still allowing its owner to explicitly clean it up.
    if (explicit && !plan && !run.taskId && !owner.taskId && !owner.workflow && run.state === 'ready' &&
        !run.targets?.length && owner.status === 'idle' && owner.finishedAt &&
        !db.sessions.some(s => s.parentId === owner.id)) continue;
    if (run.state === 'selection_required' || (task ? task.status !== 'done'
      : plan || run.strategy !== 'direct' && !settledWorkSession(owner))) trees.add(run.owner);
  }
  for (const plan of plans) {
    if (plan.settledAt) continue;
    trees.add(plan.owner);
    for (const node of plan.nodes ?? []) protect(node.sessionId);
  }
  for (const [sid, workflow] of Object.entries(db.nativeWorkflows ?? {})) {
    if (workflow?.phase === 'done') continue;
    if (Object.values(workflow?.issues ?? {}).some(issue => issue.state === 'open') ||
        (workflow?.verification && !workflow.verification.passed)) protect(sid, workflow?.verification?.verifier);
  }
  for (const [owner, cycle] of Object.entries(db.sddCycles ?? {})) {
    if (cycle.phase !== 'done') protect(owner, cycle.childId, cycle.implementationId);
    else if (cycle.implementationId) {
      const delivery = Object.values(db.deliveryBySession?.[cycle.implementationId] ?? {})
        .find((record) => record.clientMessageId === 'sdd-' + cycle.cycle + '-implementation');
      const implementation = sessions.get(cycle.implementationId);
      const pendingHandoff = implementation && !settledWorkSession(implementation) &&
        cycle.implementationText && !['completed', 'cancelled'].includes(delivery?.state);
      if (pendingHandoff || implementation && (implementation.status === 'running' || implementation.queue?.length ||
          implementation.pendingQuestion || implementation.interrupted || implementation.acpRecovery ||
          (implementation.taskId && tasks.get(implementation.taskId)?.status !== 'done'))) protect(owner, cycle.implementationId);
    }
  }
  const parents = new Map();
  for (const s of db.sessions) {
    const owners = workParents(s);
    if (owners.length) parents.set(s.id, owners);
    if (s.pinnedAt || s.status === 'running' || s.stopping || s.waitingFor || s.openQuestionCount || s.pendingQuestion ||
        s.queue?.length || s.queued || s.interrupted || (s.acpRecovery && !s.acpRecovery.cancelled) ||
        s.bgShells?.length || db.acpInFlight?.[s.id]) protect(s.id);
    // Keep an idle real worker's parent until the worker has been archived or settled.
    if (!s.virtual && !s.archived && s.status === 'idle' && !settledWorkSession(s)) protect(...owners);
  }
  for (const s of db.sessions) {
    const todo = [s.id];
    const seen = new Set();
    while (todo.length) {
      const id = todo.pop();
      if (seen.has(id)) continue;
      if (trees.has(id)) { protect(s.id); break; }
      seen.add(id);
      todo.push(...(parents.get(id) ?? []));
    }
  }
  for (const id of protectedIds) protect(...(parents.get(id) ?? []));
  return protectedIds;
}
