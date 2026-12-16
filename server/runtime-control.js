import { createHmac, randomUUID } from 'node:crypto';
import { writeSync } from 'node:fs';
import { createResourceMonitor } from './resource-monitor.js';
import { memoryBudgetBytes } from './execution-admission.js';
import { accessError } from './access-errors.js';
import { pendingMutations } from './integrations/mutations.js';

// Attach only in the standalone server. Do not intercept errors, log
// exception text, touch the database, or schedule work on the way out.
export function monitorRuntimeExit() {
  let reason = 'exit';
  process.once('uncaughtExceptionMonitor', (error, origin) => {
    let kind = 'unknown';
    try {
      for (const type of [TypeError, RangeError, SyntaxError, ReferenceError, Error]) {
        if (error instanceof type) { kind = type.name; break; }
      }
    } catch { /* an arbitrary thrown value need not allow inspection */ }
    reason = (origin === 'unhandledRejection' ? 'rejection ' : 'exception ') + kind;
  });
  process.once('exit', code => {
    try { writeSync(2, '[runtime-exit] ' + reason + ' code=' + (Number.isInteger(code) ? code : '?') + '\n'); }
    catch { /* a missing log must not interfere with shutdown */ }
  });
  return event => {
    if (['shutdown', 'startup-failed', 'SIGINT', 'SIGTERM'].includes(event)) reason = event;
  };
}

export function localOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
        url.port && url.origin === value) return url.origin;
  } catch {}
  return null;
}

export function runtimeProof(token, challenge, { pid, instanceId, dataDir, url }) {
  return createHmac('sha256', token).update(JSON.stringify(['runtime-v1', challenge, pid, instanceId, dataDir, url])).digest('hex');
}

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const local = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && !req.harnessActor;

