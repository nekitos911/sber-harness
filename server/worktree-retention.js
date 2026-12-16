import { fail } from './route-validation.js';

const HOUR = 60 * 60_000;
export const DAY = 24 * HOUR;
const DEFAULTS = Object.freeze({ enabled: false, merged: true, unchanged: false, inactive: true, days: 5, includeAgentTrees: true });
const FIELDS = Object.keys(DEFAULTS);

function validRules(body) {
  return body && Object.keys(body).length === FIELDS.length && FIELDS.every(key => Object.hasOwn(body, key) &&
    (key === 'days' ? Number.isInteger(body[key]) && body[key] >= 1 && body[key] <= 3650 : typeof body[key] === 'boolean'));
}

export function createWorktreeRetention({ store, cleanup, now = () => Date.now() }) {
  const saved = store.db.worktreeRetention;
  let rules = saved && validRules(saved.rules) ? saved.rules : DEFAULTS;
  let running = false;
  let state = {
    lastRunAt: saved?.lastRunAt ?? null,
    nextRunAt: rules.enabled ? Number.isFinite(saved?.nextRunAt) ? saved.nextRunAt : now() + HOUR : null,
    lastRemoved: saved?.lastRemoved ?? 0,
    lastSkipped: saved?.lastSkipped ?? 0,
  };
  const view = () => ({ ...rules, ...state, running });
  const snapshot = () => {
    const policy = rules;
    return { policy, current: () => rules === policy };
  };
  const save = (nextRules, nextState) => {
    const previous = store.db.worktreeRetention;
    store.db.worktreeRetention = { rules: nextRules, ...nextState };
    try { store.commitDb(); }
    catch (error) {
      if (previous === undefined) delete store.db.worktreeRetention;
      else store.db.worktreeRetention = previous;
      throw error;
    }
    rules = nextRules;
    state = nextState;
  };

  return {
    view,
    update(body) {
      if (!validRules(body)) fail(400, 'Передайте шесть полей правил очистки. Срок — целое число от 1 до 3650 дней');
      if (FIELDS.some(key => body[key] !== rules[key])) {
        const nextRunAt = body.enabled ? rules.enabled ? state.nextRunAt : now() + HOUR : null;
        save({ ...body }, { ...state, nextRunAt });
      }
      return view();
    },
    candidates(body) {
      if (!body || Array.isArray(body) || typeof body !== 'object' || Object.keys(body).length) fail(400, 'Нужно пустое тело запроса {}');
      return cleanup.candidates(snapshot());
    },
    async runDue() {
      if (!rules.enabled || running || now() < state.nextRunAt) return;
      const started = now();
      running = true;
      try {
        const request = snapshot();
        save(rules, { ...state, lastRunAt: started, nextRunAt: started + HOUR, lastRemoved: 0, lastSkipped: 0 });
        const { rows } = await cleanup.cleanDue(request);
        const lastRemoved = rows.filter(row => row.outcome === 'removed').length;
        save(rules, { ...state, lastRemoved, lastSkipped: rows.length - lastRemoved });
      } catch (error) {
        console.error('[worktree retention]', error.message);
      } finally {
        running = false;
      }
    },
  };
}
