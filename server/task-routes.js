import { managedDelivery } from './tasks.js';
import { importTasks, importIssue, transitionTask, getExternal, getTransitions, importChildren, syncColumn } from './integrations/tasks.js';
import { check, fail, pick } from './route-validation.js';

export function registerTaskRoutes({ route, config, store, bus, tasks, mcp, orch, wss }) {
  const { db } = store;

  // ---- tracker sync ----
  let tasksProblem = null;
  let syncing = null;
  let syncTimer = null;
  const syncStatus = () => ({
    tasksCheckedAt: db.prefs?.tasksCheckedAt || 0, tasksProblem, tasksSyncing: !!syncing,
  });
  function runSync() {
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
    const cfg = config.integrations.tasks;
    const sec = Number(cfg?.refreshSec) || 0;
    if (!cfg?.enabled || sec <= 0) return;
    // only while a UI is connected; importTasks updates (and so broadcasts) changed tasks only
    syncTimer = setInterval(() => { if (wss.clients.size > 0) runSync().catch(() => {}); }, Math.max(sec, 10) * 1000);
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
      trackerWrite(task, `синхронизация в «${column}»`, () => syncColumn({ config, mcp, tasks, task, status: task.status }));
    }
  }

  /** "Take into work": integrations.tasks.onStartTransition (explicit id) or, with board.moveSyncsTracker, the in_progress column. */
  async function trackerOnStart(task) {
    if (!tracksTracker(task)) return;
    const transition = config.integrations.tasks.onStartTransition;
    if (transition) {
      return trackerWrite(task, `переход «${transition}»`, () => transitionTask({ config, mcp, tasks, task, transition, status: transition, comment: 'Взято в работу через harness' }));
    }
    if (config.board?.moveSyncsTracker) return trackerWrite(task, 'синхронизация в «in_progress»', () => syncColumn({ config, mcp, tasks, task, status: 'in_progress' }));
  }
  // tasks
  route('POST', '/api/tasks/sync', ({ query }) => {
    if (query.ifStale === '1' && !syncing && !tasksProblem && Date.now() - (db.prefs?.tasksCheckedAt || 0) < 60_000) {
      return { imported: 0, updated: 0 };
    }
    return runSync();
  });
  route('POST', '/api/tasks/import', ({ body }) => importIssue({ config, mcp, tasks, ref: check(body, { ref: 'string' }).ref }));
  route('POST', '/api/tasks', ({ body }) => {
    if (body.status === 'done' && managedDelivery(body)) fail(409, 'Сначала проверьте целевые ветки');
    return tasks.create(pick(body, ['title', 'description', 'status', 'priority', 'deps', 'labels', 'workspaceId', 'parentId', 'targets']));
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
  route('GET', '/api/tasks/:id/external', ({ params }) => getExternal({ config, mcp, tasks, task: tasks.get(params.id) }));
  route('GET', '/api/tasks/:id/transitions', ({ params }) => getTransitions({ config, mcp, tasks, task: tasks.get(params.id) }));
  route('POST', '/api/tasks/:id/import-children', ({ params }) => importChildren({ config, mcp, tasks, task: tasks.get(params.id) }));
  route('POST', '/api/tasks/:id/tracker-status', ({ params, body }) => {
    check(body, { transition: 'string?', status: 'string?', comment: 'string?' });
    return transitionTask({ config, mcp, tasks, task: tasks.get(params.id), transition: body.transition, status: body.status, comment: body.comment || '' });
  });

  return { syncStatus, scheduleSync, trackerOnStart, syncMove, close: () => clearInterval(syncTimer) };
}
