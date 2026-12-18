import { baseId, catalogueHit, gradeChoices } from './models.js';
import { nativeLead, nativeWork } from './native-workflow.js';
import { documentationOnly } from './workflow-intent.js';
import { canWriteSdd, documentCycle } from './sdd-cycle.js';
import { FULL_ACCESS_MODES, routedApprovalMode, routedCoordinator } from './launchers.js';
import { ordinaryChat } from './related-chats.js';

const approvalRank = (mode) => FULL_ACCESS_MODES.includes(mode) ? 3 : ['plan', 'default', 'auto-edit'].indexOf(mode);

export function executionPolicy(config, { caller, agent, requested, readOnly = false, profile = false, preset = false, delegatedMode = null }) {
  const agentConfig = config.agents[agent] ?? {};
  const parentMode = caller && (delegatedMode ?? (caller.readOnly ? caller.approvalMode : caller.delegatedApprovalMode ?? caller.approvalMode) ??
    config.agents[caller.agent]?.approvalMode ?? 'default');
  const planProfile = profile && requested === 'plan';
  // A role's prompt preset is not a request from the user to switch the
  // assignment to interactive confirmations. Explicit analysis stays read-only.
  const inherit = requested === 'inherit' || preset && FULL_ACCESS_MODES.includes(parentMode) && requested !== 'plan';
  let mode = (inherit ? null : requested) ?? parentMode ?? agentConfig.approvalMode ?? null;
  if (parentMode && mode !== parentMode && !(approvalRank(mode) >= 0 && approvalRank(mode) < approvalRank(parentMode))) mode = parentMode;
  const delegatedWriter = !!delegatedMode && routedCoordinator(caller) && !caller.investigationOnly;
  const restriction = readOnly || planProfile || mode === 'plan' || caller?.readOnly === true && !delegatedWriter;
  if (planProfile) mode = 'default';
  if (restriction) mode = routedApprovalMode(mode);
  if (mode && agentConfig.approvalModes?.length && !agentConfig.approvalModes.includes(mode)) {
    if (agentConfig.approvalModes.includes('default')) mode = 'default';
    else throw Object.assign(new Error('У агента нет совместимого ограниченного режима'), { status: 409 });
  }
  return { mode, readOnly: restriction };
}

export function nativeWorkerGrade(agentConfig, profile, readOnly, known = new Set(), roleGrade = null) {
  const order = readOnly ? [roleGrade, 'explore', 'fast']
    : profile === 'STRICT' ? ['senior', 'strong']
      : profile === 'STANDARD' ? ['middle', 'default'] : ['fast'];
  const choices = gradeChoices(agentConfig ?? {}, known);
  return order.find(grade => choices.get(grade)?.length) ?? null;
}

export function reviewModelFamily(model) {
  return String(model ?? '').trim().split('/').at(-1).match(/^[a-z]+/i)?.[0].toLowerCase() ?? null;
}

export function reviewModels({ available, preferred, writer, completed, cross, strict }) {
  const writerFamily = reviewModelFamily(writer);
  const candidates = [...new Set([preferred, ...available].filter((id) => available.has(id)))];
  const different = candidates.filter((id) => reviewModelFamily(id) && reviewModelFamily(id) !== writerFamily);
  if (!cross) {
    if (!writer) return preferred;
    return (writerFamily && different[0]) || candidates.find((id) => baseId(id) !== baseId(writer)) || preferred;
  }
  if (completed.some((item) => !item.observed || !item.providerSession || !reviewModelFamily(item.model)) ||
    strict && !writerFamily) return null;
  const used = new Set(completed.map((item) => reviewModelFamily(item.model)));
  const eligible = strict ? different : [...different, ...candidates.filter(id =>
    reviewModelFamily(id) === writerFamily && !catalogueHit([writer], id))];
  const families = new Set([...used, ...eligible.map(reviewModelFamily).filter(Boolean)]);
  if (families.size < 2) return null;
  return eligible.find((id) => reviewModelFamily(id) && !used.has(reviewModelFamily(id))) ?? null;
}

