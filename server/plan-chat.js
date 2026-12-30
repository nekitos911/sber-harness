import { deliveryKey } from './delivery.js';
import { fail } from './orchestration-common.js';

export function matchesPlanAttempt(worker, node) {
  const { nodeId, revision, attemptId } = worker.plan;
  return node.id === nodeId && node.sessionId === worker.id && node.attemptId === attemptId &&
    node.attemptRevision === revision && node.workspaceId === worker.workspaceId &&
    (!node.agent || node.agent === worker.agent) && (!node.taskId || node.taskId === worker.taskId);
}

export function planDeliveryFields(receipt) {
  return {
    ...(receipt?.planDelivery && { planDelivery: receipt.planDelivery }),
    ...(receipt?.coordinatorSessionId && { coordinatorSessionId: receipt.coordinatorSessionId }),
    ...(receipt?.coordinatorAccepted && { coordinatorAccepted: true }),
  };
}

// Persist unread mail and notes before dropping them from the executable queue.
export function createPlanInbox({ store, bus, newId, runtime, emit, hooks, deliveryRecords, settleDeliveryItems }) {
  const db = store.db;
  function writePlanInput(s, fields) {
    const existing = store.messages(s.id).find(message => message.queueId === fields.queueId);
    const message = { id: newId('m', 5), sessionId: s.id, at: Date.now(), tool: null, turn: runtime(s.id).turn,
      ...existing, ...fields };
    return store.putMessage(s.id, message);
  }

  function publishPlanInput(s, msg) {
    bus.send({ t: 'msg', sessionId: s.id, msg, position: store.messageIndex(s.id, msg.id) });
  }

  function preserveUnreadPlanInputs(s) {
    // Frozen attempts cannot consume ordinary agent mail either. Answers and
    // reports have separate delivery protocols and must not be reclassified.
    const inputs = s.queue.filter(item => item.from === 'user' ? item.planUserInput && !item.planConversation :
      item.agentMessage?.kind === 'message' && item.agentMessage.senderSessionId === item.from &&
      !item.answerTo && !item.report && !item.questionWake &&
      (!item.recorded || item.clientMessageId && deliveryRecords(s.id)[deliveryKey(item.clientMessageId)]?.state === 'queued'));
    if (!inputs.length) return;
    const records = deliveryRecords(s.id);
    const coordinatorSessionId = db.orchestrationPlans?.[s.plan.planId]?.owner ?? s.parentId;
    const fields = { planDelivery: 'not_received', coordinatorSessionId };
    const oldQueue = s.queue;
    const prior = new Map();
    const messages = [];
    try {
      for (const item of inputs) {
        const key = item.clientMessageId && deliveryKey(item.clientMessageId);
        const receipt = key && records[key];
        if (receipt && receipt.state !== 'queued') continue;
        messages.push(writePlanInput(s, { kind: 'user', from: item.from, text: item.text, queueId: item.id, clientMessageId: item.clientMessageId,
          ...(item.agentMessage && { agentMessage: item.agentMessage, teamIntent: 'message', at: item.at }),
          ...(item.displayText && { displayText: item.displayText }), ...(item.reply && { reply: item.reply }),
          ...planDeliveryFields(receipt), ...fields, deliveryState: 'not_received' }));
        if (receipt) prior.set(key, receipt);
      }
      store.commitTranscript(s.id);
      for (const [key, receipt] of prior) records[key] = { ...receipt, ...fields, state: 'not_received' };
      s.queue = oldQueue.filter(item => !inputs.includes(item));
      s.queued = s.queue.length;
      store.commitDb();
    } catch {
      for (const [key, receipt] of prior) records[key] = receipt;
      s.queue = oldQueue;
      s.queued = oldQueue.length;
      return;
    }
    for (const msg of messages) publishPlanInput(s, msg);
    emit(s);
  }

  function closePlanReplies(s, { teamStop = false } = {}) {
    if (!s.plan || !s.queue?.length || (!teamStop && !hooks.frozenPlanAttempt?.(s))) return;
    // Only the mail already queued at Stop loses its right to start a new
    // conversation. Keep that decision on the item even if storage retries.
    if (teamStop) {
      for (const item of s.queue) if (item.from === 'user') delete item.planConversation;
    }
    preserveUnreadPlanInputs(s);
    const stale = s.queue.filter(item => {
      if (!item.answerTo || item.from === 'user' || item.from !== s.parentId || item.agentMessage?.subtype !== 'addressed_answer') return false;
      const q = store.messages(s.id).find(m => m.id === item.answerTo)?.question;
      return q?.authority?.kind === 'coordination' && q.attemptId === s.plan.attemptId &&
        q.answeredBy === item.from && q.answerDelivery === 'queued';
    });
    if (!stale.length) return;
    settleDeliveryItems(s.id, stale, 'cancelled');
    s.queue = s.queue.filter(item => !stale.includes(item));
    s.queued = s.queue.length;
    store.flush();
    emit(s);
  }

  function finishPlanNote(s, clientMessageId) {
    const sid = s.id;
    const key = deliveryKey(clientMessageId);
    const records = deliveryRecords(sid);
    const receipt = records[key];
    if (receipt?.pendingPlanNote) {
      const { pendingPlanNote, ...rest } = receipt;
      let message;
      try {
        message = writePlanInput(s, { ...pendingPlanNote, ...planDeliveryFields(receipt), planDelivery: 'note' });
        store.commitTranscript(sid);
        records[key] = { ...rest, state: 'completed', planDelivery: 'note' };
        store.commitDb();
      } catch {
        records[key] = receipt;
        fail(503, 'Заметка принята. Повторите отправку, чтобы завершить сохранение в истории.');
      }
      publishPlanInput(s, message);
    } else if (s.plan && hooks.frozenPlanAttempt?.(s)) {
      preserveUnreadPlanInputs(s);
    }
  }
  return { closePlanReplies, finishPlanNote };
}

