import { createHash } from 'node:crypto';
import { redactAgentText } from './orchestration-common.js';

const statuses = new Set(['pending', 'in_progress', 'completed', 'cancelled']);
const isOpen = step => step?.status === 'pending' || step?.status === 'in_progress';
const credentials = /\b(?:(?:gh[pousr]_|github_pat_|glpat-)[\w-]+|sk-(?:live-|proj-)?[\w-]{16,}|AKIA[A-Z\d]{16})\b/g;
const secretOption = /(--(?:password|passwd|passphrase|token|secret|api[-_]?key)\s+|\b(?:client[-_]?secret|passwd|passphrase)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;}]+)/gi;
const prefix = (text, max) => text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
const fullTextHashes = new WeakMap();

// Some providers ask for a decision in their final prose instead of opening
// a question card. A reminder must never act as the answer to that request.
export function asksForDecision(text) {
  const end = String(text ?? '').slice(-4000)
    .replace(/^\s*(```|~~~)[^\n]*\n[\s\S]*?^\s*\1.*$/gm, '')
    .replace(/^\s*>.*$/gm, '').replace(/[*_`]/g, '');
  const lines = end.split(/\n|[.!?]\s+|\s[—–-]\s+(?=(?:жду|ожидаю|дождусь)\s)/iu)
    .map(line => line.trim().replace(/^(?:\d+[.)]|[-•])\s+/, ''));
  return lines.some(line =>
    /^(?:жду|ожидаю|дождусь) (?:от (?:тебя|вас) |(?:вашего|твоего) )?(?:подтверждения|разрешения|решения|выбора)(?!\p{L})/iu.test(line) ||
    /^(?:жду|ожидаю) (?:(?:вашего|твоего) ответа|(?:вашего |твоего )?уточнения)(?!\p{L})/iu.test(line) ||
    /^(?:пожалуйста,?\s+)?(?:уточни(?:те)?|подтверди(?:те)?)(?!\p{L})/iu.test(line) ||
    /^(?:скажи(?:те)?|напиши(?:те)?|ответь(?:те)?)\s+[«"“'](?:делай|да|продолжай|ок|подтверждаю)[»"”']/iu.test(line) ||
    /^(?:что выбирае(?:шь|те)|какой вариант выбирае(?:шь|те))/iu.test(line) ||
    /^(?:please confirm (?:before|whether|that)|(?:i(?:'m| am) )?waiting for your (?:approval|confirmation|decision))/i.test(line));
}

export function acceptedTeamPlan(team) {
  return !!team?.settledAt && team.nodes.length > 0 && team.nodes.every(n => n.state === 'accepted' &&
    !n.unknown && !n.waitReason && !n.recovery && !['unknown', 'text_conflict', 'checks_failed'].includes(n.integrationOutcome?.kind) &&
    !n.mcpRequirements?.some(f => f.verdict === 'failed'));
}

// Advice cannot change a checkbox. Only a provider receipt can settle it.
export function planReviewHint(session) {
  const left = session.planOpen?.length;
  if (!left || session.plan || session.parentId || session.investigationOnly ||
      session.workflowVerifier || session.blindReview || session.sddParticipant || session.acpRecovery) return '';
  const team = session.orchestrationPlan;
  if (team) {
    if (team.owner !== session.id || !acceptedTeamPlan(team) || session.planProgress?.updatedAt > team.settledAt) return '';
    return 'Сверь личный план с ответом пользователя и принятыми отчётами. Обнови весь список через todo_write со стабильными id до итогового ответа. ' +
      'Приёмка команды не закрывает личные шаги. Отметь completed только подтверждённые пункты. Уточнение не означает согласия. ' +
      'Для сверки не запускай исполнителей, не повторяй команды, внешние действия и уже отправленный итог.';
  }
  return 'В прежнем плане осталось шагов — ' + left + '. После уточнения обнови весь список через todo_write со стабильными id до итогового ответа. ' +
    'Если работа уже сделана, используй подтверждённые результаты, не повторяй команды. Отметь выполненные пункты completed, отменённые cancelled. ' +
    'При нехватке контекста сверь поручение и ответы через read_chat_history(scope="requirements"). ' +
    'Выдели текущий шаг и продолжи только оставшуюся разрешённую работу. Не возобновляй отменённое.';
}

function stepText(content) {
  // Redact before shortening: a truncated credential can evade detection.
  const line = content.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().replace(/\b(Bearer|Basic)\s+/gi, '$1 ');
  return redactAgentText(line)
    .replace(secretOption, '$1[скрыто]').replace(credentials, '[скрыто]');
}

function sameText(step, previous) {
  if (step.text !== previous?.text) return false;
  // After restart the first matching preview re-establishes the in-memory comparison.
  const hash = fullTextHashes.get(step);
  if (hash && !fullTextHashes.has(previous)) fullTextHashes.set(previous, hash);
  return fullTextHashes.get(previous) === hash;
}

/** Apply one complete ACP plan or the todos of a successfully finished todo_write. */
export function notePlan(session, entries) {
  if (!Array.isArray(entries)) return false;
  if (!entries.length) {
    if (!session.planProgress && !session.planOpen?.length && !session.planNudged) return false;
    session.planOpen = [];
    delete session.planProgress;
    delete session.planNudged;
    return true;
  }

  const steps = [];
  for (const entry of entries) {
    if (typeof entry?.content !== 'string' || typeof entry.status !== 'string') return false;
    const raw = entry.status.trim().toLowerCase();
    const status = raw === 'done' ? 'completed' : raw;
    if (!statuses.has(status)) return false;
    const text = stepText(entry.content);
    if (!text) return false;
    const step = { text, status };
    if (text.length > 2000) {
      fullTextHashes.set(step, createHash('sha256').update(text).digest('hex'));
      step.text = prefix(text, 1999) + '…';
    }
    steps.push(step);
  }

  const previous = session.planProgress?.legacy ? undefined : session.planProgress;
  const turn = session.turnCount ?? 0;
  const open = steps.filter(isOpen).map(step => prefix(step.text, 200));
  const samePlan = previous?.steps?.length === steps.length && steps.every((step, i) => sameText(step, previous.steps[i]));
  if (samePlan && previous.turn === turn && !previous.needsReview &&
      steps.every((step, i) => step.status === previous.steps[i].status) &&
      session.planOpen?.length === open.length && open.every((text, i) => text === session.planOpen[i])) return false;

  const revision = samePlan ? previous.revision : (previous?.revision ?? 0) + 1;
  session.planOpen = open;
  session.planProgress = { revision, turn, updatedAt: Date.now(), steps };
  return true;
}

/** An accepted clarification can invalidate the plan even if its next update is identical. */
export function markPlanForReview(session) {
  if (!session.planProgress && Array.isArray(session.planOpen) && session.planOpen.length) {
    if (!notePlan(session, session.planOpen.map(content => ({ content, status: 'pending' })))) return false;
    session.planProgress.legacy = true;
    session.planProgress.revision = 0;
  }
  const plan = session.planProgress;
  if (!Array.isArray(plan?.steps) || !plan.steps.some(isOpen) || (plan.needsReview && !session.planNudged)) return false;
  session.planProgress = { ...plan, needsReview: true };
  delete session.planNudged;
  return true;
}