export const ACP_RECOVERY_TOOLS = new Set(['read_chat_history', 'whoami', 'task_list', 'task_get', 'workspace_list', 'worker_list', 'worker_inspect', 'question_list']);

// Only these Harness lookups can account for a completed read on a broken transport.
export const ACP_LOOKUPS = new Set(['inspect_context', 'workflow_skill', 'read_chat_history', 'whoami', 'question_list']);
export function acpLookup(name) {
  if (typeof name !== 'string') return false;
  const tool = name.startsWith('mcp__harness__') ? name.slice('mcp__harness__'.length)
    : name.startsWith('harness.') ? name.slice('harness.'.length) : null;
  return ACP_LOOKUPS.has(tool);
}

const SAFE_TOOLS = new Set([
  'whoami', 'worktree_peers', 'task_list', 'task_get', 'workspace_list', 'worker_list', 'worker_inspect',
  'send_message', 'ask', 'worker_done', 'plan_status', 'inspect_context', 'read_chat_history', 'question_list', 'answer_question',
]);

const ROUTED_TOOLS = new Set([...SAFE_TOOLS, 'assess_work', 'submit_plan', 'revise_plan', 'retry_plan_nodes', 'worker_stop']);

const PLANNING_TOOLS = new Set([...ACP_RECOVERY_TOOLS, 'plan_status', 'inspect_context', 'ask', 'workflow_read_source']);

const scopedGateway = new Set(['mcp_search', 'mcp_describe', 'mcp_call']);
export const isScopedGateway = name => scopedGateway.has(name);