export function createRuntimeControl({ store, config, sessions, getUrl, shutdown, resourceOptions }) {
  const { db } = store;
  const instanceId = randomUUID();
  const currentPlans = () => Object.values(db.orchestrationPlans ?? {}).filter(plan => !plan.settledAt);
  const pendingNodes = plans => plans.reduce((total, plan) => total + plan.nodes.filter(node => node.state === 'pending').length, 0);
  const budgetMiB = () => config.orchestration?.memoryBudgetMiB ?? 0;
  const resources = createResourceMonitor(() => ({ ...sessions.resourceState(), waiting: pendingNodes(currentPlans()) }),
    { ...resourceOptions, budgetMiB });
  let closed = false, measuringUntil = null, measurement;
  // Only an actual admission request can start a scan. The idle ACP timer just reads the last fresh result.
  if (sessions.hooks) sessions.hooks.budgetPressure = demand => {
    if (closed) return false;
    const sample = resources.current();
    if (sample) return sample.memoryBudgetExceeded;
    if (!demand) return false;
    // Slow OS accounting may finish later for the UI. Never hold a start on a hung collector.
    if (measuringUntil !== null) return performance.now() < measuringUntil;
    if (!budgetMiB() && !sessions.hasResourceChildren()) {
      try { return process.memoryUsage.rss() >= memoryBudgetBytes(0); }
      catch (error) { if (!accessError(error)) throw error; return false; }
    }
    measuringUntil = performance.now() + 2000;
    measurement = resources(true).then(result => {
      measuringUntil = null;
      if (closed) return;
      if (result.memoryBudgetExceeded) sessions.refreshAcpPool();
      sessions.wakeExecution();
    }, () => { measuringUntil = null; });
    return true;
  };
  let mode = db.runtimePaused ? 'paused' : 'running';
  async function awaitMeasurement() {
    let timer;
    try {
      await Promise.race([measurement, new Promise(resolve => { timer = setTimeout(resolve, 1000); })]);
    } finally { clearTimeout(timer); }
  }
  let timer;
  let requests = 0;
  let stopping = false;
  let storageError = null;
  const identity = () => ({ pid: process.pid, instanceId, dataDir: config.dataDir, url: getUrl() });

  function status(withNotifications = false) {
    const receipts = pendingMutations(config);
    // A confirmed shutdown can detach durable observers. Ordinary shutdown and drain must keep them alive.
    const activeSessions = new Set(sessions.activeRuntimeSessions({ includeObservers: mode !== 'shutting_down' }));
    const execution = sessions.executionStats();
    const active = requests + activeSessions.size + execution.activeOperations + receipts.filter(r => r.active).length;
    const chats = db.sessions.filter(s => !s.archived);
    const queued = chats.reduce((total, s) => total + (s.queue?.length ?? 0), 0);
    const activeAgents = chats.filter(s => s.kind === 'chat' && !s.virtual && s.status === 'running' && activeSessions.has(s.id)).length;
    const admittedPlans = currentPlans();
    const acceptedGoals = admittedPlans.reduce((total, plan) => total + plan.nodes.length, 0);
    const waitingTasks = pendingNodes(admittedPlans);
    const waitingForUser = chats.filter(s => s.waitingFor === 'answer' || s.waitingFor === 'permission' || s.openQuestionCount > 0).length;
    const unknown = receipts.filter(r => !r.active).length + chats.filter(s => s.interrupted?.reason === 'unknown_result' ||
      s.acpRecovery?.reason === 'unknown_delivery' || s.startBlocked === 'reconciliation' ||
      Object.values(db.deliveryBySession?.[s.id] ?? {}).some(record => record.state === 'unknown_delivery')).length;
    const plan = Object.values(db.orchestrationPlans ?? {}).some(p => !p.settledAt);
    let blockedReason = storageError;
    if (!blockedReason && mode === 'draining') {
      if (chats.some(s => s.waitingFor)) blockedReason = 'Ожидается ответ или разрешение';
      else if (chats.some(s => s.kind === 'terminal' && activeSessions.has(s.id))) blockedReason = 'Открыт терминал';
      else if (chats.some(s => s.bgShells?.length)) blockedReason = 'Ожидается завершение фоновой команды';
      else if (unknown) blockedReason = 'Требуется сверка результата операции';
      else if (!active && execution.waitingForMemory) blockedReason = 'Ожидается свободная память для принятой работы';
      else if (!active && execution.executionQueued) blockedReason = 'Принятая операция ожидает допуска';
      else if (!active && plan) blockedReason = 'Ожидается завершение принятого плана';
      else if (!active && chats.some(s => s.revive?.due || s.startRetryAt || s.acpRecovery)) blockedReason = 'Ожидается восстановление исполнителя';
      else if (!active && queued) blockedReason = 'В очереди остаются сообщения';
    }
    return { ...identity(), mode, active, queued, unknown, blockedReason, activeAgents, acceptedGoals, waitingTasks, waitingForUser, ...execution,
      attention: db.notifications.filter(n => !n.read).length,
      ...(withNotifications && { notifications: db.notifications.slice(-50).reverse().map(({ id, kind, text, sessionId, taskId, read }) =>
        ({ id, kind, text, sessionId, taskId, read })) }) };
  }

  function finish() {
    if (stopping) return;
    // Surface write failures before dismissing the operator's last connection.
    store.checkpoint();
    stopping = true;
    mode = 'shutting_down';
    sessions.pauseExecution(true);
    clearInterval(timer);
    setImmediate(() => shutdown().catch(error => console.error('[runtime] shutdown', error)));
  }
  function tick() {
    try {
      const state = status();
      if (!state.active && !state.blockedReason) finish();
    } catch (error) {
      storageError = error.message;
      clearInterval(timer);
      mode = 'paused';
      sessions.pauseExecution(true);
    }
  }
  function monitor() {
    clearInterval(timer);
    timer = setInterval(tick, 500);
    timer.unref();
  }
  function setPause(value) {
    const previous = db.runtimePaused;
    db.runtimePaused = value;
    try { store.commitDb(); }
    catch (error) { db.runtimePaused = previous; throw error; }
    sessions.pauseExecution(value);
  }
  function control(action, body) {
    if (body?.instanceId !== instanceId) fail(409, 'Экземпляр Harness изменился. Обновите статус.');
    if (mode === 'shutting_down' || stopping) fail(409, 'Harness останавливается');
    storageError = null;
    if (action === 'shutdown') {
      if (body.stopActive === true && body.confirmed !== true) fail(400, 'Требуется подтверждение остановки активной работы');
      const state = status();
      if (state.active && body.stopActive !== true) fail(409, 'Есть активная работа. Дождитесь её или подтвердите остановку.');
      if (state.active) {
        setPause(true);
        mode = 'shutting_down';
        sessions.cancelQueuedOperations();
        try { for (const id of sessions.activeRuntimeSessions({ includeObservers: false })) sessions.stop(id, { shutdown: true }); }
        catch (error) { mode = 'paused'; throw error; }
        monitor();
      } else finish();
    } else if (action === 'drain') {
      mode = 'draining';
      // Resume live admission while retaining the pause preference for cancellation and restart.
      sessions.pauseExecution(false);
      monitor();
    } else if (action === 'cancel-drain') {
      if (mode !== 'draining') fail(409, 'Ожидание завершения не включено');
      clearInterval(timer);
      mode = db.runtimePaused ? 'paused' : 'running';
      sessions.pauseExecution(!!db.runtimePaused);
    } else {
      setPause(action === 'pause');
      clearInterval(timer);
      mode = db.runtimePaused ? 'paused' : 'running';
    }
    return status();
  }
  return {
    identity,
    close() { closed = true; clearInterval(timer); },
    register(route) {
      route('GET', '/api/runtime/resources', ({ req }) => {
        if (!local(req)) fail(403, 'Ресурсы доступны только локальному владельцу');
        return resources().then(async sample => {
          // OS samples can be cached across a change in the queue. A scan
          // started for admission also wakes the queue when it completes.
          if (measurement) await awaitMeasurement();
          const { workers, acp, checks, executionQueued } = sessions.resourceState();
          return { ...sample, workers, acp, checks, executionQueued, waiting: pendingNodes(currentPlans()) };
        });
      });
      route('POST', '/api/runtime/reclaim-memory', ({ req }) => {
        if (!local(req)) fail(403, 'Управление доступно только локальному владельцу');
        if (closed || stopping || mode === 'shutting_down') fail(409, 'Harness останавливается');
        const released = sessions.reclaimMemory();
        resources.invalidate();
        sessions.wakeExecution();
        return released;
      });
      route('GET', '/api/runtime/status', ({ req, query }) => {
        if (!local(req)) fail(403, 'Управление доступно только локальному владельцу');
        return status(query.notifications === '1');
      });
      for (const action of ['pause', 'resume', 'drain', 'cancel-drain', 'shutdown']) {
        route('POST', '/api/runtime/' + action, ({ req, body }) => {
          if (!local(req)) fail(403, 'Управление доступно только локальному владельцу');
          return control(action, body);
        });
      }
    },
    async run(pathname, method, req, body, call) {
      // An internal wake can start a turn without a corresponding HTTP submission.
      // Order reads and follow-ups for that chat behind the same pending measurement.
      if (measuringUntil !== null) {
        const chat = /^\/api\/sessions\/([^/]+)\/messages$/.exec(pathname);
        const sid = chat ? decodeURIComponent(chat[1]) : pathname === '/api/agent/worker_done' && req.headers['x-harness-session'];
        if (sid && sessions.executionQueued(sid)) await awaitMeasurement();
      }
      if (pathname.startsWith('/api/runtime/') || method === 'GET') return call();
      if (mode === 'shutting_down') fail(409, 'Harness останавливается');
      if (body?.manualSend === true && !local(req)) fail(403, 'Ручная отправка доступна только локальному владельцу');
      if (mode === 'draining' && !req.harnessActor && !/\/(answer|permission|resolve|stop|cancel)$/.test(pathname) &&
          !pathname.startsWith('/api/notifications/') && !pathname.startsWith('/api/recovery/') &&
          !(pathname.endsWith('/messages') && body?.intent === 'clarification')) {
        fail(409, 'Harness завершает принятую работу. Отмените ожидание для новой задачи.');
      }
      requests++;
      try {
        const result = await call();
        // A cold measurement is not a decision to queue. Let its admission microtask
        // run before acknowledging a launch, without delaying Stop or waiting for free RAM.
        if (method === 'POST' && measuringUntil !== null &&
            (result?.queued === true || sessions.executionQueued(result?.sessionId ?? result?.session?.id ?? result?.id) ||
              sessions.executionQueued(req.headers['x-harness-session']))) {
          await awaitMeasurement();
        }
        return result;
      } finally { requests--; }
    },
  };
}
