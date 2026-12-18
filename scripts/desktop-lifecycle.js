import { readFileSync } from 'node:fs';
import path from 'node:path';
import { readJsonFile } from '../server/config.js';
import { writeAtomic } from '../server/store.js';
import { inspectRuntime } from './background.js';

export const closeModes = ['background', 'tray', 'drain', 'stop', 'ask'];
const sleepModes = ['off', 'agent', 'always'];
const labels = ['Продолжить в фоне', 'Оставить значок в трее', 'Завершить очередь и выйти', 'Остановить работу и выйти', 'Остаться'];
const titles = { question: 'Вопрос агента', permission: 'Нужно разрешение', failed: 'Ошибка', error: 'Ошибка', done: 'Готово', review: 'Ревью', escalation: 'Требуется внимание' };

function currentRuntime(runtime) {
  try {
    const record = readJsonFile(path.join(runtime.dataDir, 'server.json'));
    return record.pid === runtime.pid && record.url === runtime.url;
  } catch { return false; }
}

class RuntimeChanged extends Error {
  constructor() { super('Сервер изменился. Обновите состояние перед повтором действия.'); }
}

export function runtimeClient(runtime) {
  const token = readFileSync(path.join(runtime.dataDir, 'token'), 'utf8').trim();
  return async (action = 'status', body) => {
    if (!currentRuntime(runtime)) throw new RuntimeChanged();
    const response = await fetch(runtime.url + '/api/runtime/' + action, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(6000),
      headers: { 'x-harness-token': token, 'content-type': 'application/json' },
      body: body && JSON.stringify({ ...body, instanceId: runtime.instanceId }),
    });
    if (!response.ok) {
      if (response.status === 401 || !currentRuntime(runtime)) throw new RuntimeChanged();
      // A replacement may reuse the same PID. A 409 on the original instance is a real refusal.
      if (response.status === 409) {
        const live = await inspectRuntime(runtime.dataDir).catch(() => null);
        if (live && live.instanceId !== runtime.instanceId) throw new RuntimeChanged();
      }
      throw new Error('Сервер отклонил запрос (' + response.status + ').');
    }
    const status = await response.json();
    if (status.instanceId !== runtime.instanceId) throw new RuntimeChanged();
    return status;
  };
}

// Electron already normalizes percentCPUUsage over all logical CPUs; workingSetSize is KiB.
export function desktopResourceMetrics(read, now = () => performance.now()) {
  let sampledAt = -Infinity;
  let previousIds = new Set();
  let metrics = [];
  return accounted => {
    if (!Array.isArray(accounted)) throw new TypeError('Нужны идентификаторы учтённых процессов.');
    const counted = new Map(accounted.filter(p => Number.isInteger(p?.pid) && Number.isFinite(p.startedAt)).map(p => [p.pid, p.startedAt]));
    const elapsed = now() - sampledAt;
    if (elapsed >= 4000) {
      sampledAt = now();
      previousIds = new Set(elapsed <= 12000 ? metrics.map(p => p.pid + ':' + p.creationTime) : []);
      try { metrics = read(); } catch { metrics = []; }
    }
    let bytes = 0, cpu = 0;
    for (const p of metrics) {
      const birth = counted.get(p.pid);
      if (birth !== undefined && Math.abs(p.creationTime - birth) < 1) continue;
      // Linux boot-clock conversion can differ by a fraction of a second. Avoid a double count when identity is ambiguous.
      if (birth !== undefined && (!p.creationTime || Math.abs(p.creationTime - birth) < 1000)) return { bytes: null, cpu: null };
      const rss = p.memory?.workingSetSize;
      bytes = bytes !== null && rss > 0 && Number.isFinite(rss) ? bytes + rss * 1024 : null;
      const percent = p.cpu?.percentCPUUsage;
      cpu = cpu !== null && previousIds.has(p.pid + ':' + p.creationTime) && Number.isFinite(percent) && percent >= 0
        && Number.isFinite(p.cpu?.cumulativeCPUUsage) ? cpu + percent : null;
    }
    return metrics.length ? { bytes, cpu } : { bytes: null, cpu: null };
  };
}

