import { createHmac, randomUUID } from 'node:crypto';
import { createResourceMonitor } from './resource-monitor.js';
import { pendingMutations } from './integrations/mutations.js';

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

export function createRuntimeControl({ store, config, sessions, getUrl, shutdown }) {
  const { db } = store;
  const instanceId = randomUUID();
  const currentPlans = () => Object.values(db.orchestrationPlans ?? {}).filter(plan => !plan.settledAt);
  const pendingNodes = plans => plans.reduce((total, plan) => total + plan.nodes.filter(node => node.state === 'pending').length, 0);
  const resources = createResourceMonitor(() => ({ ...sessions.resourceState(), waiting: pendingNodes(currentPlans()) }));
  let mode = db.runtimePaused ? 'paused' : 'running';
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
    close: () => clearInterval(timer),
    register(route) {
      route('GET', '/api/runtime/resources', ({ req }) => {
        if (!local(req)) fail(403, 'Ресурсы доступны только локальному владельцу');
        return resources();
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
      if (pathname.startsWith('/api/runtime/') || method === 'GET') return call();
      if (mode === 'shutting_down') fail(409, 'Harness останавливается');
      if (mode === 'draining' && !req.harnessActor && !/\/(answer|permission|resolve|stop|cancel)$/.test(pathname) &&
          !pathname.startsWith('/api/notifications/') && !pathname.startsWith('/api/recovery/') &&
          !(pathname.endsWith('/messages') && body?.intent === 'clarification')) {
        fail(409, 'Harness завершает принятую работу. Отмените ожидание для новой задачи.');
      }
      requests++;
      try { return await call(); } finally { requests--; }
    },
  };
}
