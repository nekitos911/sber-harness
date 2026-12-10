import { createExecutionAdmission } from '../../server/execution-admission.js';

export function nativeWorkflowSessions(session, messages, config) {
  const taskKey = (owner) => owner.taskId ?? owner.id;
  const admission = createExecutionAdmission({ config, taskKey, running: () => [] });
  return {
    find: (id) => id === session.id ? session : undefined,
    update: (_, data) => Object.assign(session, data),
    messages: () => messages,
    // The test drives the workflow directly, so there is no provider turn to suspend.
    withWorkerWait: (_, wait) => wait(),
    integrationExecution: (owner, id, valid, run) => admission.runCheck(() => taskKey(owner), id, valid, run),
  };
}
