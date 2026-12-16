export const settledWorkSession = (s) => ['done', 'failed', 'stopped'].includes(s.status) || (s.status === 'idle' && !!s.report);

export function workParents(s) {
  return [...new Set([s.parentId, s.sddParticipant?.owner, s.sddImplementationOwner].filter(id => typeof id === 'string' && id && id !== s.id))];
}

/** Historical records can outlive a session. Protect only work that can still use its chats. */
export function retainedWorkSessions(db, { explicit = false } = {}) {
  const protectedIds = new Set();
  const trees = new Set();
  const tasks = new Map(db.tasks.map((task) => [task.id, task]));
  const sessions = new Map(db.sessions.map((session) => [session.id, session]));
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
