import path from 'node:path';
import { resolveInside } from './fs.js';
import { approvalOption } from './orchestration-policy.js';
import { fail, obj, str } from './orchestration-common.js';

export function createDelegatedApprovals({ store, sessions, scheduler }) {
  const delegatedApprovals = store.db.orchestrationApprovals ||= {};

  sessions.hooks.permissionSettled = (session, id, providerChoice) => {
    const approval = delegatedApprovals[id];
    if (!approval || approval.sessionId !== session.id || !['pending', 'recorded', 'owner_required'].includes(approval.state)) return;
    if (approval.state !== 'recorded') {
      approval.decision = providerChoice;
      approval.by = providerChoice === 'cancelled' ? 'harness' : 'user';
      approval.decidedAt = Date.now();
    }
    approval.state = providerChoice === 'cancelled' ? 'cancelled' : 'selected';
    approval.providerChoice = providerChoice;
    store.save();
  };

  sessions.hooks.managedApproval = (session, permission) => {
    if (!session.plan || permission.transport !== 'acp') return null;
    const { plan, node } = scheduler.assert({ ...session.plan, sessionId: session.id });
    const coordinator = sessions.find(plan.owner);
    if (!coordinator?.delegateReadApprovals || coordinator.archived || node.state !== 'running') return null;
    if (!['read_file', 'Read', 'read_text_file'].includes(permission.name)) return null;
    const file = permission.input?.file_path ?? permission.input?.path;
    if (typeof file !== 'string' || !approvalOption(permission.options)) return null;
    try {
      const resolved = resolveInside(session.worktreePath || session.cwd, file);
      if (/(^|[\\/])(?:\.git|\.env(?:\.[^\\/]+)?|secrets?)(?:[\\/]|$)/i.test(path.relative(resolved.root, resolved.real))) return null;
    } catch { return null; }
    const id = permission.id;
    const approval = { id, planId: plan.id, attemptId: node.attemptId, revision: node.attemptRevision, sessionId: session.id, target: coordinator.id, turn: session.turnCount,
      scope: path.basename(file), state: 'pending', at: Date.now() };
    delegatedApprovals[id] = approval;
    try { store.commitDb?.(); } catch { delete delegatedApprovals[id]; return null; }
    sessions.deliver(coordinator.id, { from: `approval:${id}`, report: true, text: `Разрешение ${id}: чтение «${approval.scope}» в узле ${node.id}. Ответь resolve_approval с этим ID.` });
    return id;
  };

  function resolveApproval(id, decision, actor) {
    const approval = delegatedApprovals[id];
    if (!approval) fail(404, 'запрос разрешения не найден');
    if (actor && actor.id !== approval.target) fail(403, 'решение принадлежит координатору плана');
    if (!['allow_once', 'reject'].includes(decision)) fail(400, 'разрешены allow_once и reject');
    if (approval.state !== 'pending') {
      if (approval.decision !== decision) fail(409, 'у разрешения уже есть другое решение');
      return { id, state: approval.state, duplicate: true };
    }
    const session = sessions.find(approval.sessionId);
    if (!sessions.find(approval.target)?.delegateReadApprovals || !session?.plan || session.archived || !sessions.isRunning(session.id) ||
        session.plan.attemptId !== approval.attemptId || session.plan.revision !== approval.revision || session.turnCount !== approval.turn ||
        scheduler.assert({ ...session.plan, sessionId: session.id }).node.state !== 'running') fail(409, 'разрешение устарело');
    const permission = sessions.messages(session.id).find((message) => message.permission?.id === id)?.permission;
    if (!permission || permission.resolved) fail(409, 'провайдер больше не ожидает решения');
    const option = decision === 'allow_once' ? approvalOption(permission.options) : permission.options.find((item) => item.kind === 'reject_once' || item.id === 'reject');
    if (!option) fail(409, 'провайдер не предложил запрошенный вариант');
    const pending = { ...approval };
    Object.assign(approval, { state: 'recorded', decision, by: actor?.id ?? 'user', decidedAt: Date.now() });
    try { store.commitDb?.(); }
    catch (error) {
      // Провайдер ещё не получил ответ. Повтор должен заново записать решение.
      delegatedApprovals[id] = pending;
      throw error;
    }
    try {
      sessions.permission(session.id, { permissionId: id, optionId: option.id });
      approval.state = 'selected';
    } catch (error) {
      approval.state = 'unknown';
      store.save();
      throw error;
    }
    store.save();
    store.commitDb?.();
    return { id, state: approval.state };
  }

  function setApprovalDelegation(id, enabled) {
    const s = sessions.get(id);
    if (s.parentId || s.kind !== 'chat' || s.archived) fail(400, 'делегирование доступно в ведущем чате');
    if (!enabled) for (const approval of Object.values(delegatedApprovals)) {
      if (approval.target !== id || approval.state !== 'pending') continue;
      approval.state = 'owner_required';
      if (sessions.find(approval.sessionId)?.delegatedPermissionId === approval.id) sessions.update(approval.sessionId, { delegatedPermissionId: null });
    }
    return sessions.update(id, { delegateReadApprovals: enabled });
  }

  const approvalTools = [
    {
      name: 'approval_list',
      description: 'List single-use read permissions explicitly delegated to the coordinator.',
      inputSchema: obj({}),
      run: (_, c) => Object.values(delegatedApprovals).filter((entry) => !c || entry.target === c.id),
    },
    {
      name: 'resolve_approval',
      description: 'Accept once or reject a delegated read permission by exact approval ID.',
      inputSchema: obj({ approval_id: str('approval ID'), decision: str('allow_once | reject', { enum: ['allow_once', 'reject'] }) }, ['approval_id', 'decision']),
      run: (a, c) => resolveApproval(a.approval_id, a.decision, c),
    },
  ];

  return { approvalTools, setApprovalDelegation };
}
