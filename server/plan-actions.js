import { fail } from './orchestration-common.js';
import { routedCoordinator } from './launchers.js';

const finished = new Set(['failed', 'blocked', 'cancelled', 'accepted']);

// The public MCP surface can ask for specific retries. Archiving the plan
// and unassigning its tracking card remain explicit desktop decisions.
export function createPlanActions({ store, sessions, routing, tasks, scheduler, bus, config, repeatableNode,
  toolAllowed, claimMayStillWrite, checkPlanTasks, routeBaselines, assertWorkUnblocked, planAdmissionView, verifyRework }) {
  const { db } = store;
  function busy(s) {
    return s && (s.status === 'running' || s.stopping || s.turnClosing || s.waitingFor || s.openQuestionCount ||
      s.queue?.length || s.pendingQuestion || s.startBlocked || s.interrupted || s.acpRecovery || s.revive?.due ||
      s.startRetryAt || s.shellWakes?.length || s.bgShells?.length || sessions.isRunning(s.id) || sessions.cliLive(s.id) ||
      db.acpInFlight?.[s.id] || db.headlessInFlight?.[s.id] || db.steerInFlight?.[s.id] || claimMayStillWrite(s));
  }

  function teamState(owner, plan, { retire = false } = {}) {
    const run = db.workRuns?.[owner.routingId];
    const goal = owner.taskId && tasks.find(owner.taskId);
    // A multi-project tracking card acquires the first worker's branch and
    // workspace. Its creator and children, not an empty branch, identify it.
    const generated = goal && !run?.taskId && !owner.workRoute?.taskId && !goal.externalId && !goal.parentId &&
      !goal.source && !goal.log?.some(entry => entry.type === 'bound') && goal.assigneeSessionId === owner.id &&
      goal.log?.some(entry => entry.type === 'created' && entry.by === owner.id) &&
      plan.nodes.some(n => n.taskId && tasks.find(n.taskId)?.parentId === goal.id);
    const routed = routedCoordinator(owner) && owner.atRoot && run?.owner === owner.id && run.state === 'ready' && !run.targets?.length;
    // Settled adaptive plans retain an owner for retirement only, not for tools or manual retries.
    const activeTeam = routed || sessions.projectTeam?.(owner);
    const eligible = (activeTeam || retire && sessions.projectTeam?.(owner, false, plan.id)) &&
      !owner.workflow && !owner.origin && !owner.parentId && !owner.plan && !owner.archived &&
      !owner.system && !owner.virtual && !owner.sddParticipant && !owner.sddImplementationOwner && !owner.continuedTo &&
      !owner.continuityRootId && !owner.investigationOnly && !owner.report && sessions.chatTrusted(owner);
    const ordinary = !!(eligible && (!owner.taskId || generated) && !plan.targets?.length);
    return { eligible, generated, ordinary, activeTeam };
  }

  function canClose(owner, plan) {
    const neverStarted = (owner.status === 'stopped' || plan.nodes.some(n => n.waitReason === 'required_mcp')) &&
      plan.nodes.every(n => n.state === 'pending' && !n.attemptId && !n.sessionId);
    return !!((plan.settledAt || neverStarted) && plan.nodes.every(n => (neverStarted || finished.has(n.state)) && !n.unknown && !n.clarification &&
        !n.recovery && !db.writeClaims?.[n.sessionId] && !busy(sessions.find(n.sessionId))) &&
      !sessions.children(owner.id).some(child => busy(child)) &&
      ![owner.taskId, ...plan.nodes.map(n => n.taskId)].some(id => {
        const task = id && tasks.find(id);
        return task && (task.review?.state === 'reviewing' || ['running', 'interrupted'].includes(task.checks?.state));
      }));
  }

  function ordinaryTeam(owner, options) {
    const plan = scheduler.ownerPlan(owner.id);
    return !!(plan && plan.owner === owner.id && plan.id === owner.orchestrationPlan?.id &&
      plan.revision === owner.orchestrationPlan.revision && teamState(owner, plan, options).ordinary);
  }

  function projection(owner) {
    const plan = scheduler.ownerPlan(owner.id);
    if (!plan || plan.owner !== owner.id || owner.orchestrationPlan?.id !== plan.id) fail(409, 'Обновите план в исходном чате.');
    const { eligible, generated, ordinary, activeTeam } = teamState(owner, plan, { retire: true });
    const ready = eligible && !busy(owner) && ['idle', 'stopped'].includes(owner.status);
    const canRetire = ready && ordinary && canClose(owner, plan);
    const retryable = ready && activeTeam && toolAllowed('retry_plan_nodes', owner) && !sessions.executionPaused()
      ? plan.nodes.filter(n => repeatableNode(n, plan) && (n.sessionId || n.dependencies.every(id =>
        plan.nodes.find(dep => dep.id === id)?.state === 'accepted'))).map(n => n.id) : [];
    const shellAfter = canRetire && sessions.rootToolsFor({ ...owner, taskId: null, orchestrationPlan: null,
      workRoute: { ...owner.workRoute, planId: null } }).includes('run_shell_command');
    return { planId: plan.id, revision: plan.revision, turn: owner.turnCount, retryable, canRetire, shellAfter,
      ...(canRetire && generated && !tasks.find(owner.taskId)?.planAssignment && { trackingTaskId: owner.taskId }),
      ...(!ready && { reason: eligible ? 'Дождитесь окончания хода и обработки очереди.' : 'План связан с управляемой задачей.' }) };
  }

  function retire(owner, plan) {
    // All related references change at a single synchronous store checkpoint.
    // The full plan, attempts and evidence remain available for history.
    const run = owner.routingId && db.workRuns?.[owner.routingId];
    const goal = owner.taskId && tasks.find(owner.taskId);
    const previous = { role: owner.role, workRoute: owner.workRoute, taskId: owner.taskId, orchestrationPlan: owner.orchestrationPlan,
      lastTeamPlan: owner.lastTeamPlan, workAssessment: owner.workAssessment };
    const priorRun = { ...run };
    const previousGoal = goal && { assigneeSessionId: goal.assigneeSessionId, agentState: goal.agentState };
    const receipt = { id: plan.id, revision: plan.revision, at: Date.now(), taskId: goal?.planAssignment ? null : owner.taskId ?? null,
      accepted: plan.nodes.filter(n => n.state === 'accepted').length, total: plan.nodes.length };
    const archive = db.closedTeamPlans ??= {};
    if (archive[plan.id]) fail(409, 'Этот план уже закрыт.');
    archive[plan.id] = { plan, receipt };
    delete db.orchestrationPlans[plan.id];
    const fresh = { strategy: 'inspect', executionMode: config.orchestration?.strategy === 'team' ? 'team' : 'solo',
      reason: 'Пользователь закрыл прежний план. Сохранены история и результаты.', assessmentPending: false };
    if (run) Object.assign(run, fresh, { planRevision: null });
    else owner.role = 'solo';
    Object.assign(owner, { taskId: null, workAssessment: null, orchestrationPlan: null, lastTeamPlan: receipt,
      workRoute: { ...owner.workRoute, ...fresh, planId: null } });
    if (goal) Object.assign(goal, { assigneeSessionId: null, agentState: null });
    try { store.commitDb(); }
    catch (error) {
      db.orchestrationPlans[plan.id] = plan;
      delete archive[plan.id];
      Object.assign(owner, previous);
      if (run) {
        for (const key of Object.keys(run)) if (!Object.hasOwn(priorRun, key)) delete run[key];
        Object.assign(run, priorRun);
      }
      if (goal) Object.assign(goal, previousGoal);
      throw error;
    }
    if (goal && !goal.planAssignment) bus.send({ t: 'task', task: goal });
    sessions.update(owner.id, {});
    sessions.note(owner.id, 'План команды закрыт. Принято ' + receipt.accepted + ' из ' + receipt.total +
      '. Сохранены история попыток и файлы. Следующий ход использует текущие настройки чата.');
    return { state: 'retired', receipt };
  }

  async function retry(owner, plan, args, sourceId, valid, manual) {
    if (plan.revision !== args.revision) fail(409, 'План изменился. Обновите plan_status.');
    const definitions = JSON.parse(plan.signature);
    checkPlanTasks(owner, definitions, plan.targets);
    if (args.rework) {
      const { attempts, instructions } = args.rework;
      const selected = new Map(attempts.map(a => [a.nodeId, a.attemptId]));
      if (manual || !instructions.trim() || !selected.size || selected.size !== attempts.length ||
          selected.size !== args.node_ids.length || new Set(args.node_ids).size !== selected.size ||
          args.node_ids.some(id => !selected.has(id))) fail(400, 'Для каждого выбранного узла укажите одну попытку и поручение для доработки.');
      const nodes = plan.nodes.filter(n => selected.has(n.id));
      const guard = () => {
        const source = sessions.activeUserRequest(owner.id);
        if (!valid() || !source || source.id !== sourceId || !plan.settledAt || !(source.at > plan.settledAt) ||
            scheduler.ownerPlan(owner.id) !== plan || plan.revision !== args.revision || nodes.length !== selected.size ||
            nodes.some(n => !plan.nodes.includes(n) || n.state !== 'accepted' || n.attemptId !== selected.get(n.id)) ||
            !canClose(owner, plan)) {
          fail(409, 'Нужны завершённый план, актуальная принятая попытка и новое сообщение пользователя после приёмки.');
        }
        assertWorkUnblocked(owner);
      };
      guard();
      const assignments = await Promise.all(nodes.map(n => verifyRework(owner, plan, n)));
      guard();
      for (const assignment of assignments) assignment.validate();
      // The assignment and the new revision share the scheduler checkpoint.
      const prior = assignments.map(({ task }) => ({ task, review: task.review, checks: task.checks, agentState: task.agentState }));
      for (const { task } of prior) Object.assign(task, { review: null, checks: null, agentState: null });
      try {
        scheduler.rework(owner.id, args.revision, selected, instructions.trim(), sourceId);
      } catch (error) {
        if (plan.revision === args.revision) for (const { task, ...fields } of prior) Object.assign(task, fields);
        throw error;
      }
      routing?.reflectPlan(owner, plan);
      return planAdmissionView(plan);
    }
    const baselines = await routeBaselines(owner, definitions, plan.baselines, args.node_ids);
    if (scheduler.ownerPlan(owner.id) !== plan || !valid() || !toolAllowed('retry_plan_nodes', owner) ||
        owner.stopping || sessions.find(owner.id) !== owner) fail(409, 'Состояние изменилось. Обновите план.');
    assertWorkUnblocked(owner);
    const status = owner.status;
    if (manual && status === 'stopped') owner.status = 'idle';
    let next;
    try {
      next = scheduler.retry(owner.id, args.revision, args.node_ids,
        node => repeatableNode(node, plan) && node.retrySource !== sourceId, sourceId, baselines);
    } catch (error) { owner.status = status; throw error; }
    routing?.reflectPlan(owner, next);
    return planAdmissionView(next);
  }

  function decide(owner, body) {
    if (body.action === 'retire' && owner.lastTeamPlan?.id === body.planId &&
        owner.lastTeamPlan?.revision === body.revision && !owner.orchestrationPlan) {
      return { state: 'retired', receipt: owner.lastTeamPlan, duplicate: true };
    }
    const current = () => {
      const offer = projection(owner);
      if (offer.planId !== body.planId || offer.revision !== body.revision || body.turn !== offer.turn) {
        fail(409, 'План или ход изменился. Обновите список.');
      }
      return offer;
    };
    const before = current();
    const plan = scheduler.ownerPlan(owner.id);
    if (body.action === 'retire') {
      if (!before.canRetire) fail(409, before.reason || 'Сначала завершите действующие попытки и сверьте неизвестные результаты.');
      return retire(owner, plan);
    }
    if (body.action !== 'retry' || !body.nodeIds?.length) fail(400, 'Выберите шаги для повтора.');
    const allowed = offer => body.nodeIds.every(id => offer.retryable.includes(id));
    if (!allowed(before)) fail(409, before.reason || 'Выбранный шаг больше не доступен для повтора.');
    return retry(owner, plan, { revision: body.revision, node_ids: body.nodeIds },
      'manual-' + plan.id + '-' + plan.revision, () => allowed(current()), true);
  }
  return { projection, decide, retry, ordinaryTeam };
}
