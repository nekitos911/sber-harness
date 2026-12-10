const positiveLimit = (value, fallback) => Number.isInteger(value) && value >= 1 && value <= 50 ? value : fallback;
export const executionLimits = (policy = {}) => ({
  global: positiveLimit(policy.maxActiveWorkers, 4),
  task: policy.strategy === 'solo' ? 1 : positiveLimit(policy.maxWorkersPerTask, 3),
});
const scopeOf = (scope) => typeof scope === 'function' ? scope() : scope;

// A shared admission gate for real provider turns and scheduler checks. The session outbox remains the queue of record.
export function createExecutionAdmission({ config, running, taskKey }) {
  const pending = new Map();
  const checks = new Map();
  let scheduled = false;

  function hasCapacity(scope) {
    const active = [...running(), ...[...checks.values()].map(scopeOf)];
    const { global, task } = executionLimits(config.orchestration);
    return active.length < global && active.filter((key) => key === scope).length < task;
  }

  function wake() {
    if (scheduled || !pending.size) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      for (const [id, request] of pending) {
        if (!request.valid()) {
          pending.delete(id);
          request.cancel?.();
          continue;
        }
        if (!hasCapacity(scopeOf(request.scope))) continue;
        pending.delete(id);
        request.start();
      }
    });
  }

  function defer(id, scope, start, valid, cancel) {
    if (!pending.has(id)) pending.set(id, { scope, start, valid, cancel });
    wake();
  }

  return {
    wake,
    waiting: (id) => pending.has(id),
    cancel(id) {
      const request = pending.get(id);
      if (!request) return false;
      pending.delete(id);
      request.cancel?.();
      wake();
      return true;
    },
    start(session, start, valid, granted) {
      const scope = taskKey(session);
      if (!scope || granted) return true;
      if (!pending.size && hasCapacity(scope)) return true;
      defer(session.id, () => taskKey(session), start, valid);
      return false;
    },
    resume(session, valid, start) {
      return new Promise((resolve) => defer(session.id, () => taskKey(session), () => {
        start();
        resolve();
      }, valid, resolve));
    },
    async runCheck(scope, id, valid, run) {
      const admitted = await new Promise((resolve) => defer(id, scope, () => {
        checks.set(id, scope);
        resolve(true);
      }, valid, () => resolve(false)));
      if (!admitted) throw Object.assign(new Error('Попытка проверки больше не активна'), { status: 409 });
      try { return await run(); }
      finally { checks.delete(id); wake(); }
    },
  };
}
