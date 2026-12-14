import { createHash } from 'node:crypto';
import { redactAgentText } from './orchestration-common.js';

const statuses = new Set(['pending', 'in_progress', 'completed', 'cancelled']);
const isOpen = step => step?.status === 'pending' || step?.status === 'in_progress';
const credentials = /\b(?:(?:gh[pousr]_|github_pat_|glpat-)[\w-]+|sk-(?:live-|proj-)?[\w-]{16,}|AKIA[A-Z\d]{16})\b/g;
const secretOption = /(--(?:password|passwd|passphrase|token|secret|api[-_]?key)\s+|\b(?:client[-_]?secret|passwd|passphrase)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;}]+)/gi;
const prefix = (text, max) => text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
const fullTextHashes = new WeakMap();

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
