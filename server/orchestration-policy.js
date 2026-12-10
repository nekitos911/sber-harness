import { baseId, catalogueHit } from './models.js';
import { nativeLead, nativeWork } from './native-workflow.js';
import { documentationOnly } from './workflow-intent.js';
import { FULL_ACCESS_MODES } from './launchers.js';

export function executionPolicy(config, { caller, agent, requested, readOnly = false, profile = false }) {
  const agentConfig = config.agents[agent] ?? {};
  const parentMode = caller && (caller.approvalMode || config.agents[caller.agent]?.approvalMode || 'default');
  const restriction = readOnly || (profile && requested === 'plan');
  let mode = (profile && requested === 'plan') ? 'default' : (requested === 'inherit' ? null : requested) ?? parentMode ?? agentConfig.approvalMode ?? null;
  if (parentMode && !FULL_ACCESS_MODES.includes(parentMode) && FULL_ACCESS_MODES.includes(mode)) mode = parentMode;
  if (restriction && FULL_ACCESS_MODES.includes(mode)) mode = 'default';
  if (mode && agentConfig.approvalModes?.length && !agentConfig.approvalModes.includes(mode)) {
    if (agentConfig.approvalModes.includes('default')) mode = 'default';
    else throw Object.assign(new Error('У агента нет совместимого ограниченного режима'), { status: 409 });
  }
  return { mode, readOnly: restriction };
}

export function nativeWorkerGrade(agentConfig, profile, readOnly, known = new Set()) {
  const grades = agentConfig?.settings?.agents?.modelGrades || {};
  const order = readOnly ? ['explore', 'fast']
    : profile === 'STRICT' ? ['senior', 'strong']
      : profile === 'STANDARD' ? ['middle', 'default'] : ['fast'];
  return order.find((grade) => grades[grade] && (!known.size || catalogueHit(known, grades[grade]))) ?? null;
}

export function reviewModelFamily(model) {
  return String(model ?? '').trim().split('/').at(-1).match(/^[a-z]+/i)?.[0].toLowerCase() ?? null;
}

export function reviewModels({ available, preferred, writer, completed, cross, strict }) {
  const writerFamily = reviewModelFamily(writer);
  const candidates = [...new Set([preferred, ...available].filter((id) => available.has(id)))];
  const different = candidates.filter((id) => reviewModelFamily(id) && reviewModelFamily(id) !== writerFamily);
  if (!cross) {
    if (!writerFamily) return preferred;
    return different[0] ?? candidates.find((id) => baseId(id) !== baseId(writer)) ?? preferred;
  }
  if (completed.some((item) => !item.observed || !item.providerSession || !reviewModelFamily(item.model)) ||
    strict && !writerFamily) return null;
  const used = new Set(completed.map((item) => reviewModelFamily(item.model)));
  const eligible = strict ? different : [...different, ...candidates.filter((id) => reviewModelFamily(id) === writerFamily)];
  const families = new Set([...used, ...eligible.map(reviewModelFamily).filter(Boolean)]);
  if (families.size < 2) return null;
  return eligible.find((id) => reviewModelFamily(id) && !used.has(reviewModelFamily(id))) ?? null;
}

export const ACP_RECOVERY_TOOLS = new Set(['read_chat_history', 'whoami', 'task_list', 'task_get', 'workspace_list', 'worker_list', 'worker_inspect', 'question_list']);

const SAFE_TOOLS = new Set([
  'whoami', 'worktree_peers', 'task_list', 'task_get', 'workspace_list', 'worker_list', 'worker_inspect',
  'send_message', 'ask', 'worker_done', 'plan_status', 'inspect_context', 'read_chat_history', 'question_list', 'answer_question',
]);

const ROUTED_TOOLS = new Set([...SAFE_TOOLS, 'submit_plan', 'revise_plan']);

export function canCallTool(name, caller, { owner = false } = {}) {
  if (caller?.workflowVerifier) return !caller.archived && !caller.virtual && !caller.continuityRootId &&
    ['workflow_verify_report', 'read_chat_history', 'whoami'].includes(name);
  if (name === 'workflow_verify_report') return false;
  if (caller?.blindReview) return !caller.archived && !caller.virtual && !caller.continuityRootId &&
    ['worker_done', 'read_chat_history', 'whoami', 'ask'].includes(name);
  if (name === 'write_sdd_document') return documentationOnly(caller) && !caller.archived && !caller.virtual && !caller.continuityRootId;
  if (['workflow_prepare', 'workflow_begin_verify', 'workflow_verify', 'workflow_skill'].includes(name)) return nativeWork(caller) && !caller.archived && !caller.virtual && !caller.continuityRootId;
  if (!caller) return true;
  if (caller.archived || caller.virtual || caller.continuityRootId || caller.kind !== 'chat') return false;
  if (documentationOnly(caller)) return ['whoami', 'read_chat_history', 'inspect_context', 'workspace_list', 'ask'].includes(name);
  if (nativeLead(caller)) return ROUTED_TOOLS.has(name) || name === 'worker_start';
  if (caller.routingId) {
    return ROUTED_TOOLS.has(name);
  }
  if (caller.role === 'reviewer' || caller.plan?.access === 'read') return SAFE_TOOLS.has(name);
  if (caller.readOnly) return SAFE_TOOLS.has(name) || ['agent', 'worker_run'].includes(name) || (owner && name === 'mcp_enable');
  if (caller.plan && !SAFE_TOOLS.has(name)) return name === 'worktree_claim';
  return true;
}

export function approvalOption(options) {
  return options?.find((option) => option.kind === 'allow_once')
    ?? options?.find((option) => !option.kind && (option.optionId ?? option.id) === 'allow');
}
