import { managedDelivery } from './tasks.js';
import { importTasks, importIssue, transitionTask, getExternal, getTransitions, importChildren, syncColumn } from './integrations/tasks.js';
import { check, fail, pick } from './route-validation.js';

export function registerTaskRoutes({ route, config, store, bus, tasks, mcp, orch, wss }) {
  const { db } = store;

  // ---- tracker sync ----
  let tasksProblem = null;
  let syncing = null;
  let syncTimer = null;
  let closed = false;
  let activeUpdates = 0;
  async function trackUpdate(fn) {
    if (closed) fail(409, 'Harness останавливается');
    activeUpdates++;
    try { return await fn(); }
    finally { activeUpdates--; }
  }
  const syncStatus = () => ({
    tasksCheckedAt: db.prefs?.tasksCheckedAt || 0, tasksProblem, tasksSyncing: !!syncing,
  });
  function runSync() {
    if (closed) fail(409, 'Harness останавливается');
    if (syncing) return syncing;
    syncing = importTasks({ config, mcp, tasks })
      .then((r) => {
        tasksProblem = null;
        (db.prefs ??= {}).tasksCheckedAt = Date.now();
        store.save();
        return r;
      }, (e) => {
        if (e.status !== 501) tasksProblem = { error: e.message, at: Date.now() };
        throw e;
      })
      .finally(() => { syncing = null; bus.send({ t: 'tracker.sync', status: syncStatus() }); });
    bus.send({ t: 'tracker.sync', status: syncStatus() });
    return syncing;
  }
  function scheduleSync() {
    clearInterval(syncTimer);
    if (closed) return;
    const cfg = config.integrations.tasks;
    const sec = Number(cfg?.refreshSec) || 0;
    if (!cfg?.enabled || sec <= 0) return;
    // only while a UI is connected; importTasks updates (and so broadcasts) changed tasks only
    syncTimer = setInterval(() => { if (!closed && wss.clients.size > 0) runSync().catch(() => {}); }, Math.max(sec, 10) * 1000);
    syncTimer.unref?.();
  }

  /** Tracker writes are explicit and never silent: a failure keeps the board as is, logs ⚠ on the task and notifies. */
  async function trackerWrite(task, what, fn) {
    try {
      await fn();
    } catch (e) {
      tasks.addLog(task.id, 'harness', `⚠ Трекер: не удалось (${what}): ${e.message}`, 'tracker_transition', { error: e.message });
      orch.notify({ kind: 'error', taskId: task.id, text: `${tasks.key(task)}: трекер — не удалось (${what}): ${e.message}` });
    }
  }

  const tracksTracker = (task) => !!(config.integrations.tasks?.enabled && task?.externalId);

  function syncMove(task, before, column = task.status) {
    if (config.board?.moveSyncsTracker && before !== task.status && tracksTracker(task)) {
      trackUpdate(() => trackerWrite(task, `синхронизация в «${column}»`, () => syncColumn({ config, mcp, tasks, task, status: task.status }))).catch(() => {});
    }
  }

  /** "Take into work": integrations.tasks.onStartTransition (explicit id) or, with board.moveSyncsTracker, the in_progress column. */
  async function trackerOnStart(task) {
    if (!tracksTracker(task)) return;
    const transition = config.integrations.tasks.onStartTransition;
    if (transition) {
      return trackUpdate(() => trackerWrite(task, `переход «${transition}»`, () => transitionTask({ config, mcp, tasks, task, transition, status: transition, comment: 'Взято в работу через harness' })));
    }
    if (config.board?.moveSyncsTracker) return trackUpdate(() => trackerWrite(task, 'синхронизация в «in_progress»', () => syncColumn({ config, mcp, tasks, task, status: 'in_progress' })));
  }
  // tasks
  route('POST', '/api/tasks/sync', ({ query }) => {
    if (query.ifStale === '1' && !syncing && !tasksProblem && Date.now() - (db.prefs?.tasksCheckedAt || 0) < 60_000) {
      return { imported: 0, updated: 0 };
    }
    return runSync();
  });
  route('POST', '/api/tasks/import', ({ body }) => trackUpdate(() => importIssue({ config, mcp, tasks, ref: check(body, { ref: 'string' }).ref })));
  route('POST', '/api/tasks', ({ body }) => {
    if (body.status === 'done' && managedDelivery(body)) fail(409, 'Сначала проверьте целевые ветки');
    return tasks.create(pick(body, ['title', 'description', 'status', 'priority', 'deps', 'labels', 'workspaceId', 'parentId', 'targets']));
  });
  route('POST', '/api/tasks/:id/accept-report', async ({ params, body }) => {
    check(body, { updatedAt: 'number', logLength: 'number', sessionId: 'string', at: 'number', summary: 'string' });
    const task = tasks.get(params.id);
    const status = task.status;
    const verify = (afterRefresh = false) => {
      const current = tasks.get(params.id);
      const worker = db.sessions.find(s => s.id === current.assigneeSessionId);
      const last = current.log.findLast(e => ['started', 'rework', 'agent_done', 'agent_failed'].includes(e.type));
      const report = last?.type === 'agent_done'
        ? { sessionId: last.data?.sessionId ?? last.by, at: last.at, summary: last.data?.summary ?? '' }
        : last?.type !== 'agent_failed' && worker?.report?.status === 'done' && worker.report.at > (last?.at ?? -1)
          ? { ...worker.report, sessionId: worker.id } : null;
      // Refreshing PR evidence can advance updatedAt on its own. Always recheck the actual report and gates.
      if (current !== task || current.status !== status || (!afterRefresh && body.updatedAt !== current.updatedAt) || body.logLength !== current.log.length ||
          body.sessionId !== current.assigneeSessionId || body.sessionId !== report?.sessionId ||
          body.at !== report.at || body.summary !== report.summary || current.status === 'done' ||
          !['done', 'approved'].includes(current.agentState) || (current.checks && current.checks.state !== 'passed') ||
          (current.review && current.review.state !== 'approved') || worker?.status === 'running' ||
          worker?.stopping || worker?.waitingFor || worker?.queued || worker?.queue?.length) {
        fail(409, 'Результат изменился. Проверьте последний отчёт.');
      }
    };
    verify();
    if (managedDelivery(task)) {
      await orch.delivery.canMarkDone(task);
      verify(true);
    }
    return tasks.update(task.id, { status: 'done', statusManual: true });
  });
  // a human editing the status pins the column: tracker sync no longer moves the card
  route('PATCH', '/api/tasks/:id', async ({ params, body }) => {
    const task = tasks.get(params.id);
    if (managedDelivery(task) && ['ports', 'assigneeSessionId', 'worktrees', 'checks', 'review', 'agentState'].some((key) => key in body)) {
      fail(403, 'Доказательства приёмки обновляет Harness');
    }
    if (body.status === 'done' && (managedDelivery(task) || managedDelivery({ ...task, ...body }))) {
      if ('targets' in body || 'workspaceId' in body || 'branch' in body) fail(409, 'Сначала сохраните выбор проекта и целей');
      await orch.delivery.canMarkDone(task);
    }
    if (Array.isArray(body.worktrees)) body.worktrees = body.worktrees.map(row => ({ ...row, confirmedByUser: true }));
    return tasks.update(params.id, 'status' in body ? { ...body, statusManual: true } : body);
  });
  route('DELETE', '/api/tasks/:id', ({ params }) => tasks.remove(params.id));
  route('POST', '/api/tasks/:id/move', async ({ params, body }) => {
    check(body, { status: 'string', beforeId: 'string?' });
    if (body.status === 'done' && managedDelivery(tasks.get(params.id))) await orch.delivery.canMarkDone(tasks.get(params.id));
    const before = tasks.get(params.id).status;
    const task = tasks.move(params.id, body.status, body.beforeId || null);
    syncMove(task, before);

    return task;
  });
  route('POST', '/api/tasks/:id/assign', ({ params, body }) => {
    check(body, { agent: 'string?', workspaceId: 'string?', cwd: 'string?', worktree: 'string?', sessionId: 'string?' });
    return orch.assign(params.id, body);
  });
  route('GET', '/api/tasks/:id/external', ({ params }) => trackUpdate(() => getExternal({ config, mcp, tasks, task: tasks.get(params.id) })));
  route('GET', '/api/tasks/:id/transitions', ({ params }) => trackUpdate(() => getTransitions({ config, mcp, tasks, task: tasks.get(params.id) })));
  route('POST', '/api/tasks/:id/import-children', ({ params }) => trackUpdate(() => importChildren({ config, mcp, tasks, task: tasks.get(params.id) })));
  route('POST', '/api/tasks/:id/tracker-status', ({ params, body }) => {
    check(body, { transition: 'string?', status: 'string?', comment: 'string?' });
    return trackUpdate(() => transitionTask({ config, mcp, tasks, task: tasks.get(params.id), transition: body.transition, status: body.status, comment: body.comment || '' }));
  });

  return {
    syncStatus, scheduleSync, trackerOnStart, syncMove,
    hasUpdateActivity: () => syncing !== null || activeUpdates > 0,
    close() { closed = true; clearInterval(syncTimer); },
  };
}
