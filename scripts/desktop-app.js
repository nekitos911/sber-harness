import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { desktopConfig } from './desktop.js';
import { desktopLifecycle } from './desktop-lifecycle.js';

const errorPage = (title, html) => `<!doctype html><meta charset="utf-8"><body style="font:14px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;padding:2rem">
<h1 style="font-size:1.3rem">${escapeHtml(title)}</h1><p>${html}</p></body>`;

/** The picker is available only to the harness document in this window. */
export function registerFolderPicker(win, dialog, url) {
  const { origin, protocol } = new URL(url);
  const contents = win.webContents;
  if (!['http:', 'https:'].includes(protocol) || !contents.ipc?.handle || !dialog?.showOpenDialog) return;
  let pending;
  contents.ipc.handle('desktop:pick-folder', ({ sender, senderFrame }, initial) => {
    if (sender !== contents || !senderFrame || senderFrame !== contents.mainFrame ||
        senderFrame.origin !== origin || !senderFrame.url.startsWith(`${origin}/`)) {
      throw new Error('Папку может выбрать только окно харнеса.');
    }
    if (initial !== undefined && (typeof initial !== 'string' || initial.length > 4096 ||
        /[\x00-\x1f]/.test(initial) || !path.isAbsolute(initial))) {
      throw new Error('Нужен абсолютный путь к папке.');
    }
    pending ??= dialog.showOpenDialog(win, {
      title: 'Выбрать папку',
      properties: ['openDirectory'],
      ...(initial ? { defaultPath: initial } : {}),
    }).then(({ canceled, filePaths }) => canceled ? null : filePaths[0] ?? null)
      .finally(() => { pending = undefined; });
    return pending;
  });
}

