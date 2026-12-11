import { freemem } from 'node:os';

const positiveLimit = (value, fallback) => Number.isInteger(value) && value >= 1 && value <= 50 ? value : fallback;
export const executionLimits = (policy = {}) => ({
  global: positiveLimit(policy.maxActiveWorkers, 4),
  task: policy.strategy === 'solo' ? 1 : positiveLimit(policy.maxWorkersPerTask, 3),
  checks: positiveLimit(policy.maxConcurrentChecks, 1),
});
const scopeOf = (scope) => typeof scope === 'function' ? scope() : scope;

// Provider turns and managed operations share execution slots; heavy operations also need a check slot.
export function createExecutionAdmission({ config, running, taskKey, canStart = () => true, freeBytes = freemem, onChange }) {
  const pending = new Map();
  const checks = new Map();
  let paused = false;
  let scheduled = false;
  let memoryTimer;
  let lowMemory = false;
  let lastView;

  function heavyCount() {
    return [...checks.values()].filter(check => check.heavy).length;
  }
  function stats() {
    const waiting = [...pending.values()];
    const activeWorkers = running().length;
    return { usedSlots: activeWorkers + checks.size, activeWorkers, activeOperations: checks.size, activeBuilds: heavyCount(),
      executionQueued: waiting.length, waitingForBuild: waiting.filter(r => r.reason === 'build').length,
      waitingForMemory: waiting.filter(r => r.reason === 'memory').length,
      waitReasons: Object.fromEntries(waiting.filter(r => r.ownerId && r.reason).map(r => [r.ownerId, r.reason])) };
  }
  function reason(request) {
    if (paused && !request.resuming) return 'paused';
    const scope = scopeOf(request.scope);
    const limits = executionLimits(config.orchestration);
    if (request.heavy && heavyCount() >= limits.checks) return 'build';
    if (scope || request.heavy !== undefined) {
      const active = [...running(), ...[...checks.values()].map(check => scopeOf(check.scope))];
      if (active.length >= limits.global || scope && active.filter(key => key === scope).length >= limits.task) return 'slot';
    }
    const configuredFloor = config.orchestration?.minFreeMemoryMiB;
    const floor = Number.isSafeInteger(configuredFloor) && configuredFloor > 0 ? configuredFloor : 0;
    if (floor && !request.resuming) {
      lowMemory = freeBytes() < (floor + (lowMemory ? 128 : 0)) * 1024 ** 2;
      if (lowMemory) return 'memory';
    } else if (!floor) lowMemory = false;
    if (request.session && !canStart(request.session)) return 'provider';
    return null;
  }
  function wake() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      let waitingMemory = false;
      for (const [id, request] of pending) {
        if (!request.valid()) {
          pending.delete(id);
          request.cancel?.();
          continue;
        }
        request.reason = reason(request);
        if (request.reason) {
          if (request.reason === 'memory') waitingMemory = true;
          continue;
        }
        pending.delete(id);
        request.start();
      }
      // Free host memory can recover without a harness event. Sample only while this gate is blocking a start.
      if (waitingMemory && !memoryTimer) {
        memoryTimer = setTimeout(() => { memoryTimer = null; wake(); }, 1000);
        memoryTimer.unref();
      } else if (!waitingMemory && memoryTimer) {
        clearTimeout(memoryTimer);
        memoryTimer = null;
      }
      if (onChange) {
        const view = stats();
        const key = JSON.stringify(view);
        if (key !== lastView) { lastView = key; onChange(view); }
      }
    });
  }
  function defer(id, request) {
    if (!pending.has(id)) pending.set(id, request);
    wake();
  }
  return {
    wake, stats,
    hasPending: () => pending.size > 0,
    isPaused: () => paused,
    setPaused(value) { paused = value; wake(); },
    activeChecks: () => checks.size,
    waiting: id => pending.has(id),
    cancel(id) {
      const request = pending.get(id);
      if (!request) return false;
      pending.delete(id);
      request.cancel?.();
      wake();
      return true;
    },
    cancelQueuedOperations() {
      for (const [id, request] of pending) {
        if (request.heavy === undefined) continue;
        pending.delete(id);
        request.cancel();
      }
      wake();
    },
    start(session, start, valid, granted) {
      if (granted) return true;
      const request = { session, ownerId: session.id, scope: () => taskKey(session), start, valid };
      if (!pending.size && !reason(request)) return true;
      defer(session.id, request);
      return false;
    },
    resume(session, valid, start) {
      return new Promise(resolve => defer(session.id, { ownerId: session.id, scope: () => taskKey(session), resuming: true, valid,
        start() { start(); resolve(); }, cancel: resolve }));
    },
    async runCheck(scope, id, valid, run, heavy = true, ownerId) {
      if (pending.has(id) || checks.has(id)) throw Object.assign(new Error('Операция уже ожидает или выполняется'), { status: 409 });
      const admitted = await new Promise(resolve => defer(id, { scope, heavy, valid, ownerId,
        start() { checks.set(id, { scope, heavy }); resolve(true); }, cancel: () => resolve(false) }));
      if (!admitted) throw Object.assign(new Error('Попытка проверки больше не активна'), { status: 409 });
      try {
        if (!valid()) throw Object.assign(new Error('Попытка проверки больше не активна'), { status: 409 });
        return await run();
      } finally { checks.delete(id); wake(); }
    },
  };
}

/** At most n async jobs at a time (git processes for many worktrees). */
export function limiter(n) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}