export function desktopLifecycle({ api, runtime, icon, show }) {
  const { app, BrowserWindow, dialog, Menu, Tray, Notification } = api;
  let connection = { runtime, request: runtimeClient(runtime) };
  // Reloading the page doesn't restart Electron. Authenticate a replacement for this
  // data directory and origin before using its token, including on the last close.
  async function reconnect() {
    const next = await inspectRuntime(runtime.dataDir).catch(() => null);
    if (!next?.ready || next.url !== runtime.url || !currentRuntime(next)) throw new RuntimeChanged();
    connection = { runtime: next, request: runtimeClient(next) };
    return connection;
  }
  async function readStatus(action) {
    try { return await connection.request(action); }
    catch (e) {
      if (!(e instanceof RuntimeChanged)) throw e;
      return (await reconnect()).request(action);
    }
  }
  const resourceMetrics = desktopResourceMetrics(() => app.getAppMetrics());
  const file = path.join(runtime.dataDir, 'desktop-preferences.json');
  let stored;
  try { stored = readJsonFile(file); } catch { stored = null; }
  const unreadable = !stored || typeof stored !== 'object' || Array.isArray(stored);
  if (unreadable) stored = {};
  let prefs = { close: closeModes.includes(stored.close) ? stored.close : 'ask', notifications: stored.notifications === true,
    keepAwake: sleepModes.includes(stored.keepAwake) ? stored.keepAwake : 'off' };
  let seen = new Set(Array.isArray(stored.seen) ? stored.seen : []);
  let initialized = Array.isArray(stored.seen);
  let tray, timer, refreshing, status, lastMenu, quitting = false;
  const windows = () => BrowserWindow.getAllWindows();
  // All windows in a desktop profile share one blocker. Never request that the display stay on.
  let blocker, sleepState;
  function syncSleep() {
    const mode = prefs.keepAwake;
    const visible = !quitting && (tray || windows().length > 0);
    const wanted = !!visible && (mode === 'always' || mode === 'agent' && status?.activeAgents > 0);
    const unknown = !!visible && mode === 'agent' && status?.activeAgents == null && !refreshing;
    if (sleepState?.mode === mode && sleepState.wanted === wanted && sleepState.unknown === unknown) return sleepState;
    let active = false;
    let warning = unknown ? 'Не удалось определить активность агентов.' : '';
    try {
      if (wanted && blocker == null) blocker = api.powerSaveBlocker.start('prevent-app-suspension');
      if (!wanted && blocker != null) api.powerSaveBlocker.stop(blocker);
      active = blocker != null && api.powerSaveBlocker.isStarted(blocker);
      if (!active) blocker = undefined;
      if (active !== wanted) warning = 'Система не подтвердила изменение режима сна.';
    } catch { warning = 'Не удалось изменить режим сна. Проверьте настройки питания системы.'; }
    if (unreadable) warning = 'Настройки окна недоступны. Проверьте файл desktop-preferences.json.';
    sleepState = { mode, active, warning, wanted, unknown };
    for (const win of windows()) if (!win.webContents.isDestroyed()) win.webContents.send('desktop:keep-awake-changed', sleepState);
    return sleepState;
  }
  const save = (next = prefs) => {
    if (unreadable) throw new Error('Не удалось прочитать настройки окна. Проверьте файл desktop-preferences.json.');
    writeAtomic(file, JSON.stringify({ ...next, ...(initialized ? { seen: [...seen] } : {}) }), false, true);
    prefs = next;
  };
  const error = (e) => dialog.showErrorBox('Harness', e.message);
  const confirmStop = () => dialog.showMessageBoxSync({ type: 'warning', message: 'Остановить агентов, терминалы и сервер?', buttons: ['Отмена', 'Остановить и выйти'], defaultId: 0, cancelId: 0, noLink: true }) === 1;
  const command = async (action, body = {}, target = connection) => {
    if (target.runtime.instanceId !== connection.runtime.instanceId) throw new RuntimeChanged();
    status = await target.request(action, body);
    if (action === 'shutdown') { quitting = true; app.quit(); }
    else updateMenu();
  };
  function updateMenu() {
    if (!tray) return;
    const counts = status ? 'Агенты: ' + (status.activeAgents ?? 'нет данных') + ' · Задачи в очереди: ' + (status.waitingTasks ?? 'нет данных') +
      ' · Чаты ждут ответа: ' + (status.waitingForUser ?? 'нет данных') : 'Подключение к серверу';
    const terminals = status?.activeTerminals ?? [];
    const key = counts + status?.mode + status?.blockedReason + status?.instanceId + JSON.stringify(terminals);
    if (lastMenu === key) return;
    const draining = status?.mode === 'draining';
    const paused = status?.mode === 'paused';
    const target = connection;
    const run = (action, body) => command(action, body, target).catch(error);
    tray.setToolTip('Harness — ' + counts);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Открыть Harness', click: () => open() },
      { label: 'Агенты', click: () => open({ screen: 'agents' }) },
      ...(terminals.length ? [{ label: 'Открытые терминалы (' + terminals.length + ')',
        submenu: terminals.map(({ id, pid }, i) => ({
          label: 'Терминал ' + (i + 1) + (pid ? ' · PID ' + pid : ''),
          click: () => open({ sessionId: id }),
        })) }] : []),
      { label: counts, enabled: false }, { type: 'separator' },
      ...(status?.blockedReason ? [{ label: status.blockedReason, enabled: false }] : []),
      { label: paused ? 'Возобновить запуски' : 'Приостановить новые запуски', enabled: !!status && !draining, click: () => run(paused ? 'resume' : 'pause') },
      { label: draining ? 'Отменить завершение очереди' : labels[2], enabled: !!status, click: () => run(draining ? 'cancel-drain' : 'drain') },
      { label: labels[3], enabled: !!status, click: () => { if (confirmStop()) run('shutdown', { stopActive: true, confirmed: true }); } },
    ]));
    lastMenu = key;
  }
  function ensureTray() {
    if (tray) return;
    try {
      const trayIcon = process.platform === 'darwin' && icon ? api.nativeImage.createFromPath(icon).resize({ height: 18 }) : icon;
      tray = new Tray(trayIcon);
      tray.on('click', () => open());
      updateMenu();
    } catch {
      tray?.destroy(); tray = undefined;
      dialog.showMessageBoxSync({ message: 'Трей недоступен. Работа продолжится в фоне. Чтобы вернуться, откройте Harness снова.', buttons: ['Хорошо'] });
    }
  }
  const links = new WeakMap();
  function open(target, newWindow = false) {
    const win = (!newWindow && windows()[0]) || create();
    if (target) { links.set(win, target); win.webContents.send('desktop:navigate'); }
    if (win.isMinimized()) win.restore();
    win.show(); win.focus();
    syncSleep();
    return win;
  }
  async function refresh() {
    if (refreshing || quitting) return;
    refreshing = true;
    try {
      const latest = await readStatus(prefs.notifications ? 'status?notifications=1' : 'status');
      if (latest.instanceId !== connection.runtime.instanceId || quitting) return;
      status = latest;
      updateMenu();
      if (!prefs.notifications || !Array.isArray(status.notifications)) return;
      const notes = status.notifications;
      const next = new Set(notes.map(n => n.id));
      for (const n of notes) {
        const title = titles[n.kind] || (n.kind === 'info' && n.taskId ? 'Обновление задачи' : null);
        if (!initialized || seen.has(n.id) || n.read || !title || BrowserWindow.getFocusedWindow()) continue;
        const note = new Notification({ title, body: String(n.text).slice(0, 240), icon });
        note.on('click', () => open(n.sessionId ? { sessionId: n.sessionId } : n.taskId ? { taskId: n.taskId } : { screen: 'inbox' }));
        note.show();
      }
      if (!initialized || next.size !== seen.size || [...next].some(id => !seen.has(id))) {
        seen = next; initialized = true; save();
      }
    } catch {
      if (!windows().length && !currentRuntime(connection.runtime)) app.quit();
      else { status = undefined; updateMenu(); }
    } finally { refreshing = false; syncSleep(); }
  }
  function watch() {
    clearInterval(timer);
    if (tray || prefs.notifications || prefs.keepAwake === 'agent' || status?.mode === 'draining') {
      timer = setInterval(refresh, 3000);
      return refresh();
    }
  }
  function create() {
    const win = show();
    const contents = win.webContents;
    function handle(channel, fn) {
      contents.ipc.handle('desktop:' + channel, (event, arg) => {
        if (event.sender !== contents || event.senderFrame !== contents.mainFrame || event.senderFrame?.origin !== runtime.url) throw new Error('Недоступно для этой страницы.');
        return fn(arg);
      });
    }
    handle('new-window', () => {
      if (quitting) return false;
      open(undefined, true);
      return true;
    });
    handle('preferences', patch => {
      if (patch !== undefined) {
        if (!patch || (patch.close !== undefined && !closeModes.includes(patch.close)) || (patch.notifications !== undefined && typeof patch.notifications !== 'boolean')) throw new Error('Неизвестная настройка.');
        if (patch.notifications === true && !Notification.isSupported()) throw new Error('Системные уведомления недоступны.');
        if (patch.notifications !== undefined && patch.notifications !== prefs.notifications) initialized = false;
        save({ ...prefs, close: patch.close ?? prefs.close, notifications: patch.notifications ?? prefs.notifications });
        watch();
      }
      return prefs;
    });
    handle('keep-awake', async mode => {
      if (mode !== undefined) {
        if (!sleepModes.includes(mode)) throw new Error('Неизвестный режим сна.');
        save({ ...prefs, keepAwake: mode });
        if (mode === 'agent') await watch();
        else watch();
      }
      return syncSleep();
    });
    handle('destination', () => { const target = links.get(win); links.delete(win); return target; });
    let modeTarget = connection;
    handle('runtime-mode', async () => {
      const current = await readStatus();
      if (current.instanceId !== connection.runtime.instanceId) throw new RuntimeChanged();
      modeTarget = connection;
      return current.mode;
    });
    handle('resource-metrics', resourceMetrics);
    handle('cancel-drain', () => command('cancel-drain', {}, modeTarget));
    let outcome, approved, pending, timeout, closeTarget, sequence = 0;
    const clearPrompt = () => { clearTimeout(timeout); pending = undefined; };
    const closeWith = (action, remember = false) => {
      if (remember === true) {
        try { save({ ...prefs, close: action }); }
        catch (e) { clearPrompt(); error(e); return; }
      }
      clearPrompt();
      approved = action;
      win.close();
    };
    // A renderer that never mounted its bridge cannot answer. Keep the safe native fallback.
    const fallback = () => {
      if (!pending || win.isDestroyed()) return;
      const { phase, id } = pending;
      clearPrompt();
      if (!contents.isDestroyed() && !contents.isCrashed()) contents.send('desktop:close-prompt', { id, phase: 'dismiss' });
      const action = phase === 'stop' ? 'stop' : closeModes[dialog.showMessageBoxSync(win, {
        message: 'Что сделать при закрытии окна?', buttons: labels, defaultId: 4, cancelId: 4, noLink: true,
      })];
      if (action && action !== 'ask' && (action !== 'stop' || confirmStop())) closeWith(action);
    };
    function prompt(phase) {
      clearPrompt();
      pending = { id: ++sequence, phase };
      if (contents.isDestroyed() || contents.isCrashed()) { fallback(); return; }
      timeout = setTimeout(fallback, 2000);
      contents.send('desktop:close-prompt', pending);
    }
    handle('close-response', reply => {
      if (!pending || reply?.id !== pending.id) return;
      if (reply.action === 'shown') { clearTimeout(timeout); return; }
      if (reply.action === 'cancel') { clearPrompt(); return; }
      if (pending.phase === 'stop') {
        if (reply.action === 'options') prompt('ask');
        else if (reply.action === 'confirm-stop') closeWith('stop', reply.remember);
      } else if (reply.action === 'stop') prompt('stop');
      else if (['background', 'tray', 'drain'].includes(reply.action)) closeWith(reply.action, reply.remember);
    });
    // A renderer exit cannot be handled by the React boundary inside it.
    // Restore only the page, once per minute, against the verified Runtime.
    // An unresponsive page can still hold unsaved edits; leave it alone.
    let restoring = false, lastRestore = -Infinity;
    const lostPage = () => !quitting && !approved && !outcome && !pending &&
      !win.isDestroyed() && !contents.isDestroyed() && contents.isCrashed();
    contents.on('render-process-gone', async (_event, details) => {
      if (quitting || win.isDestroyed() || !['crashed', 'oom', 'abnormal-exit'].includes(details?.reason)) {
        clearPrompt();
        return;
      }
      if (pending) { fallback(); return; }
      if (restoring || !lostPage()) return;
      if (performance.now() - lastRestore < 60000) {
        error(new Error('Интерфейс повторно завершился со сбоем. Откройте Harness заново. Повторять задание не нужно.'));
        return;
      }
      restoring = true;
      lastRestore = performance.now();
      try {
        const live = await readStatus();
        if (!lostPage()) return;
        if (live.instanceId !== connection.runtime.instanceId || !currentRuntime(connection.runtime)) throw new RuntimeChanged();
        await win.loadURL(connection.runtime.url);
      } catch {
        if (lostPage()) error(new Error('Не удалось восстановить окно. Откройте Harness заново и проверьте состояние чатов.'));
      } finally { restoring = false; }
    });
    contents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) clearPrompt(); });
    win.on('unresponsive', fallback);
    win.once('closed', clearPrompt);
    win.on('close', event => {
      outcome = undefined;
      const action = approved;
      approved = undefined;
      if (quitting || windows().length > 1) { clearPrompt(); return; }
      if (action) { outcome = action; return; }
      if (pending) { event.preventDefault(); return; }
      // Pin the server when the user starts closing. An approval must never move
      // to another instance if the server changes while the chooser is open.
      if (['ask', 'stop', 'drain'].includes(prefs.close)) closeTarget = reconnect().catch(() => null);
      if (prefs.close === 'ask' || prefs.close === 'stop') {
        event.preventDefault();
        prompt(prefs.close);
      } else outcome = prefs.close;
    });
    win.on('closed', () => setImmediate(async () => {
      if (!outcome || windows().length || quitting) return;
      try {
        if (outcome === 'stop' || outcome === 'drain') {
          const target = await closeTarget;
          if (windows().length || quitting) return;
          if (!target) throw new RuntimeChanged();
          if (outcome === 'stop') return await command('shutdown', { confirmed: true, stopActive: true }, target);
          await command('drain', {}, target);
        }
        if (outcome === 'tray' || outcome === 'drain') ensureTray();
        if (outcome === 'background' && tray) { tray.destroy(); tray = undefined; lastMenu = undefined; }
        syncSleep();
        if (!tray && !prefs.notifications) app.quit();
        else watch();
      } catch (e) {
        if (e instanceof RuntimeChanged || !currentRuntime(connection.runtime)) {
          // There is no longer a trusted target for this approval. Never reopen
          // a blank window against a different listener or retry a mutation.
          if (!windows().length && !quitting) app.quit();
          return;
        }
        open();
        error(e);
      }
    }));
    return win;
  }
  app.on('window-all-closed', () => {});
  app.on('will-quit', () => { quitting = true; clearInterval(timer); syncSleep(); tray?.destroy(); });
  watch();
  return { open };
}