/** The window itself: the app's page, with links handed to the system browser. */
function showWindow(BrowserWindow, shell, url, { preload, platform = process.platform, icon, dialog } = {}) {
  // macOS draws the traffic lights itself and places the app's buttons next to them; elsewhere the page draws all three
  const mac = platform === 'darwin';
  const win = new BrowserWindow({
    show: true,
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'sber-harness',
    // the app's own icon instead of Electron's atom in the window and on the taskbar
    ...(icon ? { icon } : {}),
    // no Windows-look title bar: the app's own top bar is the title bar, and its buttons drive this window over IPC
    frame: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: mac ? { color: '#1a1a1a', symbolColor: '#e8e8e8', height: 36 } : false,
    trafficLightPosition: mac ? { x: 12, y: 11 } : undefined,
    // the page names itself «Harness» (unread badge and all); the shell's job is the frame, not the title
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, ...(preload ? { preload } : {}) },
  });
  const fail = (msg) => win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(msg)}`).catch(() => {});
  win.on('page-title-updated', (e) => e.preventDefault());
  win.webContents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      message: 'Есть несохранённые изменения.',
      buttons: ['Остаться', 'Выйти без сохранения'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (choice === 1) event.preventDefault();
  });
  const send = () => { try { win.webContents.send('desktop:maximized-changed', win.isMaximized()); } catch {} };
  win.on('maximize', send);
  win.on('unmaximize', send);
  // the window buttons live in the page: its preload asks for these over IPC, and the main process only touches this window
  const ipc = win.webContents.ipc; // Electron ≥ 31 scopes handlers to this window; older versions keep them in the module
  const trusted = event => event.senderFrame === win.webContents.mainFrame && event.senderFrame?.origin === url;
  ipc.on('desktop:maximized', (event) => { event.returnValue = win.isMaximized(); });
  ipc.on('desktop:minimize', () => win.minimize());
  ipc.on('desktop:toggle-maximize', () => (win.isMaximized() ? win.unmaximize() : win.maximize()));
  ipc.on('desktop:close', event => { if (trusted(event)) win.close(); });
  // on Windows and Linux a title bar maximises on a double click; this one is the page's, so the page reports the clicks
  // and the shell answers here — a page that wants the click for itself just never sends it
  ipc.on('desktop:double-click', () => { if (win.isMaximizable()) win.isMaximized() ? win.unmaximize() : win.maximize(); });
  // inside the app a Ctrl/⌘+click must not open a second window with no frame of its own: the system browser gets the link
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:/i.test(target)) shell.openExternal(target).catch(() => {});
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, target) => {
    if (target === url || target.startsWith(`${url}/`)) return; // the app's own routes stay in the window
    e.preventDefault();
    if (/^https?:/i.test(target)) shell.openExternal(target).catch(() => {});
  });
  registerFolderPicker(win, dialog, url);
  win.loadURL(url).catch((e) => fail(errorPage(`Не удалось открыть ${url}`, escapeHtml(e.message))));
  return win;
}

export function desktopProfile(base, dataDir) {
  const resolved = realpathSync.native(dataDir);
  const identity = createHash('sha256').update(process.platform === 'win32' ? resolved.toLowerCase() : resolved).digest('hex').slice(0, 16);
  const legacy = path.join(base, 'window');
  if (existsSync(legacy)) {
    // Keep the existing renderer's local drafts and settings for the first upgraded workspace.
    const owner = path.join(legacy, 'desktop-workspace');
    try { writeFileSync(owner, identity, { flag: 'wx' }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    if (readFileSync(owner, 'utf8') === identity) return legacy;
  }
  return path.join(base, 'window-' + identity);
}

export async function serve({ root, argv = [], electron, env = process.env }) {
  const api = electron || (await import('electron')).default;
  const { app, BrowserWindow, shell, dialog } = api;
  app.setName('sber-harness');
  if (process.platform === 'win32') app.setAppUserModelId('sber-harness');
  const { dataDir } = desktopConfig(root, argv, env);
  const profile = env.HARNESS_ELECTRON_PROFILE || desktopProfile(app.getPath('userData'), dataDir);
  app.setPath('userData', profile);
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  if (env.HARNESS_ELECTRON_DEBUG) app.commandLine.appendSwitch('remote-debugging-port', String(env.HARNESS_ELECTRON_DEBUG));
  let lifecycle, pending = 0;
  app.on('second-instance', () => { if (lifecycle) lifecycle.open(undefined, true); else pending++; });
  await app.whenReady();
  const icon = await appIcon(root);
  if (icon && app.dock) app.dock.setIcon(icon);
  try {
    const { inspectRuntime } = await import('./background.js');
    // The launcher already waited for readiness. Allow a busy Runtime time to
    // answer the shell's independent identity check before showing an error.
    const runtime = await inspectRuntime(dataDir, { timeoutMs: 6000 });
    if (!runtime?.ready) throw new Error('Сервер не подтвердил готовность.');
    lifecycle = desktopLifecycle({ api, runtime, icon, show: () => showWindow(BrowserWindow, shell, runtime.url, { preload: path.join(root, 'scripts', 'desktop-preload.js'), icon, dialog }) });
    lifecycle.open();
    while (pending-- > 0) lifecycle.open(undefined, true);
    app.on('activate', () => lifecycle.open());
    if (app.dock) app.focus({ steal: true });
  } catch (e) {
    dialog.showErrorBox('Харнес не запустился', e.message);
    app.quit();
  }
  return app;
}

/**
 * The icon in `build/`. It ships with the repository; only a missing one is drawn (scripts/icon.js), never a present one
 * redrawn: file times after a clone say nothing about which is newer, and a redraw would dirty the working tree.
 */
async function appIcon(root) {
  const png = path.resolve(root, 'build', 'app-icon.png');
  // Windows draws the taskbar and Alt+Tab icons at several sizes: the .ico carries them all
  const ico = path.resolve(root, 'build', 'app-icon.ico');
  try {
    if (!existsSync(png)) await (await import('./icon.js')).ensureIcons({ root });
    if (process.platform === 'win32' && existsSync(ico)) return ico;
    return existsSync(png) ? png : undefined;
  } catch {
    return undefined; // an icon is a nicety: never a reason not to open
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}
