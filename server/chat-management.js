import { createHash, randomUUID } from 'node:crypto';
import { fail, obj, redactAgentText, str, truncateBytes } from './orchestration-common.js';
import { retainedWorkSessions, workParents } from './session-retention.js';
import { sameChatScope } from './related-chats.js';

const actions = ['archive', 'restore', 'delete', 'hide', 'show'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unique = ids => Array.isArray(ids) && ids.length > 0 && ids.length <= 50 &&
  ids.every(id => typeof id === 'string' && id.length > 0 && id.length < 128) && new Set(ids).size === ids.length;
const title = s => truncateBytes(redactAgentText(String(s.title || s.id)).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, ' '), 200);
const stamp = s => digest([s.id, s.createdAt, s.workspaceId, s.parentId, s.taskId, s.plan, s.orchestrationPlan?.revision,
  s.title, s.archived, s.archivedAt, s.sidebarHidden, s.pinnedAt, s.status, s.turnCount, s.lastActivityAt, s.report?.at, s.workspaceArtifacts]);

export function createChatManagement({ sessions, store, allowed }) {
  const db = store.db;
  const source = owner => sessions.messages(owner.id).findLast(m => m.kind === 'user' && m.from === 'user' &&
    !m.agentMessage && !m.answerTo && m.deliveryState !== 'cancelled');
  function related(owner, s) {
    if (!s || s === owner || s.kind !== 'chat' || s.virtual || s.system || s.ephemeral || s.origin || s.blindReview ||
        s.independentReview || s.workflowVerifier || s.targetRepair || s.sddParticipant || s.sddImplementationOwner ||
        s.continuityRootId || s.continuedTo || !sessions.chatTrusted(s)) return false;
    if (s.parentId) return s.parentId === owner.id && s.role === 'worker';
    return sameChatScope(owner, s.archived ? { ...s, archived: false } : s);
  }

  function blocked(s, held, action) {
    if (s.status === 'running' || s.stopping || s.turnClosing || s.bgShells?.length || s.revive?.due ||
        s.startRetryAt || sessions.isRunning(s.id) || sessions.cliLive(s.id) || sessions.hooks.claimHeldOnRemoval?.(s)) return 'Идёт работа';
    if (s.waitingFor || s.pendingQuestion || s.openQuestionCount || s.deferredQuestionCount || s.queue?.length || s.queued) return 'Есть вопрос или очередь';
    if (s.interrupted || s.acpRecovery && !s.acpRecovery.cancelled || s.startBlocked || s.reconciliation ||
        db.acpInFlight?.[s.id] || db.headlessInFlight?.[s.id] || db.steerInFlight?.[s.id]) return 'Нужна сверка';
    if (action === 'restore') return s.archived ? null : 'Чат уже открыт';
    if (action === 'show') return s.sidebarHidden && !s.archived ? null : 'Чат уже виден или находится в архиве';
    if (s.pinnedAt) return 'Чат закреплён';
    if (action === 'hide') return s.sidebarHidden || s.archived ? 'Чат уже скрыт' : null;
    if (action === 'archive' && s.archived) return 'Чат уже в архиве';
    if (held.has(s.id)) return 'Чат нужен незавершённой задаче или плану';
    if (s.plan) {
      const plan = db.orchestrationPlans?.[s.plan.planId];
      const node = plan?.nodes.find(n => n.id === s.plan.nodeId);
      if (!plan?.settledAt || !node || node.sessionId !== s.id || node.attemptId !== s.plan.attemptId ||
          node.unknown || node.recovery) return 'Чат связан с попыткой плана';
    }
    if (action === 'delete' && db.sessions.some(child => workParents(child).includes(s.id))) return 'У чата есть дочерние сессии';
    return null;
  }

  function describe(s, held, action) {
    const reason = blocked(s, held, action);
    return { id: s.id, title: title(s), kind: s.parentId ? 'worker' : 'chat', status: s.status,
      archived: !!s.archived, hidden: !!s.sidebarHidden, lastActivityAt: s.lastActivityAt ?? null, ...(s.taskId && { taskId: s.taskId }),
      ...(s.plan && { nodeId: s.plan.nodeId }), ...(reason && { blocked: reason }) };
  }
  const actionTool = {
    name: 'manage_chats',
    description: 'List your direct workers and ordinary chats in this project. On human request propose archive, restore, delete, hide or show using exact session_ids. Use hide to remove a finished worker from the sidebar while preserving its plan. The user must confirm in Harness. Never use a shell or answer_question for confirmation. A proposal is not success.',
    inputSchema: obj({ action: str('operation', { enum: ['list', ...actions, 'status'] }),
      scope: str('filter for list', { enum: ['workers', 'chats', 'all'] }),
      query: str('part of a title, task or session ID', { maxLength: 160 }),
      offset: { type: 'integer', minimum: 0 }, archived: { type: 'boolean' },
      session_ids: { type: 'array', minItems: 1, maxItems: 50, items: str('exact session ID') } }, ['action']),
    run(args, owner) {
      if (!allowed(owner) || !sessions.isRunning(owner.id) || owner.stopping || owner.interrupted || owner.startBlocked) {
        fail(403, 'Управление чатами доступно ведущему чату в активном ходе.');
      }
      const user = sessions.activeUserRequest(owner.id);
      if (!user) {
        fail(409, 'Нужен текущий запрос пользователя в ведущем чате.');
      }
      const previous = owner.chatManagement;
      if (args.action === 'status') return previous ? { id: previous.id, state: previous.state, result: previous.result } : { state: 'none' };
      const held = retainedWorkSessions(db, { explicit: true });
      if (args.action === 'list') {
        const q = args.query?.trim().toLowerCase();
        const matches = db.sessions.filter(s => (args.archived === undefined || !!s.archived === args.archived) &&
          (!args.scope || args.scope === 'all' || (args.scope === 'workers') === !!s.parentId) && related(owner, s) &&
          (!q || [s.id, s.taskId, s.plan?.nodeId, title(s)].some(text => text?.toLowerCase().includes(q))))
          .sort((a,b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || a.id.localeCompare(b.id));
        const start = args.offset ?? 0;
        return { total: matches.length, items: matches.slice(start, start + 50).map(s => describe(s, held, s.archived ? 'restore' : 'archive')),
          nextOffset: start + 50 < matches.length ? start + 50 : null };
      }
      if (!actions.includes(args.action) || !unique(args.session_ids)) fail(400, 'Выберите точные ID чатов из manage_chats(list).');
      const key = digest([user.id, args.action, [...args.session_ids].sort()]);
      if (previous?.key === key) return { id: previous.id, state: previous.state, result: previous.result, duplicate: true };
      if (previous?.sourceId === user.id && previous.state === 'pending') fail(409, 'В этом чате уже есть предложение. Дождитесь решения пользователя.');
      const targets = args.session_ids.map(id => sessions.find(id));
      if (!targets.every(s => related(owner, s))) fail(403, 'Один из чатов недоступен. Сверьте список через manage_chats.');
      const items = targets.map(s => ({ ...describe(s, held, args.action), stamp: stamp(s) }));
      const excluded = items.filter(item => item.blocked).map(({ id, blocked }) => ({ id, reason: blocked }));
      if (items.length === excluded.length) return { state: 'blocked', excluded,
        ...(['delete','archive'].includes(args.action) && { next: 'Завершённых исполнителей, нужных плану, можно скрыть действием hide без удаления истории.' }) };
      const proposal = { id: randomUUID(), key, state: 'pending', action: args.action, sourceId: user.id,
        at: Date.now(), items };
      owner.chatManagement = proposal;
      try { store.commitDb(); } catch (e) { owner.chatManagement = previous; throw e; }
      sessions.update(owner.id, {});
      return { id: proposal.id, state: 'pending', eligible: items.length - excluded.length, excluded,
        next: 'Карточка готова. Пользователь сам выберет чаты и подтвердит действие. Закончи ход без опроса.' };
    },
  };
  function decide(owner, { proposalId, decision, sessionIds }) {
    const p = owner.chatManagement;
    if (!p || p.id !== proposalId) fail(409, 'Предложение устарело.');
    const key = digest([decision, Array.isArray(sessionIds) ? [...sessionIds].sort() : null]);
    if (p.state !== 'pending') {
      if (p.decisionKey === key && p.result) return p.result;
      fail(409, 'Это предложение уже закрыто.');
    }
    if (!['apply', 'cancel'].includes(decision)) fail(400, 'Выберите действие.');
    const selected = decision === 'apply' ? sessionIds : [];
    if (decision === 'apply') {
      if (!unique(selected)) fail(400, 'Выберите хотя бы один чат.');
      if (!allowed(owner) || source(owner)?.id !== p.sourceId || owner.queue?.some(item => item.from === 'user') ||
          Date.now() - p.at > 30 * 60000) fail(409, 'Запрос устарел. Запросите новый список.');
      const held = retainedWorkSessions(db, { explicit: true });
      for (const id of selected) {
        const row = p.items.find(item => item.id === id);
        const s = sessions.find(id);
        if (!row || row.blocked || !related(owner, s) || row.stamp !== stamp(s) || blocked(s, held, p.action)) {
          fail(409, 'Состояние выбранных чатов изменилось. Ничего не применено. Обновите список.');
        }
      }
    }
    const result = { state: decision === 'apply' ? 'applied' : 'cancelled', action: p.action, completed: [], failed: [] };
    p.decisionKey = key;
    p.state = 'applying';
    try { store.commitDb(); } catch (e) { p.state = 'pending'; delete p.decisionKey; throw e; }
    for (const id of selected) {
      try {
        if (p.action === 'delete') sessions.remove(id);
        else if (p.action === 'hide' || p.action === 'show') sessions.update(id, { sidebarHidden: p.action === 'hide' });
        else sessions.archive(id, p.action === 'archive', { source: 'management' });
        result.completed.push(id);
      } catch { result.failed.push(id); }
    }
    if (result.failed.length) result.state = 'partial';
    owner.chatManagement = { id: p.id, key: p.key, sourceId: p.sourceId, state: result.state, decisionKey: key, result };
    store.commitDb();
    sessions.update(owner.id, {});
    const action = { archive: 'В архив перенесено', restore: 'Из архива возвращено', delete: 'Удалено', hide: 'Скрыто', show: 'Показано' }[p.action];
    sessions.note(owner.id, decision === 'apply' ? action + ' чатов: ' + result.completed.length +
      (result.failed.length ? '. Требуют сверки: ' + result.failed.length : '') : 'Управление чатами отменено.');
    return result;
  }
  return { actionTool, decide };
}
