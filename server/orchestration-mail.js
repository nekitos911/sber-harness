import { samePath } from './workspace-paths.js';
import { teamRole } from './orchestration-plan.js';
import { matchesPlanAttempt } from './plan-chat.js';
import { redactHistory } from './acp-recovery.js';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { overlaps, portableKey } from './write-scope.js';
import * as git from './git.js';
import { newId } from './sessions.js';
import { restrictedMcp } from './launchers.js';
import { nativeWork } from './native-workflow.js';
import { gitIdentity } from './work-routing.js';
import { fail, truncateBytes, obj, str, strArr, treeOf } from './orchestration-common.js';
import { sharesActivity, workerActivity } from './orchestration-activity.js';

// Project only the reservation held by this exact assignment. A background reservation can outlive a turn.
export function teamClaimEvidence(claim, session, plan, node) {
  if (!claim?.tree || !Array.isArray(claim.paths) || !node || claim.planId !== plan.id || claim.nodeId !== node.id ||
      claim.attemptId !== node.attemptId || claim.workspaceId !== session.workspaceId ||
      !samePath(claim.tree, session.worktreePath || session.cwd)) return null;
  return { paths: claim.paths.slice(0, 8), total: claim.paths.length, base: claim.base ?? null, targets: claim.targets?.slice(0, 8) ?? null };
}

export function teamIntegrationEvidence(node) {
  const evidence = node.integration?.outcome;
  if (!evidence) return null;
  const kinds = ['merged', 'identical_edits', 'text_conflict', 'checks_failed', 'requirement_conflict'];
  return { nodeId: node.id, workspaceId: node.workspaceId, revision: node.attemptRevision, state: node.state,
    kind: kinds.includes(evidence.kind) ? evidence.kind : 'unknown', accepted: node.state === 'accepted' && !!node.evidence,
    base: evidence.base ?? null, head: evidence.head ?? null, paths: evidence.paths?.slice(0, 12) ?? [],
    conflicts: evidence.conflicts?.slice(0, 12) ?? [], identicalPaths: evidence.identicalPaths?.slice(0, 12) ?? [],
    contributors: (evidence.contributors ?? []).slice(0, 8).map(({ nodeId, head, snapshot }) => ({ nodeId, head, snapshot })),
    hunks: (evidence.hunks ?? []).slice(0, 8).map(({ nodeId, path, ranges }) => ({
      nodeId, path, ranges: (ranges ?? []).slice(0, 4).map(({ start, count }) => ({ start, count })) })),
    hunksTruncated: !!evidence.hunksTruncated || (evidence.hunks?.length ?? 0) > 8 || !!evidence.hunks?.some(h => h.ranges?.length > 4),
    failedCheck: evidence.failedCheck ? { head: evidence.failedCheck.head, commandDigest: evidence.failedCheck.commandDigest,
      code: evidence.failedCheck.code, state: evidence.failedCheck.state } : null,
    assertions: (evidence.assertions ?? []).slice(0, 8).map(({ nodeId, requirementId }) => ({ nodeId, requirementId })) };
}

/** What reaches the caller's context of a helper's report: ~4000 characters; the rest stays in the helper's chat. */
const RESULT_MAX = 4000;
export const clipResult = (text, sid) => (String(text ?? '').length > RESULT_MAX ? `${String(text).slice(0, RESULT_MAX)}\n… (обрезано: полный отчёт — worker_inspect ${sid} или чат субагента)` : String(text ?? ''));

export const mailId = (...parts) => 'agent-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 40);
const mailSubtypes = ['info', 'dependency_result', 'blocking_finding', 'requirements_clarification', 'proposed_change', 'critical_error',
  'read_request', 'contract_proposal', 'contract_confirmation'];
const unavailableChat = target => !target || target.kind !== 'chat' || target.virtual || target.archived ||
  target.continuedTo || target.continuityRootId;
export const mailClosed = target => unavailableChat(target) || target.stopping || target.status === 'stopped';
const idleRecipient = s => !mailClosed(s) && s.status !== 'running' && !s.bgShells?.length && !s.waitingFor && !s.pendingQuestion &&
  !(s.queue?.length ?? s.queued) && !s.acpRecovery && !s.interrupted && !s.startBlocked;

