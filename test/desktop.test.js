// The desktop shell (`npm run desktop`): the same server in a window instead of a browser tab.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { setTimeout as sleep } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CODE_ROOT } from '../server/config.js';
import { checkSetup } from '../server/index.js';
import { DESKTOP_FLAG, desktopArgv, electronArgs, electronBinary, isElectron, nodeCommand, npmArgs, runDesktop, sandboxSwitches } from '../scripts/desktop.js';
import { desktopProfile, registerFolderPicker, serve } from '../scripts/desktop-app.js';
import { desktopLifecycle } from '../scripts/desktop-lifecycle.js';
import { runtimeProof } from '../server/runtime-control.js';
import { bundleScript, desktopEntry, infoPlist, makeShortcuts } from '../scripts/shortcut.js';
process.env.HARNESS_TEST_NO_REAL_CLI = '1'; // the harness these tests start never runs the real agent CLI by itself

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const scripts = { desktop: 'node scripts/ensure-bin.js && node scripts/desktop.js --ui', start: 'node server/index.js', demo: 'node server/index.js --demo' };
const defaultRequire = createRequire(new URL('../package.json', import.meta.url));

function setupCheckProfile(t) {
  const root = tmp('setup-check-');
  const keys = ['CONSOLE_MCP_SETTINGS', 'CONSOLE_MCP_SECRETS', 'HARNESS_MCP_SECRETS'];
  const previous = keys.map(key => [key, process.env[key]]);
  for (const key of keys) delete process.env[key];
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(os, 'homedir', () => root);
  fs.mkdirSync(path.join(root, 'web', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'web', 'dist', 'index.html'), '');
  return { root, dataDir: root, agents: { mock: { launcher: 'mock' } }, mcpServersFrom: '~/.gigacode/settings.json' };
}

