import { configuredTaskKey, leadingTaskLink } from './task-intent.js';
import { authorizesInvestigationEdit, investigationFollowup, prepareTextWorkflow } from './workflow-intent.js';

export const taskChoices = [
  { value: 'implement', label: 'Внести правки' },
  { value: 'check', label: 'Только проверить' },
  { value: 'document', label: 'Подготовить SDD' },
];

export function investigationChoice(session, item, config) {
  if (!session.investigationOnly || !item || item.from !== 'user' || item.taskAction || item.answerTo ||
      item.agentMessage || item.report || item.planUserInput || !item.requestText || item.verificationRetry ||
      session.parentId || session.plan || session.virtual || session.orchestrationPlan || session.acpRecovery ||
      session.approvalMode === 'plan' || session.delegatedApprovalMode === 'plan' || config.orchestration?.strategy === 'plan') return false;
  return investigationFollowup(item.requestText) === 'ask';
}

export function taskChoiceTitle(task) {
  const title = task.title?.trim().replace(/\s+/gu, ' ');
  return title && !title.startsWith(task.key) ? task.key + ' · ' + title : title || task.key;
}

export function taskWorkflow(snapshot, prepared) {
  const specification = snapshot.documentSources?.some(doc => doc.kind === 'sdd' && doc.required !== false);
  return { harness: true, intent: specification ? 'implement-sdd' : 'implement-description',
    ...prepared, taskSnapshot: snapshot };
}

const conflict = message => { throw Object.assign(new Error(message), { status: 409 }); };

// The original message stays in the queue. The choice is bound to this
// message and never changes the default permissions of subsequent chats.
export function needsTaskChoice(session, item, config, areas) {
  const task = item?.taskSnapshot;
  if (!task || !item.manualTask || !item.requestText || item.taskAction || item.reply || item.displayText ||
      session.turnCount || session.parentId || session.plan || session.taskId || session.workflow || session.branchedFrom ||
      session.investigationOnly || session.approvalMode === 'plan' || config.orchestration?.strategy === 'plan' ||
      session.delegatedApprovalMode === 'plan' || areas?.length) return false;
  const target = leadingTaskLink(item.requestText, config.integrations.tasks?.urlTemplate);
  return target?.key === task.key && !target.tail.trim();
}

export function chooseTaskAction(session, item, answer, config, workspaces) {
  if (typeof answer !== 'string' || !answer.trim() || answer.length > 8000) conflict('Выберите действие или напишите свой ответ.');
  const response = answer.trim();
  const selected = taskChoices.find(o => response === o.value || response === o.label);
  if (item.followupChoice) {
    if (!session.investigationOnly || session.archived || session.continuedTo || session.parentId || session.plan ||
        session.stopping || session.startBlocked || session.acpRecovery || selected?.value === 'document') {
      conflict('Состояние чата изменилось. Сверьте текущее поручение.');
    }
    const label = selected?.label ?? response;
    const taskAction = selected?.value ?? (authorizesInvestigationEdit(response) ? 'implement' : 'check');
    const executionText = (item.executionText ?? item.text) + '\n\n[harness] Ответ пользователя о переходе от проверки к правкам:\n' + label;
    return { label, patch: {}, decision: { taskAction, executionText } };
  }
  const snapshot = item.taskSnapshot;
  if (!snapshot || !config.integrations.tasks?.enabled ||
      configuredTaskKey(snapshot.ref, config.integrations.tasks.urlTemplate) !== snapshot.key ||
      session.taskId || session.workflow || session.plan || session.parentId || session.archived || session.continuedTo ||
      session.stopping || session.startBlocked || session.turnCount || session.acpRecovery) {
    conflict('Чат или источник изменился. Верните ссылку из очереди и проверьте её перед отправкой.');
  }
  const root = session.atRoot ? workspaces.find(ws => ws.kind === 'root') : null;
  const directive = selected?.value === 'document' ? 'Подготовь SDD по задаче ' + snapshot.ref : !selected && response;
  const prepared = directive && prepareTextWorkflow({ config, opts: session, text: directive, cwd: session.cwd, root, workspaces });
  const action = selected?.value ?? (prepared?.workflow?.intent === 'draft-sdd' ? 'document'
    : authorizesInvestigationEdit(response) ? 'implement' : 'check');
  const patch = {};
  const decision = { taskAction: action };
  const label = selected?.label ?? response;
  if (action === 'document') {
    if (prepared?.workflow.intent !== 'draft-sdd') conflict('Для выбранного агента недоступна подготовка SDD.');
    patch.workflow = { ...prepared.workflow, taskSnapshot: snapshot };
    patch.readOnly = true;
    if (prepared.approvalMode) patch.approvalMode = prepared.approvalMode;
    if (prepared.workflow.storage) patch.includeDirs = [...new Set([...(session.includeDirs ?? []), prepared.workflow.storage])];
    decision.executionText = item.text + '\n\n' + label;
  } else {
    decision.executionText = item.executionText + '\n\n[harness] Ответ пользователя о результате этой задачи:\n' + label;
    if (action === 'implement' && config.agents[session.agent]?.launcher === 'gigacode') {
      patch.workflow = taskWorkflow(snapshot, prepared?.workflow);
    }
  }
  return { patch, decision, label };
}