export function createAgentMail({
    config, store, tasks, sessions, scheduler, native, gitCfg, findWs, writeClaims,
    notify, openWorkConflict, freshMcpAttempt, releaseCall, descendants, settlePlan,
}) {
  const db = store.db;
  const recentMail = new Map();
  const replyTimers = new Map();

  function mailConflict(reason, hint) {
    throw Object.assign(new Error(hint), { status: 409, details: {
      code: 'STATE_CONFLICT', tool: 'send_message', execution: 'not_executed', reason, retry: 'no', hint,
    } });
  }

  function pendingQuestion(wait) {
    return { requestId: wait.requestId, state: 'awaiting_reply', deadlineAt: wait.deadlineAt,
      next: 'Вопрос уже передан Harness. Не повторяй его и не опрашивай коллегу. Если независимых дел нет, закончи ход без worker_done. Ответ продолжит эту попытку.' };
  }

  function peerWait(s) {
    const wait = s?.peerWait;
    if (!wait || s.plan?.attemptId !== wait.attemptId || s.report || mailClosed(s)) return;
    const member = teamMembership(s);
    if (member?.node?.state !== 'running' || member.node.unknown || member.node.recovery ||
        member.node.attemptRevision !== wait.revision || member.plan.id !== wait.planId) return;
    return wait;
  }

  function clearReplyTimer(id) {
    clearTimeout(replyTimers.get(id));
    replyTimers.delete(id);
  }

  function replyBlocker(wait) {
    if (Date.now() >= wait.deadlineAt) return 'За пять минут не получен ответ коллеги. Сверьте переписку команды.';
    const peer = db.orchestrationPlans[wait.planId]?.nodes.find(n => n.sessionId === wait.peerId);
    if (!peer || peer.attemptId !== wait.peerAttemptId || ['blocked', 'failed', 'cancelled', 'accepted'].includes(peer.state)) {
      return 'Коллега завершил работу без ответа. Сверьте переписку команды.';
    }
  }

  // Keep the assignment addressable between turns without keeping a process alive.
  function parkForReply(s) {
    const wait = peerWait(s);
    // turnEnded can run after the final response but before the process exits.
    if (!wait || !idleRecipient(s) || s.status !== 'idle' || s.inFlight) return false;
    clearReplyTimer(s.id);
    const timer = setTimeout(() => {
      replyTimers.delete(s.id);
      if (sessions.find(s.id) !== s || !idleRecipient(s) || s.status !== 'idle' || s.inFlight ||
          sessions.isRunning(s.id) || s.peerWait !== wait || !peerWait(s)) return;
      const reason = replyBlocker(wait);
      if (reason) settlePlan(s, 'blocked', null, reason);
      else parkForReply(s);
    }, replyBlocker(wait) ? 0 : Math.max(0, wait.deadlineAt - Date.now()));
    timer.unref();
    replyTimers.set(s.id, timer);
    return true;
  }

  function clearPeerWait(s) {
    clearReplyTimer(s.id);
    delete s.peerWait;
  }

  function countMail(sender) {
    const now = Date.now();
    for (const [id, value] of recentMail) if (value.until <= now) recentMail.delete(id);
    const slot = recentMail.get(sender) ?? { count: 0, until: now + 60000 };
    if (slot.count >= 30) fail(429, 'Слишком много сообщений от этой сессии за минуту');
    slot.count++;
    recentMail.set(sender, slot);
  }

  function mailMetadata(sender, kind, subtype, extra = {}) {
    const plan = sender.plan && scheduler.get(sender.plan.planId, sender.plan.nodeId);
    const revision = plan?.node.sessionId === sender.id && plan.node.attemptId === sender.plan.attemptId
      ? plan.node.attemptRevision : nativeWork(sender) ? native.state(sender).revision : scheduler.ownerPlan(sender.id)?.revision ?? null;
    return { kind, subtype, priority: subtype === 'info' || subtype === 'ordinary_report' || subtype === 'optional_question' ? 'normal' : 'important',
      senderSessionId: sender.id, senderRole: sender.role, taskId: sender.taskId ?? null, revision, ...extra };
  }

  const blindRoundOpen = (session) => session?.blindReview && tasks.find(session.taskId)?.review?.state === 'reviewing';

  function teamMembership(session) {
    if (!session || session.blindReview || session.role === 'reviewer' || session.workflowVerifier || session.sddParticipant) return null;
    if (!session.plan) {
      const plan = db.orchestrationPlans?.[session.orchestrationPlan?.id];
      return plan?.owner === session.id ? { plan, node: null } : null;
    }
    const entry = scheduler.get(session.plan.planId, session.plan.nodeId);
    if (!entry || entry.plan.owner !== session.parentId || !matchesPlanAttempt(session, entry.node)) return null;
    return entry;
  }

  const acceptedPlan = membership => !!membership?.node &&
    membership.plan.nodes.every(n => n.state === 'accepted' && !n.unknown && !n.recovery);

  function canConverse(session, membership, manual = false) {
    return !(manual ? unavailableChat(session) : mailClosed(session)) && !session.interrupted && !session.acpRecovery &&
      !session.startBlocked && !session.independentReview && !session.workflowVerifier &&
      (manual ? !session.reconciliation && session.workerLiveness?.state !== 'unverifiable' : acceptedPlan(membership));
  }

  function canReceiveMessage(session, membership) {
    return !!membership && (teamMayMessage(session, membership) || canConverse(session, membership));
  }

  function conversationOpen(session, membership = teamMembership(session)) {
    return !!session?.planConversation && !!membership?.node && membership.plan.revision === session.planConversation.revision &&
      membership.node.attemptId === session.planConversation.attemptId && acceptedPlan(membership);
  }

  function deliverConversation(session, membership, deliver, { manual = false } = {}) {
    if (!canConverse(session, membership, manual)) fail(409, 'Чат исполнителя недоступен. Проверьте состояние попытки');
    if (conversationOpen(session, membership)) return deliver();
    sessions.closePlanReplies(session);
    // After the result, startTurn holds new mail until the previous process exits.
    if (session.queue.some(item => !item.planConversation) || !manual && sessions.isRunning(session.id) && !session.turnClosing) {
      fail(409, 'Дождитесь завершения предыдущего хода');
    }
    // Only the original, fully accepted team may exchange mail. A human
    // can still address a historical chat without opening that channel.
    if (manual && !acceptedPlan(membership)) return deliver();
    const previous = session.planConversation;
    try {
      session.planConversation = { revision: membership.plan.revision, attemptId: membership.node.attemptId,
        firstTurn: session.turnCount + 1 };
      return deliver();
    } catch (error) {
      session.planConversation = previous;
      throw error;
    }
  }

  function teamMayMessage(session, membership) {
    if (conversationOpen(session, membership) && !mailClosed(session) && !session.interrupted &&
        !session.acpRecovery && !session.startBlocked) return true;
    return !mailClosed(session) && !session.report && !session.acpRecovery && session.interrupted?.reason !== 'unknown_result' &&
      (!membership.node || !membership.node.unknown && ['running', 'verifying'].includes(membership.node.state));
  }

  function workerMcpScope(owner, worker, revision) {
    if (!worker || mailClosed(worker) || worker.report || worker.acpRecovery || worker.interrupted ||
        restrictedMcp(worker, config.agents[worker.agent])) fail(403, 'Исполнитель вне текущего назначения');
    const member = teamMembership(worker);
    const lead = teamMembership(owner);
    if (owner !== worker && (!member?.node || !lead || lead.node || lead.plan !== member.plan || worker.parentId !== owner?.id ||
        !teamMayMessage(owner, lead))) fail(403, 'Исполнитель вне текущего назначения');
    if (worker.plan && !member || member && !teamMayMessage(worker, member)) fail(403, 'Попытка исполнителя больше не действует');
    if (member?.plan.revision !== revision) fail(409, 'Обновите ревизию плана');
    return member?.node?.attemptId ?? worker.mcpAttemptId ?? worker.id;
  }
  sessions.hooks.workerMcpCurrent = (worker, request) => {
    const owner = sessions.find(request.owner);
    return workerMcpScope(owner, worker, request.revision) === request.attempt &&
      teamMembership(worker)?.plan.id === request.planId && worker.cwd === request.cwd && sessions.autonomy(owner) !== 'consult' &&
      (request.expectedRevision == null || request.expectedRevision === (worker.mcpAssignmentRevision ?? 0));
  };

  const integrationParty = (member, integration) => !member || member === integration ||
    integration.dependencies.includes(member.id) || member.dependencies.includes(integration.id);

  function deliverIntegrationNotices(plan, selected = null) {
    for (const integration of plan.nodes) {
      if (!integration.integration?.outcome || integration.attemptRevision !== plan.revision) continue;
      const evidence = teamIntegrationEvidence(integration);
      if (evidence.kind === 'unknown' || ['merged', 'identical_edits'].includes(evidence.kind) && !evidence.accepted) continue;
      const { state: _state, ...fact } = evidence;
      const targets = selected ? [selected.id] : [plan.owner, ...plan.nodes.filter(n => n.sessionId && integrationParty(n, integration)).map(n => n.sessionId)];
      const text = JSON.stringify({ subtype: 'integration_result', planId: plan.id, revision: plan.revision, evidence });
      for (const id of targets) {
        const target = sessions.find(id);
        const entry = teamMembership(target);
        if (entry?.plan !== plan || !teamMayMessage(target, entry) || !integrationParty(entry.node, integration)) continue;
        // The repair assignment already carries the conflict. A self-notice at attach would start a turn before the assignment.
        if (entry.node === integration && !evidence.accepted) continue;
        const receipt = mailId('integration_result', plan.id, plan.revision, fact, id);
        if (sessions.readDelivery(id, receipt)) continue;
        try { sessions.deliver(id, { from: 'harness', text, deliveryMode: 'queue', internalDeliveryId: receipt }); }
        catch (error) { sessions.note(id, 'Результат интеграции доступен в inspect_context.team.integrations. ' + error.message); }
      }
    }
  }

  function planTeam(caller, { scope, session_id, offset = 0 } = {}) {
    const membership = teamMembership(caller);
    if (!membership || !teamMayMessage(caller, membership)) return null;
    const { plan } = membership;
    if (!Number.isSafeInteger(offset) || offset < 0) fail(400, 'Неверное смещение');
    const contracts = (plan.contracts ?? []).filter(f => f.revision === plan.revision &&
      (!membership.node || f.proposer === caller.id || f.confirmedAt && [...f.producerIds, ...f.consumerIds].includes(membership.node.id)));
    const integratedWith = new Set(membership.node ? plan.nodes.filter(n => n.kind === 'integration' &&
      n.dependencies.includes(membership.node.id)).flatMap(n => n.dependencies) : []);
    const linked = (node) => !membership.node || !node || membership.node === node ||
      integratedWith.has(node.id) || node.dependencies.includes(membership.node.id) || membership.node.dependencies.includes(node.id) ||
      contracts.some(f => [...f.producerIds, ...f.consumerIds].includes(node.id));
    const nodes = scope === 'related' ? plan.nodes.filter(linked) : plan.nodes;
    const paths = values => values ? { paths: values.slice(0, 8), total: values.length } : null;
    const unassigned = session_id ? [] : nodes.filter(n => !n.sessionId && ['pending', 'dispatching'].includes(n.state));
    const visible = [];
    for (const id of [plan.owner, ...nodes.map(n => n.sessionId)]) {
      if (!id || session_id && id !== session_id) continue;
      const session = sessions.find(id);
      const entry = teamMembership(session);
      if (entry?.plan === plan && !session.virtual && !session.continuedTo && !session.continuityRootId) visible.push({ session, entry });
      if (visible.length > offset + 12) break;
    }
    const members = visible.slice(offset, offset + 12).map(({ session, entry }) => {
      const { node } = entry;
      const canMessage = caller.id !== session.id && canReceiveMessage(session, entry);
      const task = session.taskId && tasks.find(session.taskId);
      return { sessionId: session.id, role: session.role, model: session.cliModel ?? null,
        ...(node ? teamRole(node) : { teamRole: 'coordinator', teamRoleLabel: 'Координатор' }),
        nodeId: node?.id ?? null, attemptId: node?.attemptId ?? null, taskId: session.taskId ?? null,
        goal: node ? truncateBytes(redactHistory(node.goal), 320) : null, dependencies: node?.dependencies.slice(0, 24) ?? [],
        attemptRevision: node?.attemptRevision ?? null, planned: paths(node?.writePaths),
        ...(session.id === caller.id || !membership.node ? { mcpAssignmentRevision: session.mcpAssignmentRevision ?? 0,
          mcpAssignmentState: session.workerMcpRequest ? 'pending' : session.workerMcpResult?.state ?? null } : {}),
        granted: teamClaimEvidence(db.writeClaims?.[session.id], session, plan, node),
        base: node?.writerBase ?? null, targets: task?.targets?.slice(0, 8) ?? null,
        explicitTargets: task?.targets?.length ? !task.targetsAuto : null,
        integrationNodes: node ? plan.nodes.filter(n => n.kind === 'integration' && n.dependencies.includes(node.id)).slice(0, 12).map(n => n.id) : [],
        accepted: node?.state === 'accepted' ? { revision: node.attemptRevision, attemptId: node.attemptId,
          snapshots: (node.evidence?.candidates ?? []).slice(0, 4).map(({ head, fingerprint }) => ({ head, fingerprint })) } : null,
        workspaceId: session.workspaceId, branch: session.branch, worktree: session.worktreePath ?? session.cwd,
        state: node?.state ?? session.status, status: session.status, waitingFor: session.waitingFor ?? null,
        queued: session.queue?.length ?? session.queued ?? 0, canMessage,
        ...(!canMessage && caller.id !== session.id ? { reason: 'Попытка не принимает сообщения' } : {}),
        ...(node?.state === 'accepted' && node.evidence?.summary ? { result: truncateBytes(redactHistory(node.evidence.summary), 900) } : {}) };
    });
    return { planId: plan.id, revision: plan.revision, observedAt: Date.now(), members, contracts,
      integrations: plan.nodes.filter(n => n.integration?.outcome && integrationParty(membership.node, n))
        .slice(0, 8).map(teamIntegrationEvidence),
      pending: unassigned.slice(offset, offset + 12).map(n => ({ nodeId: n.id, workspaceId: n.workspaceId,
        ...(n.state === 'dispatching' && { starting: true }),
        ...teamRole(n), access: n.access, planned: paths(n.writePaths), dependencies: n.dependencies.slice(0, 24) })),
      nextOffset: offset + 12 < Math.max(visible.length, unassigned.length) ? offset + 12 : null };
  }

  async function scopedPeers(caller, args) {
    const team = planTeam(caller, args);
    if (!team || args.session_id && !team.members.length) fail(403, 'Адресат вне области команды');
    if (sharesActivity(caller)) for (const member of team.members) {
      const peer = sessions.find(member.sessionId);
      if (sharesActivity(peer) && !peer.archived) Object.assign(member, workerActivity(peer, store));
    }
    if (args.session_id) {
      const peer = team.members[0];
      peer.git = null;
      try {
        const [own, actual, registered] = await Promise.all([gitIdentity(treeOf(caller)).catch(() => null),
          gitIdentity(peer.worktree), gitIdentity(findWs(peer.workspaceId)?.path)]);
        if (actual.repo === registered.repo && samePath(actual.tree, fs.realpathSync(peer.worktree))) {
          const [status, head] = await Promise.all([git.status(actual.tree, gitCfg().excludeFromCommit),
            git.git(actual.tree, ['rev-parse', '--verify', 'HEAD'])]);
          const changed = status.files.filter(f => !f.service);
          const ownTask = caller.taskId && tasks.find(caller.taskId);
          const peerTask = peer.taskId && tasks.find(peer.taskId);
          const targetRelation = own && own.repo !== actual.repo ? 'different_repository' :
            !own || !ownTask?.targets?.length || !peerTask?.targets?.length ? 'unknown' :
            ownTask.targets.some(t => peerTask.targets.includes(t)) ? 'common_target' :
            !ownTask.targetsAuto && !peerTask.targetsAuto ? 'independent_targets' : 'unknown';
          const commonIntegration = teamMembership(caller)?.plan.nodes.filter(n => n.kind === 'integration' &&
            n.dependencies.includes(caller.plan?.nodeId) && n.dependencies.includes(peer.nodeId)).slice(0, 12)
            .map(n => ({ nodeId: n.id, state: n.state, accepted: n.state === 'accepted' && !!n.evidence })) ?? [];
          peer.git = { head: head.stdout.trim(), branch: status.branch, observedAt: Date.now(),
            targetRelation, commonIntegration,
            sameRepository: own ? actual.repo === own.repo : null, sameWorktree: own ? actual.tree === own.tree : null,
            changes: changed.slice(0, 24).map(({ path, x, y }) => ({ path, x, y })), total: changed.length,
            committed: null };
          if (peer.base) {
            const diff = await git.git(actual.tree, ['diff', '--name-only', '-z', '--no-renames', peer.base, peer.git.head, '--']);
            const paths = diff.stdout.split('\0').filter(p => p && !git.isService(p, gitCfg().excludeFromCommit));
            peer.git.committed = { from: peer.base, to: peer.git.head, paths: paths.slice(0, 24), total: paths.length };
          }
        }
      } catch { /* Missing or inaccessible Git evidence stays unknown. */ }
      if (teamMembership(caller)?.plan.revision !== team.revision ||
          !planTeam(caller, args)?.members.some(m => m.sessionId === peer.sessionId && m.attemptId === peer.attemptId)) fail(409, 'Обновите состав команды');
    }
    return team;
  }

  function relatedMail(sender, target) {
    const sourceTeam = teamMembership(sender);
    const targetTeam = teamMembership(target);
    if (sourceTeam || targetTeam || sender?.plan || target?.plan) {
      return !!(sourceTeam && targetTeam && sourceTeam.plan === targetTeam.plan);
    }
    return !!(sender && target && (sender.parentId === target.id || target.parentId === sender.id ||
      sender.taskId && sender.taskId === target.taskId));
  }

  // Only for ordinary addressed mail. A matching folder, branch or task ID is
  // never enough. Both parent chains must end at the same live chat.
  function branchContacts(sender) {
    const byId = new Map(db.sessions.map(s => [s.id, s]));
    const owners = new Set(Object.values(db.orchestrationPlans ?? {}).map(plan => plan.owner));
    const scopes = new Map();
    function scope(s) {
      const path = [];
      // Memoize only during this call. A cycle or missing ancestor leaves the path closed.
      while (s && !scopes.has(s)) {
        scopes.set(s, null);
        if (mailClosed(s) || !sharesActivity(s) || s.system || s.origin || s.independentReview ||
            s.workflow?.intent === 'draft-sdd' || s.workRoute?.planId ||
            s.plan || s.orchestrationPlan || owners.has(s.id) || s.report || s.interrupted || s.acpRecovery ||
            s.startBlocked || !['idle', 'running'].includes(s.status) ||
            s.workRoute?.state && s.workRoute.state !== 'ready') return null;
        if (!s.parentId) {
          scopes.set(s, { root: s, taskId: s.taskId ?? s.workRoute?.taskId ?? null });
          break;
        }
        path.push(s);
        s = byId.get(s.parentId);
      }
      let work = scopes.get(s);
      if (!work) return null;
      for (const child of path.reverse()) {
        if (child.taskId && work.taskId && child.taskId !== work.taskId) return null;
        if (child.taskId && !work.taskId) work = { root: work.root, taskId: child.taskId };
        scopes.set(child, work);
      }
      return work;
    }
    const from = scope(sender);
    return target => {
      if (!from || !target || target === sender) return false;
      const to = scope(target);
      return to?.root === from.root && to.taskId === from.taskId;
    };
  }

  // Direct supervision (including independent reports and retasking) has
  // separate permissions, but still requires a rooted, acyclic lineage.
  function directLink(child, parent) {
    const seen = new Set([child.id]);
    while (parent && !seen.has(parent.id)) {
      if (!parent.parentId) return true;
      seen.add(parent.id);
      parent = sessions.find(parent.parentId);
    }
    return false;
  }

  function mayAddress(sender, target, subtype = 'info') {
    if (!target) return false;
    if (sender.plan || target.plan || teamMembership(sender) || teamMembership(target)) return relatedMail(sender, target);
    if (sender.parentId === target.id) return directLink(sender, target);
    if (sender.role === 'reviewer' || sender.independentReview) return false;
    if (target.parentId === sender.id && !sender.readOnly) return directLink(target, sender);
    if (sender.readOnly && subtype !== 'info') return false;
    if (!branchContacts(sender)(target)) return false;
    // Only info can use a new edge. Typed mail still needs its previous route
    // and the independent relatedMail check in send().
    return subtype === 'info' || sender.parentId === target.parentId || descendants(sender).includes(target);
  }

  function mailContacts(caller, offset = 0) {
    if (!Number.isSafeInteger(offset) || offset < 0) fail(400, 'Неверное смещение');
    const team = planTeam(caller, { offset });
    if (team) {
      const active = teamMembership(caller)?.node?.state === 'running';
      const starting = team.pending.filter(n => n.starting).map(n => n.nodeId);
      const contacts = team.members.filter(m => m.canMessage).map(({ sessionId, role, status, nodeId, teamRole, state }) =>
        ({ sessionId, role, status, nodeId, teamRole, ...(caller.plan && { canAskPeer: active && !!nodeId && state === 'running' }) }));
      return { contacts, nextOffset: team.nextOffset, ...(starting.length && { starting }) };
    }
    const eligible = branchContacts(caller);
    const contacts = [];
    let skipped = 0;
    for (const target of db.sessions) {
      if (!eligible(target) || skipped++ < offset) continue;
      if (contacts.length === 12) return { contacts, nextOffset: offset + contacts.length };
      contacts.push({ sessionId: target.id, role: target.role, status: target.status });
    }
    return { contacts, nextOffset: null };
  }

  function queueAgentMail(target, sender, text, metadata, id, fields = {}) {
    return sessions.deliver(target.id, { from: sender?.id ?? 'user', text, agentMessage: metadata,
      internalDeliveryId: id, ...fields });
  }

  function notifyClaimOverlap(sender, entry, claim, warning) {
    const peer = sessions.find(warning.owner);
    const peerEntry = teamMembership(peer);
    const other = writeClaims[warning.owner];
    if (!entry || teamMembership(sender)?.plan !== entry.plan || !peerEntry || entry.plan !== peerEntry.plan || entry.plan.settledAt ||
        !teamMayMessage(sender, entry) || !teamMayMessage(peer, peerEntry) ||
        !teamClaimEvidence(other, peer, entry.plan, peerEntry.node)) return;
    const { plan } = entry;
    const participants = [claim, other].sort((a, b) => a.nodeId.localeCompare(b.nodeId));
    const pair = participants.map(c => [c.nodeId, c.attemptId, c.targets.map(t => t.normalize('NFC').toLowerCase()).sort()]);
    const file = portableKey(warning.file);
    for (const p of other.paths) {
      const reserved = portableKey(p);
      if (!overlaps(reserved, file)) continue;
      const overlap = reserved.length > file.length ? p : warning.file;
      const id = mailId('path_overlap', plan.id, plan.revision, pair, portableKey(overlap), warning.relation);
      const text = JSON.stringify({ kind: 'path_overlap', relation: warning.relation, file: overlap,
        nodes: participants.map(({ nodeId, targets }) => ({ nodeId, targets: warning.relation === 'unknown' ? null : targets.slice(0, 4) })), revision: plan.revision });
      for (const target of [peer, sessions.find(plan.owner)]) {
        const member = teamMembership(target);
        if (member?.plan !== plan || !teamMayMessage(target, member) || ['done', 'failed', 'error'].includes(target.status)) continue;
        // The claimant sees the warning in its response. A reverse retry already has the peer's receipt.
        if (sessions.readDelivery(target.id, id) || target === peer && sessions.readDelivery(sender.id, id)) continue;
        const metadata = mailMetadata(sender, 'message', 'path_overlap', { priority: 'normal', planRevision: plan.revision });
        try { queueAgentMail(target, sender, text, metadata, id); }
        catch { warning.noticePending = true; } // The reservation is committed. A retry reconciles missing receipts.
      }
    }
  }

  function deliverContract(plan, target, sender, subtype, fact) {
    const id = mailId(plan.id, plan.revision, fact.id, subtype, target.id);
    const previous = sessions.readDelivery(target.id, id);
    if (previous) return { target: target.id, receipt: previous.receipt };
    const meta = mailMetadata(sender, 'message', subtype, { planRevision: plan.revision });
    const result = queueAgentMail(target, sender, JSON.stringify(fact), meta, id);
    return { target: target.id, receipt: result.receipt };
  }

  function deliverAddressedContracts(target) {
    const member = teamMembership(target);
    if (!member || !teamMayMessage(target, member)) return;
    const { plan, node } = member;
    deliverIntegrationNotices(plan, target);
    for (const fact of plan.contracts ?? []) {
      if (fact.revision !== plan.revision) continue;
      const addressed = node ? fact.confirmedAt && [...fact.producerIds, ...fact.consumerIds].includes(node.id) : !fact.confirmedAt;
      if (!addressed) continue;
      const sender = sessions.find(node ? plan.owner : fact.proposer);
      if (teamMembership(sender)?.plan !== plan) continue;
      deliverContract(plan, target, sender, node ? 'contract_confirmation' : 'contract_proposal', fact);
    }
  }

  function contractMail(a, caller, member) {
    if (!member || !teamMayMessage(caller, member)) fail(403, 'Нужна действующая попытка в плане');
    const { plan, node } = member;
    if (a.plan_revision !== plan.revision) fail(409, 'Нужна текущая ревизия плана');
    const facts = (plan.contracts ?? []).filter(f => f.revision === plan.revision);
    const persist = rows => {
      const before = plan.contracts;
      plan.contracts = [...(before ?? []).filter(f => f.revision !== plan.revision), ...rows];
      try { store.commitDb(); } catch { plan.contracts = before; fail(503, 'Не удалось сохранить решение'); }
    };
    if (a.subtype === 'contract_proposal') {
      if (!node || !['parent', plan.owner].includes(a.to)) fail(403, 'Предложение направляется координатору');
      const owner = sessions.find(plan.owner);
      if (!teamMayMessage(owner, { plan, node: null })) fail(409, 'Координатор недоступен');
      const parties = values => {
        if (!Array.isArray(values) || !values.length || values.length > 8 || values.some(id => !plan.nodes.some(n => n.id === id && !n.kind))) {
          fail(400, 'Нужны ID затронутых узлов этого плана');
        }
        return [...new Set(values)].sort();
      };
      const producerIds = parties(a.producer_ids), consumerIds = parties(a.consumer_ids);
      if (![...producerIds, ...consumerIds].includes(node.id)) fail(403, 'Отправитель должен участвовать в контракте');
      if (!a.issue_kind || !a.evidence?.trim() || Buffer.byteLength(a.evidence) > 800 || Buffer.byteLength(a.body) > 800) fail(400, 'Укажите вид вопроса, решение и свидетельство до 800 байт каждое');
      const proposal = { revision: plan.revision, proposer: caller.id, attemptId: node.attemptId, issueKind: a.issue_kind,
        body: redactHistory(a.body.trim()), evidence: redactHistory(a.evidence.trim()), producerIds, consumerIds };
      const id = mailId(plan.id, proposal);
      let fact = facts.find(f => f.id === id);
      if (!fact) {
        if (facts.length >= 16) fail(409, 'В ревизии уже 16 предложений');
        countMail(caller.id);
        fact = { id, ...proposal, observedAt: Date.now() };
        persist([...facts, fact]);
      }
      return { accepted: true, proposalId: id, ...deliverContract(plan, owner, caller, a.subtype, fact) };
    }
    if (node || caller.id !== plan.owner || a.to !== 'affected') fail(403, 'Решение подтверждает координатор для затронутых узлов');
    if (Buffer.byteLength(a.body) > 800 || a.evidence != null || a.issue_kind != null || a.producer_ids || a.consumer_ids) {
      fail(400, 'Подтверждение содержит ID исходного предложения и решение до 800 байт');
    }
    let fact = facts.find(f => f.id === a.proposal_id);
    if (!fact) fail(409, 'Предложение отсутствует в текущей ревизии');
    if (!fact.confirmedAt) {
      const origin = teamMembership(sessions.find(fact.proposer));
      if (origin?.plan !== plan || origin.node?.attemptId !== fact.attemptId) fail(409, 'Попытка автора изменилась');
      countMail(caller.id);
      fact = { ...fact, confirmedBy: caller.id, confirmedAt: Date.now(), confirmation: redactHistory(a.body) };
      persist(facts.map(f => f.id === fact.id ? fact : f));
    } else if (fact.confirmation !== redactHistory(a.body)) fail(409, 'Предложение уже подтверждено с другим решением');
    const targets = [];
    for (const id of new Set([...fact.producerIds, ...fact.consumerIds])) {
      const target = sessions.find(plan.nodes.find(n => n.id === id)?.sessionId);
      const entry = teamMembership(target);
      if (entry?.plan === plan && teamMayMessage(target, entry)) targets.push(deliverContract(plan, target, caller, a.subtype, fact));
    }
    return { accepted: true, proposalId: fact.id, targets };
  }

  function reportMail(sender, target, text, { subtype = 'ordinary_report', event = 'report', status, report = true, deliveryId, routeKey } = {}) {
    if (!target || target.kind !== 'chat' || target.virtual || target.continuedTo || target.continuityRootId ||
        blindRoundOpen(sender) || target.blindReview) return;
    if (!report && (mailClosed(target) || target.report)) return;
    const kind = report ? 'report' : 'escalation';
    const id = deliveryId ?? mailId(sender.id, sender.turnCount, event, target.id);
    try {
      return queueAgentMail(target, sender, clipResult(text, sender.id), mailMetadata(sender, kind, subtype, status ? { status } : {}), id, { report, routeKey });
    } catch (error) {
      sessions.note(sender.id, `Сообщение координатору не принято. Результат сохранён: ${error.message}`);
    }
  }

  function reportScope(sender, target) {
    const stamp = (s) => [s.id, s.parentId, s.role, s.taskId, s.workspaceId, s.cwd, s.worktreePath, s.branch,
      s.taskId && tasks.find(s.taskId)?.assigneeSessionId, s.workRoute?.id, s.workRoute?.revision,
      s.plan?.attemptId, s.plan?.revision, scheduler.ownerPlan(s.id)?.revision,
      nativeWork(s) ? native.state(s).revision : null];
    return mailId(stamp(sender), stamp(target));
  }

  // Stop can settle without turnEnded (queued execution, idle chat or unanswered question).
  // Persist the original recipient with the stop, never infer a new owner during replay.
  const pendingStops = db.pendingWorkerStops ||= {};
  const stopId = worker => mailId('worker_stopped', worker.id, worker.turnCount ?? 0, worker.plan?.attemptId);
  let stopRetry;

  function stopOwner(worker) {
    if (!sharesActivity(worker) || worker.role !== 'worker' || !worker.parentId) return null;
    const owner = sessions.find(worker.parentId);
    if (!sharesActivity(owner) || owner.id === worker.id) return null;
    if (worker.plan) {
      const membership = teamMembership(worker);
      if (!membership || teamMembership(owner)?.plan !== membership.plan) return null;
    }
    return owner;
  }

  function requested(worker, { shutdown = false } = {}) {
    if (shutdown || worker.report || worker.archived) return;
    const owner = stopOwner(worker);
    if (!owner) return;
    const id = stopId(worker);
    pendingStops[id] ??= { sender: worker.id, target: owner.id, scope: reportScope(worker, owner) };
    store.save();
  }

  function deliverStop(id, event) {
    const worker = sessions.find(event.sender);
    const owner = stopOwner(worker);
    if (owner && owner.id === event.target && event.scope === reportScope(worker, owner)) {
      if (!event.confirmed && stopId(worker) === id && worker.status === 'stopped' && !worker.stopping) {
        event.confirmed = true;
      }
      if (event.confirmed) {
        try {
          if (!sessions.readDelivery(owner.id, id)) {
            const metadata = mailMetadata(worker, 'report', 'worker_stopped', { status: 'stopped' });
            const text = worker.independentReview && owner.changeReview?.reviewerId === worker.id
              ? `Независимое ревью ${worker.id} остановлено, вердикт не получен. В очереди: ${worker.queue?.length ?? 0}. Самопроверка автора не заменяет отчёт ревьюера.`
              : `Исполнитель ${worker.id} остановлен. Состояние фоновых команд проверь через worker_inspect.`;
            const result = queueAgentMail(owner, worker, text,
              metadata, id, { report: true });
            if (!result?.receipt && !result?.recorded) throw new Error('Нет квитанции остановки');
          }
        } catch {
          // A lost response can follow a committed delivery. Retry the same receipt only.
          store.save();
          stopRetry ??= setTimeout(() => {
            stopRetry = null;
            resume();
          }, 5000).unref();
          return;
        }
      } else if (worker.stopping || worker.status === 'running') return;
    }
    delete pendingStops[id];
    store.save();
  }

  function resume() {
    for (const [id, event] of Object.entries(pendingStops)) deliverStop(id, event);
  }

  const workerStops = {
    requested, resume,
    confirm(worker) {
      const id = stopId(worker);
      const event = pendingStops[id];
      if (event) {
        event.confirmed = true;
        deliverStop(id, event);
      }
    },
    close() { clearTimeout(stopRetry); },
  };

  function saveRunReport(s, result, askedParent = s.askedParent) {
    const target = askedParent && s.parentId && sessions.find(s.parentId);
    const at = Date.now();
    const turn = s.turnCount;
    const handoff = target && { target: target.id, scope: reportScope(s, target),
      ...(s.independentReview && target.changeReview?.reviewerId === s.id && { reviewTurn: target.changeReview.turn }),
      id: mailId(s.id, target.id, 'helper-report', turn, at) };
    const previous = { report: s.report, askedParent: s.askedParent };
    sessions.update(s.id, { report: { ...result, turn, at, ...(handoff ? { handoff } : {}) }, askedParent });
    try { store.commitDb(); }
    catch {
      sessions.update(s.id, previous);
      fail(503, 'Не удалось сохранить итог исполнителя');
    }
  }

  /** Queue a saved result after the original wait was released. The queue's receipt closes the handoff. */
  function reportToAsker(s, reconcilingOwner) {
    if (!s?.askedParent || !s.report || !s.ephemeral || s.plan || s.blindReview || s.continuedTo || s.continuityRootId) return;
    const target = s.parentId && sessions.find(s.parentId);
    if (!target || target.kind !== 'chat' || target.virtual || target.continuedTo || target.continuityRootId || target.blindReview) return;
    const { handoff, status, summary, turn } = s.report;
    if (handoff && (handoff.target !== target.id || handoff.scope !== reportScope(s, target))) return;
    if (!handoff && (s.taskId || target.taskId || target.routingId || nativeWork(target) || scheduler.ownerPlan(target.id))) return;
    const id = handoff?.id ?? mailId(s.id, turn ?? s.turnCount, 'report', target.id);
    const routeKey = handoff && mailId('helper-report-receipt', handoff.scope, id);
    const persisted = sessions.readDelivery(target.id, id, routeKey);
    const needsReconciliation = (session) => session.acpRecovery || session.interrupted?.reason === 'unknown_result' ||
      session.startBlocked === 'reconciliation';
    const blockedTarget = openWorkConflict(target) || nativeWork(target) && ['blocked', 'failed'].includes(native.state(target).phase);
    if (!persisted && (s.stopping || s.status === 'stopped' || needsReconciliation(s) || target.stopping || blockedTarget)) return;
    // Older reports may predate the review turn stored with the handoff.
    if (!persisted && handoff && target.startBlocked === 'reconciliation' && s.independentReview &&
        target.changeReview?.reviewerId === s.id && handoff.reviewTurn == null) {
      handoff.reviewTurn = target.changeReview.turn;
      store.save();
    }
    if (!persisted && handoff?.reviewTurn != null && (s.archived || turn !== s.turnCount ||
        target.changeReview?.reviewerId !== s.id || target.changeReview.turn !== handoff.reviewTurn)) return;
    if (reconcilingOwner) {
      if (target !== reconcilingOwner || !handoff || persisted) return;
      return () => reportToAsker(s);
    }
    if (!persisted && needsReconciliation(target)) return;
    const receipt = persisted || reportMail(s, target, summary || 'Ход завершён без отчёта', { status, deliveryId: id, routeKey });
    if (receipt?.receipt || receipt?.recorded) sessions.update(s.id, { askedParent: false });
    return receipt;
  }

  /** @all = live (not archived) descendants, @idle = those not running, @worktree:<path> = every session there (coordinators too) */
  function groupTargets(to, c) {
    const member = teamMembership(c);
    if (member) {
      const actors = member.plan.nodes.map(n => n.sessionId && sessions.find(n.sessionId)).filter(s => s &&
        s.id !== c.id && teamMembership(s)?.plan === member.plan && !s.archived);
      if (to === '@all') return actors;
      if (to === '@idle') return actors.filter(idleRecipient);
      if (to.startsWith('@worktree:') && to.length > 10) return actors.filter(s => samePath(treeOf(s), to.slice(10)));
      fail(400, 'Неизвестная группа');
    }
    const live = (s) => !s.archived && s.kind === 'chat';
    if (to === '@all') return descendants(c).filter(live);
    if (to === '@idle') return descendants(c).filter(idleRecipient);
    const wt = to.match(/^@worktree:(.+)$/)?.[1];
    if (wt) return db.sessions.filter((s) => s.id !== c?.id && !s.archived && !s.virtual && s.kind === 'chat' && samePath(s.worktreePath || s.cwd, wt));
    fail(400, `неизвестная группа ${to}: @all, @idle или @worktree:<путь>`);
  }


  const sendMessageTool = {
    name: 'send_message',
    description: 'Always pass both to and body, for example {"to":"parent","body":"Report ready"}. For a peer use worker_list(scope="contacts") and the exact session ID. Ask a plan peer with expect_reply:true. For an incoming peer question copy reply and fill body, preserving to and reply_to. To correct a worker use requirements_clarification. Do not exchange acknowledgements. Use answer_question for addressed decisions.',
    inputSchema: obj({ to: str('session id | "parent" | "user" | "affected" (confirmation) | "@all" | "@idle" | "@worktree:<path>"'), body: str('message text'),
      subtype: str('message purpose', { enum: mailSubtypes }), client_op_id: str('optional stable caller operation ID for retries'),
      expect_reply: { type: 'boolean', description: 'Wait up to five minutes for an active plan peer. End the turn without worker_done if waiting.' },
      reply_to: str('requestId from the peer message'),
      expected_turn: { type: 'number', description: 'For a live correction copy the complete clarification object from plan_status or worker_inspect, then add body. Do not guess the turn. Never reopen a finished assignment.' },
      plan_revision: { type: 'number', description: 'current plan revision from inspect_context.team' },
      issue_kind: str('contract issue', { enum: ['functional', 'api', 'semantic'] }), evidence: str('short observed evidence'),
      producer_ids: strArr('affected producer node IDs'), consumer_ids: strArr('affected consumer node IDs'),
      proposal_id: str('proposal ID for coordinator confirmation to affected') }, ['to', 'body']),
    run: (a, c, scoped) => {
      // The stdio request may get here before the file watcher sees the CLI's tool call.
      if (c) sessions.readPendingOutput(c.id);
      const member = teamMembership(c);
      // Only the very first revision can be inferred without risking delivery
      // to a revised assignment. Keep explicit turn and revision fences strict.
      if (member && !member.node && member.plan.revision === 1 && a.plan_revision === undefined &&
          a.subtype === 'requirements_clarification' && a.expected_turn > 0) {
        const target = sessions.find(a.to);
        const recipient = teamMembership(target);
        if (recipient?.node && recipient.plan === member.plan && target.parentId === c.id &&
            recipient.node.attemptRevision === 1 && target.turnCount === a.expected_turn) a = { ...a, plan_revision: 1 };
      }
      if (c?.plan && (!member || !teamMayMessage(c, member))) fail(409, 'Попытка отправителя в плане больше не действует');
      if (a.plan_revision != null && a.plan_revision !== member?.plan.revision) fail(409, 'План уже изменился. Обновите состав команды');
      if (!a.body.trim() || Buffer.byteLength(a.body) > 16000) fail(400, 'Нужен текст сообщения до 16000 байт');
      if (a.client_op_id != null && !/^[\w.:-]{1,100}$/.test(a.client_op_id)) fail(400, 'Некорректный client_op_id');
      if (c && (mailClosed(c) || c.interrupted?.reason === 'unknown_result')) fail(409, 'Попытка отправителя закрыта или требует сверки');
      const subtype = a.subtype ?? 'info';
      if ((a.expect_reply || a.reply_to != null) && (!member?.node || a.to.startsWith('@') ||
          ['parent', 'user', 'affected', c.parentId].includes(a.to) ||
          (a.reply_to != null ? a.expect_reply || !['info', 'dependency_result'].includes(subtype) :
            !['info', 'read_request'].includes(subtype)))) fail(400, 'Для личного вопроса выбери sessionId исполнителя по nodeId из worker_list(scope="contacts"). Координатор не принимает expect_reply.');
      if (a.expected_turn != null && (!c || a.to.startsWith('@') || ['user', 'parent', 'affected'].includes(a.to) ||
          !['info', 'requirements_clarification'].includes(subtype))) fail(400, 'Для expected_turn укажите исполнителя и тип info или requirements_clarification.');
      const record = (result, key) => {
        if (c && result.accepted && !result.duplicate) {
          const targets = result.targets ? result.targets.filter(t => t.accepted || t.receipt).map(t => t.target) : [result.target];
          if (targets.length) {
            const id = mailId('outgoing', c.id, key).replace(/^agent-/, 'm_');
            const receiptId = !result.targets && result.receipt?.clientMessageId;
            sessions.recordOutgoing(c.id, id, a.body, { to: a.to, targets, subtype, ...(receiptId && { receiptId }) });
          }
        }
        return result;
      };
      if (['contract_proposal', 'contract_confirmation'].includes(subtype)) {
        const result = contractMail(a, c, member);
        return record(result, [subtype, result.proposalId]);
      }
      if (a.proposal_id || a.evidence || a.issue_kind || a.producer_ids || a.consumer_ids) fail(400, 'Для контракта укажите служебный тип предложения или подтверждения');
      if (subtype === 'read_request' && (!member || a.plan_revision !== member.plan.revision || !relatedMail(c, sessions.find(a.to)))) {
        fail(403, 'Запрос чтения требует точного адресата и ревизии общего плана');
      }
      if (member?.node && ['blocking_finding', 'requirements_clarification', 'proposed_change'].includes(subtype) &&
          !['parent', member.plan.owner].includes(a.to)) fail(403, 'Вопрос о требованиях или изменении направляется координатору');
      if (!c && subtype !== 'info') fail(403, 'Для служебного типа сообщения нужна сессия агента');
      if (subtype !== 'info' && c.plan) {
        const { node } = scheduler.assert({ ...c.plan, sessionId: c.id });
        if (node.unknown || !['running', 'verifying', 'accepted'].includes(node.state)) fail(409, 'Попытка узла плана не допускает служебную доставку');
      }
      const sender = c?.id ?? 'user';
      const attempt = scoped ? sessions.mcpAttempt(c.id)?.id : null;
      const metadata = c && mailMetadata(c, 'message', subtype, member ? { planRevision: member.plan.revision } : {});
      const op = a.client_op_id ?? newId('m');
      const idFor = (target) => attempt ? mailId(sender, attempt, op, target) : mailId(sender, op, target);
      const routeKey = a.expect_reply || a.reply_to != null ? mailId('payload', subtype, a.body, !!a.expect_reply, a.reply_to) :
        mailId('payload', subtype, a.body);
      const parent = a.to === 'parent' && c?.parentId ? sessions.find(c.parentId) : null;
      if (a.to === 'user' || (a.to === 'parent' && !parent)) {
        if (a.to === 'parent' && c?.parentId) fail(409, 'Чат координатора закрыт');
        const id = idFor('user');
        let entry = db.notifications.find((item) => item.id === id);
        if (entry && (entry.text !== a.body || (entry.agentMessage?.subtype ?? 'info') !== subtype)) fail(409, 'client_op_id уже занят другим сообщением');
        if (!entry) {
          if (c) countMail(sender);
          entry = notify({ id, kind: subtype === 'critical_error' ? 'error' : 'info', sessionId: c?.id ?? null,
            taskId: c?.taskId ?? null, text: a.body, agentMessage: metadata, durable: true });
        }
        if (c) sessions.flag(c.id, 'communicated');
        return record({ accepted: true, target: 'user', receipt: { id: entry.id, state: 'published', at: entry.at } }, id);
      }
      const send = (target, group = false) => {
        if (target.id === c?.id) fail(400, 'нельзя написать самому себе');
        if (target.blindReview || blindRoundOpen(c)) fail(403, 'Обмен с независимым ревьюером закрыт');
        const recipient = teamMembership(target);
        if (c && (member || recipient || target.plan) && (!member || !recipient || member.plan !== recipient.plan)) {
          fail(403, 'Адресат вне действующего плана');
        }
        // readPendingOutput may have closed a branch since tool admission.
        if (scoped && !group && !member && !mayAddress(c, target, subtype)) fail(403, 'Адресат вне области текущей работы');
        if (!scoped && !member && (c?.role === 'reviewer' || c?.readOnly) && target.id !== c.parentId) fail(403, 'адресат вне области текущей работы');
        if (subtype !== 'info' && !relatedMail(c, target)) fail(403, 'Служебное сообщение должно относиться к общей работе');
        const id = idFor(target.id);
        const previous = sessions.readDelivery(target.id, id);
        const current = peerWait(c);
        if (previous) {
          if (!sessions.readDelivery(target.id, id, routeKey)) fail(409, 'client_op_id уже занят другим сообщением');
          return { accepted: true, target: target.id, receipt: previous.receipt, queued: previous.queued,
            ...(current?.requestId === id && (a.expect_reply || subtype === 'read_request') && { requestId: id }),
            ...(a.expect_reply && current?.requestId === id && !replyBlocker(current) &&
              { duplicate: true, ...pendingQuestion(current) }) };
        }
        if (a.expected_turn != null && (c.id !== target.parentId || target.role !== 'worker' || !sharesActivity(target) ||
            target.turnCount !== a.expected_turn || target.status !== 'running' || target.turnClosing || target.report ||
            target.interrupted || target.acpRecovery || a.plan_revision !== recipient?.plan.revision)) {
          mailConflict('stale_turn', 'Ход исполнителя изменился. Уточнение не отправлено. Сверь plan_status. Не повторяй прежнее уточнение.');
        }
        const retask = !group && c?.id === target.parentId && target.report && !target.plan && !nativeWork(target) && target.role !== 'reviewer';
        const chat = c && canConverse(target, recipient);
        if (recipient && !chat && !teamMayMessage(target, recipient)) fail(409, 'Попытка адресата в плане больше не действует. Сверь canMessage в plan_status. Повтор доступен ведущему, только если возвращено поле retry.');
        if (mailClosed(target) || target.report && !retask && !chat) fail(409, 'Адресат завершил работу или чат закрыт');
        if (retask && target.askedParent && target.report.handoff?.scope === reportScope(target, c) && !reportToAsker(target)) {
          fail(409, 'Сначала нужна квитанция сохранённого итога исполнителя');
        }
        const direct = !group && !chat && member && recipient?.node?.state === 'running' &&
          (a.expected_turn == null || subtype !== 'info');
        const peers = direct && member.node?.state === 'running';
        const question = peers && (a.expect_reply || subtype === 'read_request');
        const pending = peers && peerWait(target);
        const answering = pending && !replyBlocker(pending) && pending.peerId === sender && pending.peerAttemptId === member.node.attemptId &&
          !question && ['info', 'dependency_result'].includes(subtype) &&
          (!pending.required || a.reply_to === pending.requestId);
        if (a.reply_to != null && (!answering || a.reply_to !== pending.requestId)) fail(409, 'Запрос коллеги уже закрыт или принадлежит другой попытке');
        if (a.expect_reply && !peers) fail(409, 'Для ожидания нужен активный коллега из текущего плана');
        if (question && current?.required) {
          // A separate model call can carry a fresh operation ID for the same still-open question.
          const samePeer = a.expect_reply && current.peerId === target.id &&
            current.peerAttemptId === recipient.node.attemptId && !replyBlocker(current);
          const saved = samePeer && sessions.readDelivery(target.id, current.requestId, routeKey);
          if (saved && !['not_received', 'cancelled', 'unknown_delivery'].includes(saved.receipt.state)) {
            return { accepted: true, target: target.id, receipt: saved.receipt, queued: saved.queued,
              duplicate: true, ...pendingQuestion(current) };
          }
          mailConflict('peer_reply_pending', 'Сначала дождитесь ответа на предыдущий вопрос. Заверши ход без повторной отправки и без worker_done.');
        }
        if (c && target.queue?.filter((item) => item.from === sender && item.agentMessage?.kind === 'message').length >= 12) fail(429, 'Очередь сообщений адресату заполнена');
        if (c) countMail(sender);
        const meta = direct ? { ...metadata, direct: true, ...(question && { requestId: id }),
          ...(answering && { replyTo: pending.requestId }) } : metadata;
        // An ordinary peer note only keeps the sender reachable if it ends without reporting.
        const remember = question || peers && subtype === 'info' && !answering && !current?.required;
        const commitPlanInput = () => {
          if (remember) c.peerWait = { requestId: id, peerId: target.id, peerAttemptId: recipient.node.attemptId,
            planId: member.plan.id, revision: member.node.attemptRevision, attemptId: member.node.attemptId,
            required: !!a.expect_reply, deadlineAt: Date.now() + 300000 };
          if (answering) delete target.peerWait;
          try { store.commitDb(); }
          catch (error) {
            if (remember) { if (current) c.peerWait = current; else delete c.peerWait; }
            if (answering) target.peerWait = pending;
            throw error;
          }
          if (answering) clearReplyTimer(target.id);
        };
        const deliver = () => queueAgentMail(target, c, a.body, meta, id, { routeKey, ...(peers && { commitPlanInput }) });
        const result = chat ? deliverConversation(target, recipient, deliver) : c ? deliver()
          : sessions.deliver(target.id, { from: 'user', text: a.body, clientMessageId: id, routeKey, deliveryMode: 'queue' });
        if (retask) sessions.update(target.id, { report: null, askedParent: true, ...freshMcpAttempt(target) });
        if (metadata?.priority === 'important' && target.awaitedBy === c?.id) releaseCall(c, target.id);
        return { accepted: true, target: target.id, receipt: result.receipt, queued: result.queued,
          ...(question && (a.expect_reply ? pendingQuestion(c.peerWait) :
            { requestId: id, next: 'Заверши независимые действия. Пока ждёшь ответ, закончи ход без worker_done и без опроса.' })) };
      };
      if (a.to.startsWith('@')) {
        if (c?.plan || c?.role === 'reviewer' || c?.readOnly && !member) fail(403, 'групповые сообщения запрещены в этой роли');
        const team = scoped && !member && a.to.startsWith('@worktree:') ? new Set(descendants(c).map(session => session.id)) : null;
        const eligible = scoped && !member ? branchContacts(c) : null;
        const current = groupTargets(a.to, c).filter((target) => {
          if (c && target.blindReview) return false;
          if (!member) return (!team || team.has(target.id)) && (!eligible || eligible(target));
          const recipient = teamMembership(target);
          return recipient?.plan === member.plan && canReceiveMessage(target, recipient);
        });
        const id = idFor(a.to);
        const batches = db.agentMailBatches ||= {};
        let batch = batches[id];
        if (batch && batch.routeKey !== routeKey) fail(409, 'client_op_id уже занят другим сообщением');
        if (!batch) {
          batch = { routeKey, targets: current.map((target) => target.id) };
          batches[id] = batch;
          try { store.commitDb(); }
          catch { delete batches[id]; fail(503, 'Не удалось сохранить адресатов сообщения'); }
        }
        const currentIds = new Set(current.map(target => target.id));
        const targets = batch.targets.map((targetId) => {
          try {
            const target = sessions.find(targetId);
            if (!target || (!currentIds.has(targetId) && !sessions.readDelivery(targetId, idFor(targetId), routeKey))) {
              fail(409, 'Адресат больше не входит в эту группу');
            }
            return send(target, true);
          } catch (error) { return { accepted: false, target: targetId, state: 'rejected', code: error.status ?? 500, reason: error.status ? error.message : 'Не удалось сохранить сообщение' }; }
        });
        const accepted = targets.some(target => target.accepted);
        if (accepted && c) sessions.flag(c.id, 'communicated');
        return record({ accepted, target: a.to, targets }, id);
      }
      const result = send(parent || sessions.find(a.to) || fail(404, `сессия ${a.to} не найдена`));
      if (c) sessions.flag(c.id, 'communicated');
      return record(result, idFor(result.target));
    }
  };

  return { peerWait, parkForReply, replyBlocker, clearPeerWait, closePeerWaits() { for (const id of replyTimers.keys()) clearReplyTimer(id); },
    teamMembership, teamMayMessage, canReceiveMessage, conversationOpen, deliverConversation, planTeam, scopedPeers, workerMcpScope,
    deliverIntegrationNotices, deliverAddressedContracts, notifyClaimOverlap, blindRoundOpen,
    mailMetadata, countMail, queueAgentMail, relatedMail, mayAddress, mailContacts, reportMail, saveRunReport, reportToAsker, sendMessageTool, workerStops };
}
