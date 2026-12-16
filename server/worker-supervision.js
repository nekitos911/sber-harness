import { sharesActivity } from './orchestration-activity.js';
import { mailClosed, mailId } from './orchestration-mail.js';

// At most one ordinary review and one warning per turn. No polling, transcript scans,
// command arguments, provider text or extra processes on the worker's hot path.
export function createWorkerSupervision({ sessions, teamMembership, teamMayMessage, mailMetadata,
  queueAgentMail, toolAllowed, releaseCall }) {
  const progress = new WeakMap();
  return function observe(worker, event) {
    if (!worker.parentId || worker.role !== 'worker' || !sharesActivity(worker) || mailClosed(worker) ||
        worker.status !== 'running' || worker.waitingFor || worker.report || worker.interrupted ||
        worker.acpRecovery || worker.turnClosing || worker.startBlocked) return;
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
    if (!sharesActivity(owner) || mailClosed(owner) || owner === worker || owner.report || owner.interrupted ||
        owner.waitingFor || owner.startBlocked || owner.acpRecovery || owner.origin === 'cli' ||
        !toolAllowed('worker_inspect', owner) || !toolAllowed('send_message', owner)) return;
    const member = teamMembership(worker);
    const lead = teamMembership(owner);
    if (worker.plan || member || lead) {
      if (!member?.node || lead?.plan !== member.plan || member.plan.settledAt ||
          !teamMayMessage(worker, member) || !teamMayMessage(owner, lead)) return;
    }
    // A coordinator catching up with a full queue does not need repeated reminders.
    if (owner.queue?.some(m => m.agentMessage?.subtype === 'worker_checkpoint' && m.from === worker.id)) return;
    const id = mailId('worker_checkpoint', owner.id, worker.id, state.turn, state.attempt, warning);
    if (sessions.readDelivery(owner.id, id)) return;
    const reason = event === 'repeat' ? 'Повторяются действия с одинаковым результатом.'
      : event === 'stall' ? 'Давно нет новых событий.' : 'Исполнитель завершил несколько шагов.';
    const metadata = mailMetadata(worker, 'message', 'worker_checkpoint', {
      expectedTurn: state.turn, priority: 'important', planRevision: member?.plan.revision, status: event,
    });
    const message = reason + ' Сверь ход ' + state.turn + ' с поручением через worker_inspect. ' +
      'Если работа идёт по плану, вмешательство не требуется.';
    try {
      queueAgentMail(owner, worker, message, metadata, id);
    } catch {
      // Observations are advisory. A failed delivery cannot fail a tool or finish the worker.
      if (!sessions.readDelivery(owner.id, id)) return;
    }
    state.reviewed = true;
    if (warning) state.warned = true;
    if (worker.awaitedBy === owner.id) releaseCall(owner, worker.id);
  };
}
