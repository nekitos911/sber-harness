import os from 'node:os';
import { accessError } from './access-errors.js';

const MiB = 1024 ** 2;
function counter(read) {
  try { return read(); }
  catch (error) {
    if (!accessError(error)) throw error;
    return null;
  }
}
const memoryCapacity = () => Math.min(counter(os.totalmem) || Infinity, counter(() => process.constrainedMemory?.()) || Infinity);
export const validMemoryBudget = value => value === 0 || Number.isInteger(value) && value >= 512 && value <= 262144;

export function memoryBudgetBytes(value) {
  if (value && validMemoryBudget(value)) return value * MiB;
  const capacityMiB = Math.floor(memoryCapacity() / (3 * 256 * MiB)) * 256;
  return Math.max(512, Math.min(8192, 1024 + (counter(os.availableParallelism) ?? 1) * 512, capacityMiB)) * MiB;
}

const positiveLimit = value => Number.isInteger(value) && value >= 1 && value <= 50 ? value : undefined;
const scopeOf = (scope) => typeof scope === 'function' ? scope() : scope;

function defaultWorkers() {
  const gib = memoryCapacity() / 1024 ** 3;
  const cpu = counter(os.availableParallelism) ?? 1;
  if (gib <= 4 || cpu <= 2) return 1;
  if (gib <= 8 || cpu <= 4) return 2;
  return 4;
}

export function executionLimits(policy = {}) {
  const global = positiveLimit(policy.maxActiveWorkers);
  const task = positiveLimit(policy.maxWorkersPerTask);
  const fallback = global && task ? undefined : defaultWorkers();
  return {
    global: global ?? fallback,
    task: policy.strategy === 'solo' ? 1 : task ?? Math.min(3, fallback),
    checks: positiveLimit(policy.maxConcurrentChecks) ?? 1,
  };
}

// The same pressure latch governs cold starts, managed commands and reclaimable ACP connections.
export function createMemoryPressure(configuredFloor = () => 0,
  freeBytes = () => process.availableMemory?.() ?? os.freemem(),
  totalBytes = memoryCapacity) {
  let low = false;
  return () => {
    const floor = configuredFloor();
    const available = counter(freeBytes);
    if (!Number.isFinite(available) || available < 0) return low = false;
    const emergency = Math.min(512 * MiB, counter(totalBytes) * 0.08);
    const reserve = Number.isSafeInteger(floor) && floor > 0 ? floor * MiB : 0;
    low = available < Math.max(emergency, reserve) + (low ? 128 * MiB : 0);
    return low;
  };
}

// Provider turns and managed operations share execution slots; heavy operations also need a check slot.
export function createExecutionAdmission({ config, running, taskKey, canStart = () => true, manualInput, freeBytes,
  memoryPressure = createMemoryPressure(() => config.orchestration?.minFreeMemoryMiB, freeBytes), onChange }) {
  const pending = new Map();
  const checks = new Map();
  let progressStarts = 0;
  let paused = false;
  let scheduled = false;
  let memoryTimer;
  let lastView;

  function heavyCount() {
    return [...checks.values()].filter(check => check.heavy).length;
  }
  function stats() {
    const waiting = [...pending.values()];
    const activeWorkers = running().length;
    const reasons = waiting.filter(r => r.ownerId && r.reason);
    const memorySampleWaits = reasons.filter(r => r.reason === 'memory_sample').map(r => r.ownerId);
    return { usedSlots: activeWorkers + checks.size, activeWorkers, activeOperations: checks.size, activeBuilds: heavyCount(),
      executionQueued: waiting.length, waitingForBuild: waiting.filter(r => r.reason === 'build').length,
      waitingForMemory: waiting.filter(r => r.reason === 'memory').length,
      waitReasons: Object.fromEntries(reasons.filter(r => r.reason !== 'memory_sample').map(r => [r.ownerId, r.reason])),
      ...(memorySampleWaits.length && { memorySampleWaits }) };
  }
  function reason(request, pass = {}) {
    if (paused && !request.resuming && !(request.session && manualInput?.(request.session))) return 'paused';
    const scope = scopeOf(request.scope);
    const limits = executionLimits(config.orchestration);
    if (request.heavy && heavyCount() >= limits.checks) return 'build';
    if (scope || request.heavy !== undefined) {
      const active = pass.active ??= [...running(), ...[...checks.values()].map(check => scopeOf(check.scope))];
      if (active.length >= limits.global || scope && active.filter(key => key === scope).length >= limits.task) return 'slot';
    }
    const pressure = !request.resuming && memoryPressure();
    if (pressure) return pressure === 'memory_sample' ? pressure : 'memory';
    if (request.session) {
      const allowed = canStart(request.session);
      if (allowed === 'memory') return 'memory';
      if (!allowed) return 'provider';
    }
    return null;
  }
  function wake() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      let retryMemory = false;
      const pass = {};
      // Let a waiting lead's child run and return its result before opening more teams.
      // Fall back to FIFO after two waves so a continuous stream of work cannot starve a new lead.
      const queue = [...pending];
      const hasLead = queue.some(([, request]) => request.lead);
      if (!hasLead) progressStarts = 0;
      const progressFirst = !hasLead || progressStarts < 2 * executionLimits(config.orchestration).global;
      if (progressFirst && queue.length > 1) {
        const priority = r => r.resuming || r.session?.role === 'reviewer' || r.heavy !== undefined ? 0 : r.lead ? 2 : 1;
        queue.sort(([, a], [, b]) => priority(a) - priority(b));
      }
      for (const [id, request] of queue) {
        if (pending.get(id) !== request) continue;
        if (!request.valid()) {
          pending.delete(id);
          request.cancel?.();
          continue;
        }
        request.reason = reason(request, pass);
        if (request.reason) {
          if (request.reason === 'memory' || request.reason === 'memory_sample') retryMemory = true;
          continue;
        }
        pending.delete(id);
        if (request.lead) progressStarts = 0;
        else if (hasLead) progressStarts++;
        request.start();
        pass.active = null; // a synchronous start can consume a slot or move its scope
      }
      // Host memory can recover without an event, and a pending sample has an admission deadline.
      if (retryMemory && !memoryTimer) {
        memoryTimer = setTimeout(() => { memoryTimer = null; wake(); }, 1000);
        memoryTimer.unref();
      } else if (!retryMemory && memoryTimer) {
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
    // A turn can finish and enqueue its successor before wake() drops its stale resume.
    const previous = pending.get(id);
    if (previous && !previous.valid()) {
      pending.delete(id);
      previous.cancel?.();
    }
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
    waitReason: id => pending.get(id)?.reason,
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
    start(session, start, valid, granted, lead = false) {
      if (granted) return true;
      const request = { session, ownerId: session.id, scope: () => taskKey(session, lead), start, valid, lead };
      if (!pending.size) {
        request.reason = reason(request);
        if (!request.reason) return true;
      }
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
