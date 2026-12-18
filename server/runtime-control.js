import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { createResourceMonitor } from './resource-monitor.js';
import { memoryBudgetBytes } from './execution-admission.js';
import { accessError } from './access-errors.js';
import { pendingMutations } from './integrations/mutations.js';
import { isAlive } from './runner.js';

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

export function readRuntimeRecord(dataDir) {
  try { return JSON.parse(readFileSync(path.join(dataDir, 'server.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
}

export async function readRuntimeHealth(dataDir, record, { challenge, timeoutMs = 6000 } = {}) {
  if (!localOrigin(record?.url) || !Number.isSafeInteger(record.pid) || record.pid <= 0) return null;
  const signal = AbortSignal.timeout(timeoutMs);
  let health;
  try {
    const url = record.url + '/api/health' + (challenge ? '?challenge=' + challenge : '');
    const response = await fetch(url, { redirect: 'error', signal });
    health = await response.json();
  } catch { /* Recheck ownership even if the old listener disconnected. */ }
  const current = readRuntimeRecord(dataDir);
  if (!current) return null;
  if (current.pid !== record.pid || current.url !== record.url) {
    throw new Error('Сервер изменился во время проверки. Повторите проверку состояния.');
  }
  if (signal.aborted && isAlive(record.pid)) {
    throw new DOMException('Фоновый процесс Harness не ответил вовремя. Повторите проверку состояния.', 'TimeoutError');
  }
  return health?.ok === true && health.pid === record.pid ? health : null;
}

export function runtimeProof(token, challenge, { pid, instanceId, dataDir, url }) {
  return createHmac('sha256', token).update(JSON.stringify(['runtime-v1', challenge, pid, instanceId, dataDir, url])).digest('hex');
}

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const local = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && !req.harnessActor;

export function createRuntimeControl({ store, config, sessions, getUrl, shutdown, resourceOptions, hasUpdateActivity, updateProbesAvailable }) {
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
    if (measuringUntil !== null) return performance.now() < measuringUntil ? 'memory_sample' : false;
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
    return 'memory_sample';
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
  let reads = 0;
  let jsonRequests = 0;
  let stopping = false;
  let updating = false;
  let storageError = null;
  const identity = () => ({ pid: process.pid, instanceId, dataDir: config.dataDir, url: getUrl() });
  const supportsUpdateHandoff = () => typeof hasUpdateActivity === 'function' &&
    typeof store.hasPendingWrites === 'function' && (updateProbesAvailable?.() ?? true);

  function status(withNotifications = false) {
    const receipts = pendingMutations(config);
    // A confirmed shutdown can detach durable observers. Ordinary shutdown and drain must keep them alive.
    const activeSessions = new Set(sessions.activeRuntimeSessions({ includeObservers: mode !== 'shutting_down' }));
    const execution = sessions.executionStats();
    const active = requests + activeSessions.size + execution.activeOperations + receipts.filter(r => r.active).length;
    const chats = db.sessions.filter(s => !s.archived);
    const queued = chats.reduce((total, s) => total + (s.queue?.length ?? 0), 0);
    const activeAgents = chats.filter(s => s.kind === 'chat' && !s.virtual && s.status === 'running' && activeSessions.has(s.id)).length;
    // An idle interactive prompt still owns a live PTY. Never infer that it can be killed.
    const activeTerminals = chats.filter(s => s.kind === 'terminal' && activeSessions.has(s.id))
      .map(s => ({ id: s.id, pid: s.pid ?? null }));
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
      else if (activeTerminals.length) blockedReason = terminalBlocker(activeTerminals);
      else if (chats.some(s => s.bgShells?.length)) blockedReason = 'Ожидается завершение фоновой команды';
      else if (unknown) blockedReason = 'Требуется сверка результата операции';
      else if (!active && execution.waitingForMemory) blockedReason = 'Ожидается свободная память для принятой работы';
      else if (!active && execution.executionQueued) blockedReason = 'Принятая операция ожидает допуска';
      else if (!active && plan) blockedReason = 'Ожидается завершение принятого плана';
      else if (!active && chats.some(s => s.revive?.due || s.startRetryAt || s.acpRecovery)) blockedReason = 'Ожидается восстановление исполнителя';
      else if (!active && queued) blockedReason = 'В очереди остаются сообщения';
    }
    return { ...identity(), mode, active, queued, unknown, blockedReason, activeAgents, activeTerminals, acceptedGoals, waitingTasks, waitingForUser, ...execution,
      attention: db.notifications.filter(n => !n.read).length,
      ...(withNotifications && { notifications: db.notifications.slice(-50).reverse().map(({ id, kind, text, sessionId, taskId, read }) =>
        ({ id, kind, text, sessionId, taskId, read })) }) };
  }

  function terminalBlocker(terminals) {
    return `Открытых терминалов — ${terminals.length}. Проверьте их в меню «Ресурсы → Терминалы».`;
  }

  function updateBlocker() {
    if (closed || mode === 'draining') return 'Harness уже завершает работу';
    const state = status();
    if (state.activeTerminals.length && state.active === state.activeTerminals.length) return terminalBlocker(state.activeTerminals);
    if (state.active || reads || jsonRequests || measuringUntil !== null || state.activeWorkers || state.executionQueued ||
        state.waitingForMemory || state.waitingForBuild) return 'Есть активные операции или работа ожидает допуска';
    const autoResume = config.recovery?.autoResume;
    const chatById = new Map(db.sessions.map(s => [s.id, s]));
    const canResume = s => s && !s.archived && !s.stopping && s.status !== 'stopped';
    const reconciliation = s => s.startBlocked === 'reconciliation' || s.interrupted?.reason === 'unknown_result' ||
      s.interrupted?.reason === 'unknown_delivery' || s.acpRecovery?.reason === 'unknown_delivery';
    const planWork = currentPlans().some(plan => {
      const owner = chatById.get(plan.owner);
      return plan.nodes.some(node => {
        if (['dispatching', 'running', 'verifying'].includes(node.state)) return true;
        if (node.state === 'recovering') {
          const worker = chatById.get(node.sessionId);
          if (!autoResume || !canResume(owner) || !canResume(worker) || worker.workerLiveness?.state === 'unverifiable') return false;
          // A confirmed native verification can permit recovery even after an unknown result.
          return !reconciliation(worker) || (worker.interrupted?.reason === 'unknown_result' && !worker.acpRecovery &&
            db.nativeWorkflows?.[worker.id]?.verification?.passed === true);
        }
        return node.state === 'pending' && !node.clarification && node.waitReason !== 'required_mcp' &&
          config.orchestration?.strategy !== 'plan' && canResume(owner) &&
          !(node.access === 'write' && reconciliation(owner)) &&
          (node.dependencies ?? []).every(id => plan.nodes.some(dep => dep.id === id && dep.state === 'accepted'));
      });
    });
    const sddReplay = Object.entries(db.sddCycles ?? {}).some(([id, cycle]) => {
      const owner = chatById.get(id);
      if (!owner || owner.archived) return false;
      if (['author', 'repair'].includes(cycle.phase) && cycle.notice && canResume(owner) && !reconciliation(owner)) {
        return !sessions.readDelivery?.(id, `sdd-${cycle.cycle}-${cycle.notice.stage}-${cycle.round ?? 1}`);
      }
      const implementation = chatById.get(cycle.implementationId);
      return cycle.phase === 'done' && cycle.implementationText && canResume(implementation) &&
        !reconciliation(implementation) && !sessions.readDelivery?.(implementation.id, `sdd-${cycle.cycle}-implementation`);
    });
    if (planWork || sddReplay || db.tasks?.some(task => task.checks?.state === 'running' ||
        (task.review?.state === 'reviewing' && canResume(chatById.get(task.review.reviewerSessionId)) &&
          !reconciliation(chatById.get(task.review.reviewerSessionId))))) {
      return 'Ожидается завершение принятого плана или проверки';
    }
    if (db.sessions.some(s => !s.archived && (
      s.status === 'running' || s.stopping || s.turnClosing || s.waitingFor || s.pendingQuestion || s.openQuestionCount ||
      s.bgShells?.length || (canResume(s) && !reconciliation(s) && (s.queue?.length || s.revive?.due || s.startRetryAt ||
        s.startRetryNotBefore > Date.now() || (s.interrupted && !s.interrupted.dismissedAt))) ||
      (s.acpRecovery && !s.acpRecovery.cancelled && (s.acpRecovery.state === 'running' || s.acpRecovery.resumePreparing ||
        (autoResume && s.status !== 'stopped' && s.acpRecovery.state === 'required' &&
          s.acpRecovery.reason === 'session_terminated' && !s.acpRecovery.attemptId)))
    ))) return 'Ожидается завершение работы, ответа или восстановления';
    if ([db.acpInFlight, db.headlessInFlight, db.steerInFlight].some(records => Object.keys(records ?? {}).length)) {
      return 'Ожидается сверка незавершённой операции';
    }
    // Both probes are synchronous and read-only. An unavailable probe cannot certify quiescence.
    if (!supportsUpdateHandoff() || hasUpdateActivity() !== false) return 'Фоновая работа не подтверждена как завершённая';
    if (store.hasPendingWrites() !== false) return 'Ожидается сохранение данных';
    return null;
  }

  function finish(forUpdate = false) {
    if (stopping) return;
    // Surface write failures before dismissing the operator's last connection.
    try { store.checkpoint(); }
    catch (error) {
      if (forUpdate) fail(409, 'Не удалось сохранить данные перед обновлением');
      throw error;
    }
    storageError = null;
    stopping = true;
    updating = forUpdate;
    mode = 'shutting_down';
    sessions.pauseExecution(true);
    clearInterval(timer);
    const closeRuntime = () => shutdown().catch(error => console.error('[runtime] shutdown', error));
    // Close background timers before the event loop can start a new poll after the idle check.
    if (forUpdate) queueMicrotask(closeRuntime);
    else setImmediate(closeRuntime);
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
    if (Object.hasOwn(body, 'forUpdate')) {
      if (action !== 'shutdown' || typeof body.forUpdate !== 'boolean') fail(400, 'Некорректный параметр forUpdate');
      if (body.forUpdate) {
        if (Object.hasOwn(body, 'stopActive') || Object.hasOwn(body, 'confirmed')) {
          fail(400, 'Обновление допускает только штатную остановку');
        }
        const blocked = updateBlocker();
        if (blocked) fail(409, blocked);
        finish(true);
        return status();
      }
    }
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
    beginJsonRequest() {
      if (updating) fail(409, 'Harness останавливается');
      jsonRequests++;
      return () => { jsonRequests--; };
    },
    register(route) {
      route('GET', '/api/runtime/resources', ({ req }) => {
        if (!local(req)) fail(403, 'Ресурсы доступны только локальному владельцу');
        return resources().then(async sample => {
          // OS samples can be cached across a change in the queue. A scan
          // started for admission also wakes the queue when it completes.
          if (measurement) await awaitMeasurement();
          const { workers, acp, checks, executionQueued, lostTerminals } = sessions.resourceState();
          return { ...sample, workers, acp, checks, executionQueued, lostTerminals, waiting: pendingNodes(currentPlans()) };
        });
      });
      route('POST', '/api/runtime/terminals/stop', ({ req, body }) => {
        if (!local(req) || req.headers?.['x-harness-session'] !== undefined) fail(403, 'Управление доступно только локальному владельцу');
        if (closed || stopping || updating || mode === 'shutting_down') fail(409, 'Harness останавливается');
        try { return sessions.stopTerminals(body); }
        finally { resources.invalidate(); }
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
        return { ...status(query.notifications === '1'), updateHandoff: supportsUpdateHandoff() };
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
      const runtimeRoute = pathname.startsWith('/api/runtime/');
      if (updating && (!runtimeRoute || pathname === '/api/runtime/resources')) fail(409, 'Harness останавливается');
      if (runtimeRoute && pathname !== '/api/runtime/resources') return call();
      if (method === 'GET') {
        reads++;
        try { return await call(); }
        finally { reads--; }
      }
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