export function canCallTool(name, caller, { owner = false, planning = false } = {}) {
  if (name === 'manage_chats') return !planning && ordinaryChat(caller) && !caller.stopping && !caller.startBlocked &&
    !caller.interrupted && !caller.investigationOnly && caller.approvalMode !== 'plan' && caller.delegatedApprovalMode !== 'plan' &&
    (!caller.readOnly || routedCoordinator(caller));
  // ACP can cache tools/list before submit_plan. The action still checks
  // the current plan owner, active request, attempts and revision at call time.
  if (name === 'retry_plan_nodes') return !planning && !!caller && !caller.parentId && !caller.plan &&
    (caller.orchestrationPlan ? caller.orchestrationPlan.owner === caller.id :
      (caller.role === 'coordinator' || ordinaryChat(caller) && caller.role === 'solo' &&
        caller.workRoute?.preference === 'adaptive' && !caller.workAssessment?.solo && caller.autonomy !== 'consult' &&
        !caller.atRoot && !caller.routingId && !caller.taskId && !caller.profile && !caller.readOnly) &&
      canCallTool('submit_plan', caller, { owner, planning })) &&
    !caller.stopping && !caller.interrupted && !caller.acpRecovery &&
    !caller.investigationOnly && !caller.startBlocked && caller.approvalMode !== 'plan' && caller.delegatedApprovalMode !== 'plan' &&
    canCallTool('revise_plan', caller, { owner, planning });
  if (name === 'set_test_policy') return !owner && !planning && caller?.kind === 'chat' &&
    !caller.parentId && !caller.plan && !caller.virtual && !caller.system && !caller.archived &&
    !caller.continuedTo && !caller.continuityRootId && !caller.investigationOnly && !caller.blindReview &&
    !caller.workflowVerifier && !caller.sddParticipant && !caller.targetRepair && !caller.acpRecovery &&
    caller.role !== 'reviewer' && !documentationOnly(caller) && (!caller.readOnly || routedCoordinator(caller));
  if (name === 'search_chats' || name === 'ask_chat' || name === 'share_chat') {
    return ordinaryChat(caller) && !caller.stopping && !caller.startBlocked && !caller.interrupted &&
      (name === 'search_chats' || !planning && !caller.investigationOnly && caller.approvalMode !== 'plan' &&
        caller.delegatedApprovalMode !== 'plan' && !caller.orchestrationPlan && !caller.workRoute?.planId);
  }
  // Only an agent's own MCP connection can carry an in-turn reply.
  if (name === 'check_in') {
    if (owner || caller?.kind !== 'chat' || caller.acpRecovery) return false;
    name = 'whoami';
  }
  if (isScopedGateway(name)) name = 'workflow_read_source';
  if (planning && caller && !PLANNING_TOOLS.has(name)) return false;
  const proposal = caller?.workAssessment;
  if (proposal?.solo && proposal.turn === caller.turnCount && proposal.result.state === 'ready' &&
      ['worker_start', 'worker_run', 'agent'].includes(name)) return false;
  if (proposal && proposal.turn === caller.turnCount && proposal.result.state !== 'ready' &&
      ['submit_plan', 'worker_start', 'worker_run', 'agent', 'worktree_claim'].includes(name)) return false;
  if (name === 'assess_work') return !!caller && caller.kind === 'chat' && !caller.parentId && !caller.plan &&
    !caller.archived && !caller.virtual && !caller.continuedTo && !caller.continuityRootId && !caller.investigationOnly &&
    !caller.acpRecovery && !caller.blindReview && !caller.workflowVerifier && !caller.sddParticipant && !caller.targetRepair &&
    !documentationOnly(caller) && !caller.sddImplementationOwner && (routedCoordinator(caller) ||
      (caller.role === 'solo' || caller.role === 'coordinator' && caller.workRoute?.executionMode === 'team' ||
        caller.role === 'worker' && !!caller.taskId && caller.workRoute?.taskId === caller.taskId) &&
      !caller.readOnly && !caller.routingId && !caller.atRoot && !caller.origin &&
      (!caller.taskId || caller.workRoute?.taskId === caller.taskId) &&
      !!caller.workspaceId && caller.approvalMode !== 'plan' && !caller.orchestrationPlan);
  if (name === 'autonomy_propose') return !!caller && caller.kind === 'chat' && !caller.parentId && !caller.plan &&
    !caller.archived && !caller.virtual && !caller.continuityRootId && !caller.acpRecovery && !caller.investigationOnly &&
    !caller.workflowVerifier && !caller.blindReview && !caller.sddParticipant && !caller.targetRepair &&
    caller.role !== 'reviewer' && !documentationOnly(caller) && (!caller.readOnly || routedCoordinator(caller));
  if (name === 'workflow_read_source') return !!caller && caller.kind === 'chat' &&
    !caller.archived && !caller.virtual && !caller.continuityRootId && !caller.blindReview && !caller.acpRecovery;
  if (name === 'workflow_procedure') return !!caller && caller.kind === 'chat' && !caller.archived && !caller.virtual &&
    !caller.continuedTo && !caller.continuityRootId && !caller.acpRecovery && !caller.blindReview &&
    !caller.workflowVerifier && !caller.sddParticipant && !caller.targetRepair;
  if (caller?.investigationOnly) return !caller.archived && !caller.virtual && !caller.continuityRootId &&
    (ACP_RECOVERY_TOOLS.has(name) || name === 'inspect_context' || name === 'ask');
  if (caller?.sddParticipant) return !caller.archived && !caller.virtual && !caller.continuityRootId &&
    (['sdd_report', 'whoami', 'read_chat_history'].includes(name) || name === 'sdd_read' && caller.sddParticipant.stage === 'review' ||
      name === 'workflow_skill' && caller.sddParticipant.stage === 'research');
  if (name === 'sdd_read') return caller?.kind === 'chat' && caller.role === 'reviewer' && (caller.readOnly || !!caller.reviewAttempt) &&
    !caller.archived && !caller.virtual && !caller.continuityRootId && !!caller.externalSddRead &&
    (!!caller.blindReview || !!caller.workflowVerifier && !caller.workflowVerifier.target);
  if (name === 'sdd_report') return false;
  if (name === 'sdd_research') return documentCycle(caller) && !caller.archived && !caller.virtual && !caller.continuityRootId;
  if (['sdd_scope', 'sdd_finish'].includes(name)) return documentCycle(caller) && caller.workflow.documentAction !== 'analyse' &&
    !caller.archived && !caller.virtual && !caller.continuityRootId;
  if (caller?.workflowVerifier) return !caller.archived && !caller.virtual && !caller.continuityRootId &&
    ['workflow_expect', 'workflow_verify_report', 'workflow_skill', 'read_chat_history', 'whoami'].includes(name);
  if (name === 'workflow_verify_report') return false;
  if (caller?.blindReview) return !caller.archived && !caller.virtual && !caller.continuityRootId &&
    ['worker_done', 'read_chat_history', 'whoami', 'ask', 'workflow_skill'].includes(name);
  if (name === 'write_sdd_document') return documentationOnly(caller) && canWriteSdd(caller) && !caller.archived && !caller.virtual && !caller.continuityRootId;
  if (name === 'workflow_skill' && documentationOnly(caller)) return !caller.archived && !caller.virtual && !caller.continuityRootId;
  if (name === 'workflow_skill' && caller?.launcherId === 'gigacode' && !caller.workflow) {
    return caller.kind === 'chat' && ['solo', 'coordinator', 'worker'].includes(caller.role) && !caller.archived &&
      !caller.virtual && !caller.continuedTo && !caller.continuityRootId && !caller.acpRecovery && !caller.targetRepair &&
      !caller.independentReview && !caller.sddImplementationOwner && caller.approvalMode !== 'plan';
  }
  if (['workflow_prepare', 'workflow_begin_verify', 'workflow_expect', 'workflow_verify', 'workflow_skill'].includes(name)) return nativeWork(caller) && !caller.archived && !caller.virtual && !caller.continuityRootId;
  if (!caller) return true;
  if (caller.archived || caller.virtual || caller.continuityRootId || caller.kind !== 'chat') return false;
  if (documentationOnly(caller)) return ['whoami', 'read_chat_history', 'inspect_context', 'workspace_list', 'ask'].includes(name);
  if (name === 'mcp_enable' && !caller.parentId && caller.orchestrationPlan?.owner === caller.id &&
      caller.role === 'coordinator' && !caller.acpRecovery) return true;
  if (name === 'task_propose_targets' && (nativeLead(caller) || routedCoordinator(caller))) {
    return !!caller.routingId && caller.atRoot && !caller.taskId && caller.approvalMode !== 'plan';
  }
  if (caller.sddImplementationOwner && !nativeWork(caller)) return SAFE_TOOLS.has(name);
  if (caller.workRoute?.executionMode === 'team' && caller.role === 'coordinator') {
    const legacy = caller.taskId && !caller.routingId && !caller.orchestrationPlan && caller.workRoute.preference !== 'team';
    return ROUTED_TOOLS.has(name) || !!legacy && name === 'worker_start';
  }
  if (nativeLead(caller)) return ROUTED_TOOLS.has(name) || name === 'worker_start';
  if (routedCoordinator(caller)) {
    return ROUTED_TOOLS.has(name);
  }
  if (caller.role === 'reviewer' || caller.plan?.access === 'read') return SAFE_TOOLS.has(name);
  if (caller.readOnly) return SAFE_TOOLS.has(name) || ['agent', 'worker_run'].includes(name) || (owner && name === 'mcp_enable');
  if (name === 'task_propose_targets' && caller.plan?.access === 'write') return !!caller.taskId;
  if (caller.plan && !SAFE_TOOLS.has(name)) return name === 'worktree_claim' || name === 'mcp_enable' && caller.plan.access === 'write';
  return true;
}

export function approvalOption(options) {
  return options?.find((option) => option.kind === 'allow_once')
    ?? options?.find((option) => !option.kind && (option.optionId ?? option.id) === 'allow');
}