test('setup accepts a fresh GigaCode profile and flags invalid or explicitly missing MCP settings', t => {
  const cfg = setupCheckProfile(t);
  const { root } = cfg;
  const fresh = checkSetup(cfg);
  assert.equal(fresh.ok, true);
  assert.match(fresh.checks.find(c => c.name === 'user MCP settings').detail, /необязател/);
  assert.equal(checkSetup(cfg, { nodeVersion: '20.0.0' }).ok, false);
  assert.equal(checkSetup(cfg, { nodeVersion: '22.11.0' }).ok, false);
  assert.equal(checkSetup(cfg, { nodeVersion: '22.12.0' }).ok, true);
  assert.equal(checkSetup({ ...cfg, mcpServersFrom: 'missing.json' }).ok, false);
  const file = path.join(root, '.gigacode', 'settings.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '{invalid');
  assert.equal(checkSetup(cfg).ok, false);
  fs.writeFileSync(file, '{}');
  assert.equal(checkSetup(cfg).ok, true);
  process.env.CONSOLE_MCP_SETTINGS = path.join(root, 'override.json');
  assert.equal(checkSetup(cfg).ok, false);
});

test('setup lists MCP transports without exposing command arguments or private URL components', t => {
  const cfg = {
    ...setupCheckProfile(t),
    mcpServers: {
      local: { command: 'node', args: ['example.js', '--token', 'example-private-value'] },
      remote: { httpUrl: 'https://example.invalid/rpc/example-private-path?key=example-private-query', enabled: false },
    },
  };
  const { checks } = checkSetup(cfg);
  assert.ok(checks.some(c => c.name === 'mcp local' && c.detail.includes('stdio')));
  assert.ok(checks.some(c => c.name === 'mcp remote' && c.detail.includes('HTTP') && c.detail.includes('отключён')));
  assert.doesNotMatch(JSON.stringify(checks), /example-private/);
});

/** A stand-in for a child process: records what was started, reports exit when told. */
function fakeChild(pid = 4242) {
  const listeners = { exit: [], error: [] };
  return {
    pid,
    exitCode: null,
    signalCode: null,
    on: (event, fn) => listeners[event].push(fn),
    exit: (code = 0) => {
      for (const fn of listeners.exit) fn(code);
    },
  };
}

test('npm run desktop -- --demo keeps its flags, in front of the window, once', () => {
  // `--ui` names the terminal entry only: the window must never ask for another window
  assert.deepEqual(npmArgs('desktop', DESKTOP_FLAG, ['--demo', DESKTOP_FLAG], scripts), [DESKTOP_FLAG, '--demo']);
  assert.deepEqual(npmArgs('desktop', DESKTOP_FLAG, [], scripts), [DESKTOP_FLAG]); // the script's own flags are read, `--ui` is not one
  assert.deepEqual(npmArgs('desktop', DESKTOP_FLAG, ['--ui', '--demo'], scripts), [DESKTOP_FLAG, '--demo']); // said twice, kept once
  assert.deepEqual(npmArgs('start', DESKTOP_FLAG, ['--dev'], scripts), []); // a missing script must not invent arguments
  assert.deepEqual(npmArgs('desktop', DESKTOP_FLAG, []), [DESKTOP_FLAG]); // the real package.json's own script
});

test('the server runs under node, never under the Electron binary', () => {
  const npm = (exec) => ({ npm_node_execpath: exec });
  assert.equal(nodeCommand(npm(path.join(CODE_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe'))), 'node');
  assert.equal(nodeCommand(npm(path.join(CODE_ROOT, 'node_modules', 'electron', 'dist', 'electron'))), 'node'); // Linux and macOS
  assert.equal(nodeCommand(npm(path.join(CODE_ROOT, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron'))), 'node');
  assert.equal(nodeCommand(npm('C:\\Program Files\\nodejs\\node.exe')), 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(nodeCommand(npm('/usr/bin/node')), '/usr/bin/node');
  assert.equal(nodeCommand({}), 'node');
});

test('the first upgraded workspace keeps legacy drafts, other runtime directories get separate profiles', t => {
  const dir = tmp('desktop-profile-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [legacy, first, second] = ['window', 'first', 'second'].map(name => path.join(dir, name));
  for (const folder of [legacy, first, second]) fs.mkdirSync(folder);
  assert.equal(desktopProfile(dir, first), legacy);
  assert.notEqual(desktopProfile(dir, second), legacy);
  assert.equal(desktopProfile(dir, first), legacy);
});

test('the window is Electron with its own entry, the marker and the script flags', () => {
  const entry = path.join(CODE_ROOT, 'scripts', 'desktop-window.cjs');
  const argsFor = (...argv) => electronArgs(CODE_ROOT, ['node', 'scripts/desktop.js', ...argv], scripts, 'electron-binary')[1];
  // the entry leads: Electron would otherwise load a plain Node entry, and an ESM one never reaches app readiness
  assert.deepEqual(argsFor('--demo'), [entry, DESKTOP_FLAG, '--demo']);
  assert.deepEqual(argsFor(), [entry, DESKTOP_FLAG]); // `--ui` stayed with the terminal entry
  assert.deepEqual(argsFor('--port', '4790'), [entry, DESKTOP_FLAG, '--port', '4790']);
  assert.ok(!argsFor('--ui').includes('--ui'), 'the window must not start another window');
  assert.deepEqual(npmArgs('start', DESKTOP_FLAG, ['--dev'], scripts), []); // another script invents nothing
  // the window process keeps only the flags it reads: the marker stays with the shell
  assert.deepEqual(desktopArgv([DESKTOP_FLAG, '--demo']), ['--demo']);
});

test('the real package.json leads to the Electron binary, not a module object', () => {
  const electronDir = path.join(CODE_ROOT, 'node_modules', 'electron');
  const binary = electronBinary(CODE_ROOT); // Electron 45 downloads its binary on first require, not at npm install
  const installed = path.join(electronDir, 'dist', fs.readFileSync(path.join(electronDir, 'path.txt'), 'utf8'));
  assert.equal(typeof binary, 'string');
  assert.ok(fs.existsSync(binary), `electron binary exists: ${binary}`);
  // inside Electron there is no binary to start: the window entry is what the shell names
  assert.equal(electronBinary(CODE_ROOT, undefined, true), path.join(CODE_ROOT, 'scripts', 'desktop-window.cjs'));
  // and a module object instead of a path still falls back to the installed binary
  assert.equal(electronBinary(CODE_ROOT, () => ({ app: {} }), false), installed);
  const [, args] = electronArgs(CODE_ROOT, ['node', 'scripts/desktop.js', '--ui'], scripts, binary);
  assert.equal(args[0], path.join(CODE_ROOT, 'scripts', 'desktop-window.cjs'));
  assert.ok(args.includes(DESKTOP_FLAG), `the marker is passed: ${args.join(' ')}`);
});

test('the terminal entry starts Electron for the window and the server itself without `--ui`', async () => {
  const spawns = [];
  const exits = [];
  const realExit = process.exit;
  process.exit = (code) => {
    exits.push(code);
  };
  try {
    assert.equal(isElectron(), false);
    // `--ui` → Electron with the window entry and the flags; nothing here serves a port
    await runDesktop(CODE_ROOT, ['node', path.join(CODE_ROOT, 'scripts', 'desktop.js'), '--ui', '--demo'], (cmd, args, opts) => {
      spawns.push({ cmd, args, opts });
      return fakeChild();
    }, 'electron-binary', async (root, args) => { assert.equal(root, CODE_ROOT); assert.deepEqual(args, ['--demo']); });
  } finally {
    process.exit = realExit;
  }
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].cmd, 'electron-binary');
  assert.deepEqual(spawns[0].args, [path.join(CODE_ROOT, 'scripts', 'desktop-window.cjs'), DESKTOP_FLAG, '--demo']);
  assert.equal(spawns[0].opts.cwd, CODE_ROOT);
  assert.deepEqual(exits, []);
});

test('the desktop path answers --check and --print-config without taking a live data dir', { timeout: 120000 }, async () => {
  const dataDir = tmp('harness-desktop-check-');
  // a running harness holds its data dir through server.json: reporting on this machine must not fight it for the lock
  fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify({ pid: process.pid, port: 4777 }));
  const run = (flag) => spawnSync(process.execPath, [path.join(CODE_ROOT, 'scripts', 'desktop.js'), flag, '--data-dir', dataDir], { windowsHide: true, cwd: CODE_ROOT, encoding: 'utf8', timeout: 60000 });
  try {
    const printed = run('--print-config');
    assert.equal(printed.status, 0, printed.stderr);
    assert.match(printed.stdout, /"dataDir"/);
    const checked = run('--check');
    assert.match(checked.stdout, /node: node \d+/);
    assert.match(checked.stdout, /web\/dist|Готово к запуску|FAIL/);
    assert.doesNotMatch(`${checked.stdout}${checked.stderr}`, /ELOCKED/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the Linux shortcut is a runnable .desktop entry with the app icon, in the menu and on the desktop', () => {
  const home = tmp('harness-home-');
  try {
    const entry = desktopEntry({ exec: '/opt/my apps/start-harness.sh', icon: '/opt/my apps/build/app-icon.png', workDir: '/opt/my apps' });
    assert.match(entry, /^\[Desktop Entry\]\n/);
    assert.match(entry, /^Exec=\/bin\/sh "\/opt\/my apps\/start-harness\.sh"$/m); // a quoted path keeps its spaces whole, no run bit needed
    assert.match(entry, /^StartupWMClass=sber-harness$/m);
    assert.match(entry, /^Path=\/opt\/my apps$/m);
    assert.match(entry, /^Icon=\/opt\/my apps\/build\/app-icon\.png$/m);
    assert.match(entry, /^Terminal=false$/m); // the window is the app: no console opens next to it
    assert.match(entry, /^Type=Application$/m);
    // `%` is the format's field code, never a literal one
    assert.match(desktopEntry({ exec: '/x/100%/go.sh', icon: '/i.png', workDir: '/x' }), /^Exec=\/bin\/sh "\/x\/100%%\/go\.sh"$/m);
    // a quote inside: escaped for the quoting rule, then its backslash doubled for the string rule
    assert.match(desktopEntry({ exec: '/x/a"b/go.sh', icon: '/i.png', workDir: '/x' }), /^Exec=\/bin\/sh "\/x\/a\\\\"b\/go\.sh"$/m);
    const made = makeShortcuts({ root: path.join(home, 'repo'), env: { HOME: home }, platform: 'linux' });
    const expected = [path.join(home, '.local', 'share', 'applications', 'sber-harness.desktop'), path.join(home, 'Desktop', 'sber-harness.desktop')];
    assert.deepEqual(made, expected);
    for (const file of expected) {
      assert.equal(fs.readFileSync(file, 'utf8'), desktopEntry({ exec: path.join(home, 'repo', 'start-harness.sh'), icon: path.join(home, 'repo', 'build', 'app-icon.png'), workDir: path.join(home, 'repo') }));
      // the run bit is what makes the shell launch it instead of opening the text
      if (process.platform !== 'win32') assert.ok(fs.statSync(file).mode & 0o100, `runnable: ${file}`);
    }
    assert.deepEqual(makeShortcuts({ root: path.join(home, 'repo'), env: { HOME: home }, platform: 'linux' }), expected); // a second run rewrites nothing new
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('macOS gets an app bundle that runs the launcher, in ~/Applications and on the desktop', () => {
  const home = tmp('harness-mac-home-');
  const runs = [];
  try {
    const root = path.join(home, "my repo's");
    const made = makeShortcuts({ root, env: { HOME: home }, platform: 'darwin', run: (cmd, args) => runs.push([cmd, ...args]) });
    assert.deepEqual(made, [path.join(home, 'Applications', 'sber-harness.app'), path.join(home, 'Desktop', 'sber-harness.app')]);
    for (const app of made) {
      const exe = path.join(app, 'Contents', 'MacOS', 'sber-harness');
      assert.equal(fs.readFileSync(exe, 'utf8'), bundleScript(path.join(root, 'start-harness.sh')));
      if (process.platform !== 'win32') assert.ok(fs.statSync(exe).mode & 0o100, `runnable: ${exe}`);
      assert.equal(fs.readFileSync(path.join(app, 'Contents', 'Info.plist'), 'utf8'), infoPlist());
    }
    // a quote in the path stays inside one shell word
    assert.equal(bundleScript("/a b/it's/start-harness.sh"), "#!/bin/sh\nexec /bin/sh '/a b/it'\\''s/start-harness.sh'\n");
    assert.match(infoPlist(), /<key>CFBundleExecutable<\/key><string>sber-harness<\/string>/);
    assert.match(infoPlist(), /<key>LSUIElement<\/key><true\/>/); // no second Dock icon next to the window's
    assert.deepEqual(runs[0].slice(0, 4), ['sips', '-s', 'format', 'icns']); // the icon is converted from build/app-icon.png
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Linux without a usable sandbox starts the window with --no-sandbox instead of crashing', () => {
  const bin = process.execPath; // any file that exists stands for the Electron binary
  const sysctl = (values) => (file) => { if (file in values) return values[file]; throw new Error('ENOENT'); };
  const stat = (uid, mode) => () => ({ uid, mode });
  const opts = (o) => ({ platform: 'linux', uid: 1000, read: sysctl({}), stat: stat(1000, 0o755), probe: () => ({ status: 0 }), ...o });
  assert.deepEqual(sandboxSwitches(bin, opts({})), []); // user namespaces work: Chromium sandboxes by itself
  assert.deepEqual(sandboxSwitches(bin, opts({ read: sysctl({ '/proc/sys/kernel/apparmor_restrict_unprivileged_userns': '1\n' }) })), ['--no-sandbox']); // Ubuntu >= 23.10
  assert.deepEqual(sandboxSwitches(bin, opts({ read: sysctl({ '/proc/sys/kernel/unprivileged_userns_clone': '0' }), stat: stat(0, 0o104755) })), []); // a setuid-root helper
  assert.deepEqual(sandboxSwitches(bin, opts({ probe: () => ({ status: 1 }) })), ['--no-sandbox']); // allowed, yet refused (seccomp)
  assert.deepEqual(sandboxSwitches(bin, opts({ probe: () => ({ status: 1 }), stat: stat(0, 0o104755) })), []);
  assert.deepEqual(sandboxSwitches(bin, opts({ probe: () => ({ error: { code: 'ENOENT' } }) })), []); // no unshare: no evidence against
  assert.deepEqual(sandboxSwitches(bin, opts({ uid: 0 })), ['--no-sandbox']); // root (a container)
  assert.deepEqual(sandboxSwitches(bin, opts({ platform: 'darwin', uid: 0 })), []);
  assert.deepEqual(sandboxSwitches(path.join(bin, 'missing'), opts({ uid: 0 })), []); // nothing to start, nothing to decide
});

test('folder chooser is owned by its window, accepts only the trusted main frame and handles cancellation', async () => {
  const handlers = new Map();
  const frame = { origin: 'http://127.0.0.1:4777', url: 'http://127.0.0.1:4777/' };
  const win = { webContents: { mainFrame: frame, ipc: { handle: (name, fn) => handlers.set(name, fn) } } };
  const calls = [];
  let resolve;
  const dialog = { showOpenDialog(owner, options) {
    calls.push({ owner, options });
    return new Promise((done) => { resolve = done; });
  } };
  registerFolderPicker(win, dialog, frame.url);
  const pick = handlers.get('desktop:pick-folder');
  const event = { sender: win.webContents, senderFrame: frame };
  const absolute = path.resolve('project');
  await assert.rejects(async () => pick({ ...event, sender: {} }, absolute));
  await assert.rejects(async () => pick({ ...event, senderFrame: { ...frame } }, absolute));
  await assert.rejects(async () => pick({ ...event, senderFrame: null }, absolute));
  frame.origin = 'http://127.0.0.1:4778';
  await assert.rejects(async () => pick(event, absolute));
  frame.origin = 'http://127.0.0.1:4777';
  frame.url = 'about:blank';
  await assert.rejects(async () => pick(event, absolute));
  frame.url = 'http://127.0.0.1:4777/';
  await assert.rejects(async () => pick(event, '../outside'));
  await assert.rejects(async () => pick(event, absolute + '\0'));
  assert.equal(calls.length, 0);
  const first = pick(event, absolute);
  const second = pick(event, absolute);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].owner, win);
  assert.deepEqual(calls[0].options.properties, ['openDirectory']);
  assert.equal(calls[0].options.defaultPath, absolute);
  resolve({ canceled: true, filePaths: [] });
  assert.equal(await first, null);
  assert.equal(await second, null);
  const selected = pick(event);
  resolve({ canceled: false, filePaths: [absolute] });
  assert.equal(await selected, absolute);
});

test('the preload only allows the picker invocation supplied by the bridge', async () => {
  let bridge;
  const calls = [];
  const source = fs.readFileSync(path.join(CODE_ROOT, 'scripts', 'desktop-preload.js'), 'utf8');
  runInNewContext(source, {
    process: { platform: process.platform },
    require: () => ({
      contextBridge: { exposeInMainWorld(name, api) { assert.equal(name, 'harnessDesktop'); bridge = api; } },
      ipcRenderer: {
        sendSync: () => false,
        invoke: async (...args) => { calls.push(args); return null; },
      },
    }),
  });
  assert.equal(await bridge.pickFolder(os.homedir()), null);
  assert.deepEqual(calls, [['desktop:pick-folder', os.homedir()]]);
  await bridge.newWindow('https://invalid.example');
  assert.deepEqual(calls.at(-1), ['desktop:new-window']);
  assert.equal(bridge.invoke, undefined);
});

test('режим сна общий для окон, зависит от активных агентов и освобождает запрос при выходе', async t => {
  const dataDir = tmp('harness-sleep-');
  const runtime = { dataDir, url: 'http://127.0.0.1:41000', pid: process.pid, instanceId: 'fixture' };
  fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify(runtime));
  fs.writeFileSync(path.join(dataDir, 'token'), 'fixture');
  const app = new EventEmitter(), windows = [], started = [], stopped = [];
  t.after(() => { app.emit('will-quit'); fs.rmSync(dataDir, { recursive: true, force: true }); });
  let agents = 0, denied = false;
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ instanceId: 'fixture', activeAgents: agents, active: 3 }));
  const powerSaveBlocker = {
    start(type) { if (denied) throw Error('unavailable'); started.push(type); return started.length - 1; },
    isStarted(id) { return !stopped.includes(id); },
    stop(id) { stopped.push(id); },
  };
  const options = { runtime, api: { app, powerSaveBlocker, BrowserWindow: { getAllWindows: () => windows } },
    show() {
      const actions = new Map(), frame = { origin: runtime.url };
      const contents = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false,
        ipc: { handle: (name, fn) => actions.set(name, fn) }, send(name, state) { this.state = state; } });
      const win = Object.assign(new EventEmitter(), { webContents: contents, show() {}, focus() {}, isMinimized: () => false,
        call: (name, arg) => actions.get('desktop:' + name)({ sender: contents, senderFrame: frame }, arg) });
      windows.push(win);
      return win;
    } };
  const desktop = desktopLifecycle(options);
  const first = desktop.open();
  assert.equal(first.call('new-window'), true);
  assert.equal(windows.length, 2);
  const second = windows[1];
  const set = mode => first.call('keep-awake', mode);
  assert.equal((await set()).mode, 'off');
  assert.equal((await set('always')).active, true);
  assert.equal(second.webContents.state.active, true);
  assert.equal((await second.call('keep-awake', 'always')).active, true);
  assert.deepEqual(started, ['prevent-app-suspension']);
  assert.equal(request.mock.callCount(), 0);
  assert.equal((await set('agent')).active, false);
  assert.deepEqual(stopped, [0]);
  agents = 1;
  assert.equal((await set('agent')).active, true);
  first.call('preferences', { close: 'tray' });
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'desktop-preferences.json')));
  assert.equal(stored.keepAwake, 'agent');
  await assert.rejects(set('prevent-display-sleep'), /режим сна/);
  assert.equal((await set('off')).active, false);
  denied = true;
  assert.ok((await set('always')).warning);
  assert.equal((await set()).active, false);
  await set('off');
  denied = false;
  await set('always');
  app.emit('will-quit');
  assert.deepEqual(stopped, [0, 1, 2]);
  windows.length = 0;
  const prefs = path.join(dataDir, 'desktop-preferences.json');
  fs.writeFileSync(prefs, '{');
  const recovered = desktopLifecycle(options).open();
  assert.match((await recovered.call('keep-awake')).warning, /недоступны/);
  await assert.rejects(recovered.call('keep-awake', 'always'), /прочитать настройки/);
  assert.equal(fs.readFileSync(prefs, 'utf8'), '{');
});

test('повторные запуски до ready, при медленном ответе Runtime и после сворачивания используют одно окно профиля', async t => {
  const dir = tmp('desktop-reopen-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'data');
  const configFile = path.join(dir, 'config.json');
  const token = 'desktop-reopen-fixture';
  const runtime = { pid: process.pid, instanceId: 'running', url: 'http://127.0.0.1:49152', dataDir, ready: true };
  fs.mkdirSync(dataDir);
  fs.writeFileSync(configFile, JSON.stringify({ dataDir }));
  fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify(runtime));
  fs.writeFileSync(path.join(dataDir, 'token'), token);
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    const request = new URL(url);
    assert.equal(request.origin, runtime.url);
    assert.equal(request.pathname, '/api/health');
    app.emit('second-instance');
    await sleep(1300, undefined, { signal });
    return Response.json({ ...runtime, ok: true, proof: runtimeProof(token, request.searchParams.get('challenge'), runtime) });
  });
  const errors = [], loaded = [], windows = [], actions = [];
  const profile = path.join(dir, 'profile');
  const app = Object.assign(new EventEmitter(), {
    setName() {}, setAppUserModelId() {}, setPath(name, value) { assert.deepEqual([name, value], ['userData', profile]); },
    requestSingleInstanceLock: () => true,
    async whenReady() {
      app.emit('second-instance');
      app.emit('second-instance');
      assert.equal(windows.length, 0);
    },
    quit() {},
  });
  class BrowserWindow extends EventEmitter {
    constructor() { super(); windows.push(this); }
    static getAllWindows() { return windows; }
    webContents = Object.assign(new EventEmitter(), { ipc: { on() {}, handle() {} }, setWindowOpenHandler() {}, isDestroyed: () => false, send() {} });
    async loadURL(url) { loaded.push(url); }
    isMinimized() { return this.minimized; }
    restore() { this.minimized = false; actions.push('restore'); }
    show() { actions.push('show'); }
    focus() { actions.push('focus'); }
  }
  await serve({ root: CODE_ROOT, env: { HARNESS_CONFIG: configFile, HARNESS_ELECTRON_PROFILE: profile },
    electron: { app, BrowserWindow, dialog: { showErrorBox: (_, detail) => errors.push(detail) } } });
  assert.deepEqual(errors, []);
  assert.equal(windows.length, 1);
  assert.deepEqual(actions, ['show', 'focus']);
  windows[0].minimized = true;
  actions.length = 0;
  app.emit('second-instance');
  app.emit('second-instance');
  assert.equal(windows.length, 1);
  assert.deepEqual(actions, ['restore', 'show', 'focus', 'show', 'focus']);
  assert.deepEqual(loaded, [runtime.url]);
});

// Keep the Electron main process open while the server behind its renderer is replaced.
function restartDesktop(t, close) {
  const dataDir = tmp('harness-desktop-update-');
  const app = new EventEmitter(), windows = [], errors = [], posts = [], calls = [];
  let live, token, valid, quits = 0, created = 0;
  app.quit = () => { quits++; app.emit('will-quit'); };
  t.after(() => { app.emit('will-quit'); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const replace = (n, options = {}) => {
    live = { pid: options.pid ?? 8000 + n, instanceId: 'run-' + n, dataDir: options.dataDir ?? dataDir,
      url: options.url ?? 'http://127.0.0.1:41000', ready: options.ready ?? true };
    valid = options.valid ?? true;
    token = 'token-' + n;
    fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify({ pid: live.pid, url: live.url }));
    fs.writeFileSync(path.join(dataDir, 'token'), token);
    return live;
  };
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const u = new URL(url);
    const owner = opts.headers?.['x-harness-token'];
    calls.push({ path: u.pathname, owner });
    if (u.pathname === '/api/health') {
      return Response.json({ ...live, ok: true, proof: valid ? runtimeProof(token, u.searchParams.get('challenge'), live) : 'wrong' });
    }
    if (opts.method === 'POST') posts.push({ path: u.pathname, owner, body: JSON.parse(opts.body) });
    if (owner !== token) return Response.json({}, { status: 401 });
    if (opts.body && JSON.parse(opts.body).instanceId !== live.instanceId) return Response.json({}, { status: 409 });
    return Response.json({ ...live, mode: 'running', activeAgents: 0 });
  });
  const runtime = replace(1);
  fs.writeFileSync(path.join(dataDir, 'desktop-preferences.json'), JSON.stringify({ close }));
  const desktop = desktopLifecycle({ runtime, api: { app, BrowserWindow: { getAllWindows: () => windows },
    dialog: { showErrorBox: (_, text) => errors.push(text) } }, show() {
    created++;
    const actions = new Map(), frame = { origin: runtime.url };
    const contents = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false, isCrashed: () => false,
      ipc: { handle: (name, fn) => actions.set(name, fn) }, send(name, data) { if (name === 'desktop:close-prompt') this.prompt = data; } });
    const win = Object.assign(new EventEmitter(), { webContents: contents, show() {}, focus() {}, isMinimized: () => false,
      isDestroyed: () => !windows.includes(win),
      call: (name, arg) => actions.get('desktop:' + name)({ sender: contents, senderFrame: frame }, arg),
      close() {
        let cancelled = false;
        win.emit('close', { preventDefault() { cancelled = true; } });
        if (!cancelled) { windows.splice(windows.indexOf(win), 1); win.emit('closed'); }
      } });
    windows.push(win);
    return win;
  } });
  const win = desktop.open();
  const respond = action => win.call('close-response', { action, id: win.webContents.prompt.id });
  const settle = async () => {
    for (let i = 0; i < 50 && !quits && !errors.length; i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(errors, []);
    assert.equal(created, 1, 'never reopen the stale renderer');
    assert.equal(quits, 1);
    assert.equal(windows.length, 0);
  };
  return { replace, runtime, win, respond, settle, posts, calls, errors };
}

test('после потери процесса интерфейса окно один раз загружает проверенный Runtime без повторного запуска работы', async t => {
  const { win, runtime, calls, posts } = restartDesktop(t, 'ask');
  const opened = [];
  win.loadURL = async url => { opened.push(url); };
  const contents = win.webContents;
  const gone = reason => contents.emit('render-process-gone', {}, { reason });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  win.emit('unresponsive');
  gone('clean-exit');
  gone('killed');
  await tick();
  assert.deepEqual(calls, [], 'a slow page or an intentional close must not trigger a restart');
  contents.isCrashed = () => true;
  gone('oom');
  for (let i = 0; i < 30 && !opened.length; i++) await tick();
  assert.deepEqual(opened, [runtime.url]);
  assert.ok(calls.some(c => c.path === '/api/runtime/status'));
  gone('crashed');
  await tick();
  assert.equal(opened.length, 1, 'a page which crashes on load must not enter a reload loop');
  assert.deepEqual(posts, []);
});

test('после сбоя интерфейса не загружается неподтверждённый сервер', async t => {
  const { win, replace, posts } = restartDesktop(t, 'ask');
  const opened = [];
  win.loadURL = async url => { opened.push(url); };
  win.webContents.isCrashed = () => true;
  replace(2, { valid: false });
  win.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(opened, []);
  assert.deepEqual(posts, []);
});

test('самостоятельное восстановление окна отменяет перезагрузку, пока проверяется сервер', async t => {
  const { win, posts, errors } = restartDesktop(t, 'ask');
  const opened = [];
  win.loadURL = async url => { opened.push(url); };
  win.webContents.isCrashed = () => true;
  win.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  win.webContents.isCrashed = () => false;
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(opened, []);
  assert.deepEqual(errors, []);
  assert.deepEqual(posts, []);
});

test('после обновления закрытие из прежнего Electron останавливает подтверждённый сервер того же профиля', async t => {
  const f = restartDesktop(t, 'stop');
  f.replace(2);
  f.win.close();
  assert.equal(f.win.webContents.prompt.phase, 'stop');
  await f.respond('confirm-stop');
  await f.settle();
  assert.deepEqual(f.posts, [{ path: '/api/runtime/shutdown', owner: 'token-2',
    body: { confirmed: true, stopActive: true, instanceId: 'run-2' } }]);
  assert.equal(f.calls[0].path, '/api/health');
  assert.equal(f.calls[0].owner, undefined);
});

test('чтение статуса подхватывает проверенный перезапуск, подтверждение не переносится через следующий перезапуск', async t => {
  const f = restartDesktop(t, 'ask');
  f.replace(2);
  assert.equal(await f.win.call('runtime-mode'), 'running');
  f.win.close();
  await f.respond('stop');
  assert.equal(f.win.webContents.prompt.phase, 'stop');
  f.replace(3);
  assert.equal(await f.win.call('runtime-mode'), 'running');
  await f.respond('confirm-stop');
  await f.settle();
  assert.deepEqual(f.posts, []);
});

for (const [label, change] of [
  ['нет подписи', { valid: false }], ['изменился адрес', { url: 'http://127.0.0.1:41001' }],
  ['другой профиль', { dataDir: os.tmpdir() }], ['не готов', { ready: false }],
]) test('закрытие устаревшего окна без управления другим сервером — ' + label, async t => {
  const f = restartDesktop(t, 'drain');
  f.replace(2, change);
  f.win.close();
  await f.settle();
  assert.ok(f.calls.every(c => !c.owner));
  assert.deepEqual(f.posts, []);
});
