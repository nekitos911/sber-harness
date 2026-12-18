import { sharesActivity } from './orchestration-activity.js';
import { mailClosed, mailId } from './orchestration-mail.js';

// At most one ordinary review and one warning per turn. No polling, transcript scans,
// command arguments, provider text or extra processes on the worker's hot path.
export function createWorkerSupervision({ sessions, teamMembership, teamMayMessage, mailMetadata,
  queueAgentMail, toolAllowed, releaseCall }) {
  const progress = new WeakMap();
  const checkpointId = (worker, warning) =>
    mailId('worker_checkpoint', worker.parentId, worker.id, worker.turnCount, worker.plan?.attemptId, warning);
  const active = worker => worker?.parentId && worker.role === 'worker' && sharesActivity(worker) && !mailClosed(worker) &&
    worker.status === 'running' && !worker.waitingFor && !sessions.workerReported(worker) && !worker.interrupted &&
    !worker.acpRecovery && !worker.turnClosing && !worker.startBlocked;
  function canSupervise(worker, owner, member) {
    if (!sharesActivity(owner) || mailClosed(owner) || owner === worker || owner.report || owner.interrupted ||
        owner.waitingFor || owner.startBlocked || owner.acpRecovery || owner.origin === 'cli' ||
        !toolAllowed('worker_inspect', owner) || !toolAllowed('send_message', owner)) return false;
    const lead = teamMembership(owner);
    if (!worker.plan && !member && !lead) return true;
    // Only supervision may look past an earlier turn's report. Keep ordinary mail permissions intact.
    return !!member?.node && lead?.plan === member.plan && !member.plan.settledAt &&
      teamMayMessage(worker.report ? { ...worker, report: null } : worker, member) && teamMayMessage(owner, lead);
  }
  sessions.hooks.workerCheckpointCurrent = (owner, item) => {
    const worker = sessions.find(item.from);
    const mail = item.agentMessage;
    if (!active(worker) || worker.parentId !== owner.id || worker.turnCount !== mail.expectedTurn ||
        (worker.taskId ?? null) !== mail.taskId || !canSupervise(worker, owner, teamMembership(worker))) return false;
    if (mail.status === 'stall' && worker.lastEventAt >= item.at) return false;
    const warning = mail.status === 'repeat' || mail.status === 'stall';
    return item.clientMessageId === checkpointId(worker, warning);
  };
  return function observe(worker, event, check) {
    if (!active(worker)) return;
    let state = progress.get(worker);
    if (!state || state.turn !== worker.turnCount || state.attempt !== worker.plan?.attemptId) {
      state = { turn: worker.turnCount, attempt: worker.plan?.attemptId, steps: 0 };
      progress.set(worker, state);
    }
    const warning = event === 'repeat' || event === 'stall';
    if (state.warned) return;
    if (!warning) {
      // Plan progress already streams through plan_status and the team panel.
      // Only a warning needs a separate turn for an actively supervised node.
      if (worker.plan) return;
      if (state.reviewed) return;
      state.steps++;
      if (state.steps < 4 || (state.steps < 12 && Date.now() - worker.turnStartedAt < 45000)) return;
    }
    const owner = sessions.find(worker.parentId);
    const member = teamMembership(worker);
    if (!canSupervise(worker, owner, member)) return;
    // A coordinator catching up with a full queue does not need repeated reminders.
    if (owner.queue?.some(m => m.agentMessage?.subtype === 'worker_checkpoint' && m.from === worker.id)) return;
    const id = checkpointId(worker, warning);
    if (sessions.readDelivery(owner.id, id)) return;
    const duration = check && (check.quietMs < 60000
      ? Math.max(1, Math.floor(check.quietMs / 1000)) + ' с' : Math.floor(check.quietMs / 60000) + ' мин');
    const reason = event === 'repeat' ? 'Повторяются действия с одинаковым результатом.'
      : check && worker.workerLiveness?.state === 'lost' ? 'Исходный процесс исполнителя не найден. Результат его команд нужно сверить.'
      : check && worker.workerLiveness?.state === 'unverifiable' ? 'Не удалось подтвердить состояние процесса. Завершение не доказано.'
      : check ? (check.toolRunning ? 'Инструмент не присылал обновлений' : 'Нет новых сообщений исполнителя') +
        ' ' + duration + '. Процесс работает.'
      : event === 'stall' ? 'Давно нет новых событий.' : 'Исполнитель завершил несколько шагов.';
    const metadata = mailMetadata(worker, 'message', 'worker_checkpoint', {
      expectedTurn: state.turn, priority: 'important', planRevision: member?.plan.revision, status: event,
    });
    const message = reason + ' Сверь ход ' + state.turn + ' с поручением через worker_inspect(' +
      JSON.stringify({ session_id: worker.id }) + '). ' + (check
        ? 'Проверь последнее действие и отчёт. Не останавливай работу и не повторяй команду только из-за паузы.'
        : 'Если работа идёт по плану, вмешательство не требуется.');
    try {
      queueAgentMail(owner, worker, message, metadata, id);
    } catch {
      // Observations are advisory. A failed delivery cannot fail a tool or finish the worker.
      if (!sessions.readDelivery(owner.id, id)) return;
    }
    state.reviewed = true;
    if (warning) state.warned = true;
    if (worker.awaitedBy === owner.id) releaseCall(owner, worker.id);
    return true;
  };
}