// Route a new conversation, a note, or a request to revise the plan.
export function createPlanChat({ store, sessions, scheduler, native, nativeWork, newId, mailId, teamMembership, deliverConversation }) {
  const db = store.db;
  // Recheck the exact attempt at dispatch. A user message may have waited in
  // the queue while the assignment ended, was replaced or the plan was closed.
  function planChatMode(worker) {
    const { planId, nodeId, revision, attemptId } = worker.plan;
    const plan = db.orchestrationPlans[planId] ?? db.closedTeamPlans?.[planId]?.plan;
    if (!plan || plan.id !== planId || !worker.parentId || plan.owner !== worker.parentId ||
        !attemptId || !revision || !worker.workspaceId || worker.role !== 'worker') return;
    const same = n => matchesPlanAttempt(worker, n);
    const node = plan.nodes.find(same) ?? plan.history?.flatMap(h => h.nodes).find(same);
    if (!node || node.unknown || node.recovery) return;
    if (['accepted', 'failed', 'blocked', 'cancelled'].includes(node.state)) return 'conversation';
    if (scheduler.get(planId, nodeId)?.node === node && ['running', 'verifying'].includes(node.state)) {
      return worker.report || worker.status === 'stopped' || worker.turnFlags?.conversation ? 'conversation' : 'assignment';
    }
  }
  sessions.hooks.planChatMode = planChatMode;

  function forwardPlanClarification(plan, event) {
    if (event.forwarded) return;
    const owner = sessions.find(plan.owner);
    const worker = sessions.find(event.workerId);
    if (!owner || !worker || worker.continuedTo || worker.continuityRootId || owner.continuedTo || owner.continuityRootId) return;
    const receipt = sessions.readDelivery(worker.id, event.clientMessageId, event.routeKey)?.receipt;
    if (!receipt || receipt.state === 'cancelled') return;
    const text = `[harness] Уточнение пользователя в чате ${worker.id}, узел ${event.nodeId}, сообщение ${receipt.id}, ревизия плана ${event.revision}.\n` +
      `Пересмотри затронутые узлы в рамках утверждённой работы. Уточнение само по себе не даёт разрешения на смену области, публикацию или перезапуск исполнителя.\n\n${event.text}`;
    try {
      for (const node of plan.nodes) {
        if (node.clarification !== event.id || !event.affected.includes(node.id)) continue;
        const current = node.sessionId && sessions.find(node.sessionId);
        if (nativeWork(current)) native.invalidateForClarification(current, plan.id, event.revision);
      }
      if (nativeWork(owner)) native.invalidateForClarification(owner, plan.id, event.revision);
      const sent = sessions.readDelivery(owner.id, event.id, event.routeKey) ??
        sessions.deliver(owner.id, { from: 'harness', text, internalDeliveryId: event.id, routeKey: event.routeKey,
          report: owner.archived || owner.status === 'stopped' });
      if (sent.receipt || sent.recorded) {
        event.forwarded = true;
        store.save();
      }
    } catch { /* the saved addressed event is retried at startup */ }
  }

  function userPlanMessage(worker, input) {
    const meta = { ...worker.plan, sessionId: worker.id };
    const intent = input.intent ?? 'conversation';
    const clientMessageId = input.clientMessageId ?? newId('u', 8);
    const deliveryMode = input.deliveryMode ?? 'steer';
    if (!['queue', 'steer'].includes(deliveryMode)) fail(400, 'deliveryMode: нужно queue или steer');
    const keyFor = kind => mailId('plan-user-input', meta.planId, meta.attemptId, kind);
    // Older clients omitted intent on both active messages and saved notes.
    // A replay must finish that receipt, never turn a note into a new prompt.
    const routeKey = input.intent == null && sessions.readDelivery(worker.id, clientMessageId, keyFor('info'))
      ? keyFor('info') : keyFor(intent);
    const args = { ...input, clientMessageId, deliveryMode, routeKey };
    const prior = sessions.readDelivery(worker.id, clientMessageId);
    const eventId = mailId('user-clarification', worker.id, clientMessageId, meta.attemptId);
    if (prior) {
      const replay = sessions.recordUserRequest(worker.id, { ...args, replayOnly: true });
      if (replay.receipt.state === 'cancelled') return replay;
      const plan = db.orchestrationPlans[meta.planId];
      const event = intent === 'clarification' && plan?.clarifications?.[eventId];
      if (event) forwardPlanClarification(plan, event);
      return sessions.finishPlanNote(worker.id, clientMessageId);
    }
    if (intent === 'conversation') {
      const mode = planChatMode(worker);
      if (!mode) fail(409, 'Сначала сверьте состояние и принадлежность попытки');
      const deliver = () => sessions.deliver(worker.id, { ...args, from: 'user', humanSteer: true, planUserInput: intent,
        planReceiptFields: { coordinatorSessionId: worker.parentId } });
      return mode === 'assignment' ? deliver() : deliverConversation(worker, teamMembership(worker), deliver, { manual: true });
    }
    const { plan, node } = scheduler.assert(meta);
    const inProgress = ['running', 'verifying'].includes(node.state);
    const active = inProgress && !worker.report;
    if (!active && input.cut) fail(409, 'У завершённого узла нет хода для прерывания');
    let event = plan.clarifications?.[eventId];
    if (event && (event.text !== input.text || event.routeKey !== routeKey)) fail(409, 'Уточнение уже принято с другим содержимым');
    let commitPlanInput;
    const planReceiptFields = { coordinatorSessionId: plan.owner };
    if (intent === 'clarification') {
      if (!event && !inProgress && node.state !== 'accepted') fail(409, 'Попытка узла уже завершена. Обратитесь к координатору');
      planReceiptFields.coordinatorAccepted = true;
      if (!event) commitPlanInput = () => {
        event = scheduler.clarify(meta, {
          id: eventId, workerId: worker.id, nodeId: node.id, attemptId: meta.attemptId, clientMessageId, routeKey, text: input.text,
        });
      };
    }
    Object.assign(args, { planReceiptFields, commitPlanInput });
    const result = !active
      ? sessions.recordUserRequest(worker.id, { ...args, stagePlanNote: true })
      : sessions.deliver(worker.id, { ...args, from: 'user', humanSteer: true, planUserInput: intent });
    if (intent === 'clarification' && event) forwardPlanClarification(plan, event);
    return active ? result : sessions.finishPlanNote(worker.id, clientMessageId);
  }
  return { forwardPlanClarification, userPlanMessage };
}
