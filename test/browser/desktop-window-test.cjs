// Real Electron main, renderer, preload and OS tray. Only native dialog responses are scripted.
const { app, BrowserWindow, dialog, Menu } = require('electron');
const api = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const dir = path.dirname(process.env.HARNESS_CONFIG);
const phase = process.env.DESKTOP_TEST_PHASE;
setTimeout(() => { console.error('Electron phase timed out:', phase); app.exit(1); }, 75000).unref();
const windows = () => BrowserWindow.getAllWindows();
async function until(fn, what) {
  for (const end = Date.now() + 45000; Date.now() < end;) {
    const value = await fn();
    if (value) return value;
    await sleep(80);
  }
  throw Error('Timed out: ' + what);
}
(async () => {
  const { serve } = await import('../../scripts/desktop-app.js');
  const answers = [];
  let menu;
  const notices = [];
  const Notification = new Proxy(api.Notification, { construct(Type, args) {
    const notification = new Type(...args);
    notices.push(notification);
    return notification;
  } });
  const dialogs = { showOpenDialog: dialog.showOpenDialog, showMessageBoxSync(...args) {
    const options = args.at(-1);
    assert.ok(answers.length, 'Unexpected dialog: ' + options.message);
    return answers.shift();
  }, showErrorBox(title, message) { throw Error(title + ' ' + message); } };
  const Tray = phase === 'fallback' ? class { constructor() { throw Error('No tray backend'); } } : api.Tray;
  await serve({ root: process.cwd(), electron: { ...api, app, BrowserWindow, Notification, Tray, dialog: dialogs, Menu: {
    buildFromTemplate(items) { menu = Menu.buildFromTemplate(items); return menu; },
  } } });
  const ready = () => until(async () => {
    const w = windows()[0];
    return w && await w.webContents.executeJavaScript('!!window.harnessDesktop && !!document.querySelector(".app")').catch(() => false) && w;
  }, 'ready renderer');
  let win = await ready();
  const js = code => win.webContents.executeJavaScript(code);
  const metrics = () => app.getAppMetrics().filter(p => p.type === 'Tab');
  const totalKiB = () => app.getAppMetrics().reduce((sum, p) => sum + p.memory.workingSetSize, 0);
  const idleKiB = async () => {
    const samples = [];
    for (let i = 0; i < 5; i++) { await sleep(1000); samples.push(totalKiB()); }
    return samples.sort((a, b) => a - b)[2];
  };
  if (phase === 'first') {
    assert.equal(windows().length, 1);
    win.minimize();
    await until(() => win.isMinimized(), 'minimized window');
    app.emit('second-instance');
    await until(() => win.isVisible() && !win.isMinimized(), 'restored window');
    assert.equal(windows().length, 1);
    assert.equal(windows()[0], win);
    assert.equal(await js('window.harnessDesktop.newWindow()'), true);
    assert.equal(windows().length, 2);
    const extra = windows().find(w => w !== win);
    await until(() => extra.webContents.executeJavaScript('!!document.querySelector(".app")').catch(() => false), 'explicit second window');
    app.emit('second-instance');
    assert.equal(windows().length, 2);
    extra.close();
    await until(() => windows().length === 1, 'one window');
    const before = metrics().map(p => p.memory.workingSetSize);
    const last = windows()[0];
    assert.equal((await last.webContents.executeJavaScript('window.harnessDesktop.preferences()')).close, 'ask');
    fs.writeFileSync(path.join(dir, 'ready'), '');
    await until(() => fs.existsSync(path.join(dir, 'close-now')), 'test work queued');
    console.log('Renderer working set before close (KiB):', before);
    last.close();
    last.close();
    const modal = 'dialog[open]';
    await until(() => last.webContents.executeJavaScript(`document.querySelectorAll('${modal} input[type=radio]').length === 4`), 'single close chooser');
    await last.webContents.executeJavaScript(`document.querySelector('${modal} button[type=submit]').click()`).catch(() => {});
  } else if (phase === 'reopen') {
    const prefs = mode => js('window.harnessDesktop.preferences({close:' + JSON.stringify(mode) + '})');
    await prefs('ask');
    win.close();
    await until(() => js('!!document.querySelector("dialog[open] input[value=tray]")'), 'tray choice');
    await js('document.querySelector("dialog[open] input[value=tray]").click()');
    await js('document.querySelector("dialog[open] input[type=checkbox]").click()');
    await js('document.querySelector("dialog[open] button[type=submit]").click()').catch(() => {});
    await until(() => !windows().length && menu, 'remembered tray');
    menu.items.find(i => i.label?.includes('Агенты')).click();
    win = await ready();
    assert.equal((await js('window.harnessDesktop.preferences()')).close, 'tray');
    const before = await idleKiB();
    win.close();
    await until(() => !windows().length && !metrics().length && menu, 'native tray with zero renderers');
    console.log('Tray idle renderer working set (KiB):', metrics().reduce((n,p) => n+p.memory.workingSetSize, 0));
    console.log('Electron median working set (KiB, 5 x 1s), window then tray:', before, await idleKiB());
    const action = async label => {
      const item = await until(() => menu.items.find(i => i.label?.includes(label) && i.enabled), label);
      item.click();
    };
    await action('Приостановить');
    await action('Возобновить');
    await action('Агенты');
    const restored = await ready();
    await until(() => restored.webContents.executeJavaScript('!!document.querySelector(".agents-view")'), 'agents destination');
    await restored.webContents.executeJavaScript('window.harnessDesktop.preferences({close:"background"})');
    restored.close();
  } else if (phase === 'notify') {
    await js('window.harnessDesktop.preferences({close:"background",notifications:true})');
    await until(() => Array.isArray(JSON.parse(fs.readFileSync(path.join(dir, 'data', 'desktop-preferences.json'))).seen), 'initial notification cursor');
    win.close();
    await until(() => !windows().length, 'notification with no window');
    fs.writeFileSync(path.join(dir, 'notify-ready'), '');
    const question = await until(() => notices.find(n => n.title === 'Вопрос агента'), 'native question');
    await sleep(3500);
    assert.equal(notices.filter(n => n.title === 'Вопрос агента').length, 1);
    question.emit('click');
    const target = await ready();
    await until(() => target.webContents.executeJavaScript('!!document.querySelector(".chat-view, .chat-composer, .composer") && document.body.innerText.includes("Desktop fixture question")'), 'question in target chat');
    await target.webContents.executeJavaScript('window.harnessDesktop.preferences({close:"drain",notifications:false})');
    target.close();
    await until(() => menu?.items.find(i => i.label?.includes('Отменить завершение') && i.enabled), 'cancellable drain blocked by question');
    menu.items.find(i => i.label?.includes('Отменить завершение')).click();
    await until(() => menu.items.find(i => i.label?.includes('Приостановить') && i.enabled), 'drain cancelled');
    menu.items.find(i => i.label === 'Открыть Harness').click();
    const resumed = await ready();
    assert.equal(await resumed.webContents.executeJavaScript('window.harnessDesktop.runtimeMode()'), 'running');
    await resumed.webContents.executeJavaScript('window.harnessDesktop.preferences({close:"background"})');
    resumed.close();
  } else if (phase === 'drain') {
    await js('window.harnessDesktop.preferences({close:"drain"})');
    win.close();
  } else if (phase === 'fallback') {
    await js('window.harnessDesktop.preferences({close:"ask"})');
    const original = win.webContents.getURL();
    await win.loadURL('about:blank');
    answers.push(4);
    win.close();
    await until(() => !answers.length, 'unavailable renderer defaults to staying');
    await win.loadURL(original);
    await ready();
    await js('window.harnessDesktop.preferences({close:"tray"})');
    answers.push(0);
    win.close();
  } else if (phase === 'replace') {
    await js('window.harnessDesktop.preferences({close:"stop",notifications:false})');
    fs.writeFileSync(path.join(dir, 'replace-ready'), '');
    await until(() => fs.existsSync(path.join(dir, 'replace-complete')), 'updated server at the same address');
    await win.loadURL(win.webContents.getURL());
    assert.equal(await ready(), win);
    win.close();
    await until(() => js('document.querySelector("dialog[open] h2")?.textContent === "Остановить работу и выйти?"'), 'confirmation after update');
    await js('document.querySelector("dialog[open] button[type=submit]").click()').catch(() => {});
  } else if (phase === 'stop') {
    await js('window.harnessDesktop.preferences({close:"stop"})');
    win.close();
    await until(() => js('document.querySelector("dialog[open] h2")?.textContent === "Остановить работу и выйти?"'), 'explicit stop confirmation');
    const confirmation = 'Array.from(document.querySelectorAll("dialog[open]")).find(d => d.querySelector("h2")?.textContent === "Остановить работу и выйти?")';
    const chooseOthers = () => js('Array.from((' + confirmation + ').querySelectorAll("button")).find(b => b.textContent === "Другие варианты").click()');
    await chooseOthers();
    const chooser = 'Array.from(document.querySelectorAll("dialog[open]")).find(d => d.querySelector("input[value=background]"))';
    await until(() => js('(' + chooser + ')?.querySelectorAll("input[type=radio]").length === 4'), 'saved stop can return to all choices');
    await js('(' + chooser + ').querySelector("input[value=stop]").click()');
    await js('(' + chooser + ').querySelector("button[type=submit]").click()');
    await until(() => js('!!(' + confirmation + ')'), 'stop chosen explicitly still needs confirmation');
    await chooseOthers();
    await until(() => js('!!(' + chooser + ')'), 'stop confirmation returns to choices');
    // An occluded Electron window can report focus while Chromium drops keyboard input.
    // Scope the emulated foreground to this renderer and send one real Escape through CDP.
    const keyboard = win.webContents.debugger;
    keyboard.attach();
    try {
      await keyboard.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      await until(() => js(`document.visibilityState === 'visible' && document.hasFocus() &&
        (${chooser})?.matches(':modal:focus-within')`), 'focused close chooser');
      await js(`window.addEventListener('keydown', e => {
        window.__escapeInChooser = e.isTrusted && e.key === 'Escape' && (${chooser})?.contains(e.target);
      }, { capture: true, once: true })`);
      for (const type of ['keyDown', 'keyUp']) {
        await keyboard.sendCommand('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      }
      await until(() => js('!(' + chooser + ')'), 'Escape keeps the window');
      assert.equal(await js('window.__escapeInChooser'), true, 'trusted Escape reached the chooser');
    } finally {
      if (keyboard.isAttached()) keyboard.detach();
    }
    assert.ok(!win.isDestroyed());
    assert.equal(windows().length, 1);
    assert.equal(windows()[0], win, 'Escape kept the same window');
    win.close();
    await until(() => js('!!(' + confirmation + ')'), 'confirmation reopens');
    await js('(' + confirmation + ').querySelector("button[type=submit]").click()').catch(() => {});
  } else {
    await js('window.harnessDesktop.preferences({close:"background"})');
    win.close();
  }
})().catch(err => { console.error(err); app.exit(1); });
