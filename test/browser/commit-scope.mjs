// node test/browser/commit-scope.mjs (HARNESS_TEST_CHROME may point to a Chromium executable).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { gitIn, rmrf, startTestServer, tmpDir, waitFor, waitPidGone } from '../helpers.js';

const root = tmpDir('git-proof-');
const profile = path.join(root, 'profile');
const cwd = path.join(root, 'project');
let chrome, socket, app;
try {
  delete process.env.CONSOLE_MCP_SETTINGS;
  delete process.env.CONSOLE_MCP_SECRETS;
  delete process.env.HARNESS_MCP_SECRETS;
  process.env.HARNESS_USER_SETTINGS = path.join(root, 'no-settings.json');
  await fs.mkdir(cwd);
  const repo = path.join(root, 'Модуль-проверки-возвратов-и-списаний');
  await fs.mkdir(repo);
  gitIn(repo, 'init', '-q', '-b', 'develop');
  for (const name of ['перерасчёт.ts', 'фильтр.ts', 'особый.ts']) {
    await fs.writeFile(path.join(repo, name), 'const сумма = 0');
  }
  const gitRun = (...args) => gitIn(repo, ...args);
  const write = (p, txt) => fs.writeFile(path.join(repo, p), txt);
  const read = p => fs.readFile(path.join(repo, p), 'utf8');
  const index = () => fs.readFile(path.join(repo, '.git/index'));
  const long = 'перерасчёт-с-очень-длинным-названием-для-проверки-границ-и-узкой-панели.ts';
  await write(long, 'содержимое\n');
  gitRun('add', 'перерасчёт.ts', 'фильтр.ts');
  await write('перерасчёт.ts', 'const сумма = 1');
  await write('фильтр.ts', 'foreign pending');
  app = await startTestServer({
    git: { via: 'harness' }, user: { setupDone: true }, workspaces: { root: cwd, repos: [repo] },
    orchestration: { planCheck: false },
    agents: { gigacode: { enabled: false }, mock: { userHooks: false, history: { dirs: [] } } },
    integrations: { pr: { enabled: false }, tasks: { enabled: false } },
  }, { dev: true });
  const { body: git } = await app.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, title: 'Платежи' });
  assert.ok(git.id);
  chrome = spawn(process.env.HARNESS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-background-networking', '--disable-sync', '--disable-extensions', '--disable-component-update',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost', '--disable-domain-reliability', '--disable-quic', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  await once(chrome, 'spawn');
  const port = await waitFor(async () => {
    const marker = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
    return Number(marker.split(/\r?\n/)[0]);
  }, { what: 'isolated Chromium' });
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  socket = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await once(socket, 'open');
  let sequence = 0;
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => reject(new Error(method + ' timed out')), 20000);
    function receive({ data }) {
      const reply = JSON.parse(data);
      if (reply.id !== id) return;
      clearTimeout(timeout);
      socket.removeEventListener('message', receive);
      if (reply.error) reject(new Error(reply.error.message));
      else resolve(reply.result);
    }
    socket.addEventListener('message', receive);
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (fn, ...args) => {
    const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
    const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  await call('Page.navigate', { url: app.srv.url });
  await waitFor(() => evaluate(() => !!document.querySelector('.app[data-conn=open] .handoff textarea')).catch(() => false),
    { what: 'home composer', timeout: 30000 });
  const resize = (width, height, deviceScaleFactor = 1) =>
    call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', {
      type, key, code: key, windowsVirtualKeyCode, text: key === 'Enter' && type === 'keyDown' ? '\r' : undefined,
    });
  };
  await resize(1280, 760);
  const wait = (selector) => waitFor(() => evaluate(sel => !!document.querySelector(sel), selector), { what: selector });
  const focus = async (selector) => {
    await wait(selector);
    await evaluate(sel => document.querySelector(sel).focus(), selector);
  };
  const enter = async (selector) => { await focus(selector); await key('Enter', 13); };
  const click = async selector => { await wait(selector); await evaluate(sel => document.querySelector(sel).click(), selector); };
  const closed = selector => waitFor(() => evaluate(sel => !document.querySelector(sel), selector), { what: 'close ' + selector });
  const message = '.scm-message textarea', picker = '.scope-list', submit = 'dialog[open] [type=submit]';
  const refresh = () => evaluate(async cwd => { await (await import('/src/lib/git.ts')).refreshGit(cwd, true); }, repo);
  const open = async text => {
    if (text) {
      await focus(message);
      await evaluate(sel => document.querySelector(sel).select(), message);
      await call('Input.insertText', { text });
    }
    await click('.scm .split-btn > button:first-child:enabled');
    await wait(picker);
  };
  const pick = async file => {
    await wait('.scope-file');
    assert.equal(await evaluate(name => {
      const row = [...document.querySelectorAll('.scope-file')].find(el => el.querySelector('.scope-path').textContent === name);
      const input = row?.querySelector('input');
      if (!input || input.disabled) return false;
      input.click();
      return true;
    }, file), true, file);
  };
  await evaluate(async id => {
    const store = await import('/src/store.ts');
    store.setState({ sidebar: false, panel: true, panelWidth: 290 });
    store.openSession(id);
    store.showPanel('changes');
  }, git.id);

  const initial = await index();
  await open('Первый коммит');
  await pick('перерасчёт.ts');
  await key('Escape', 27);
  await closed(picker);
  assert.deepEqual(await index(), initial);
  assert.equal(gitRun('rev-list', '--all'), '');
  assert.equal(await evaluate(sel => document.querySelector(sel).value, message), 'Первый коммит');
  await open();
  await pick('перерасчёт.ts');
  await click(submit + ':enabled');
  await closed(picker);
  assert.equal(gitRun('ls-tree', '-r', '--name-only', '-z', 'HEAD'), 'перерасчёт.ts\0');
  assert.equal(gitRun('show', 'HEAD:перерасчёт.ts'), 'const сумма = 0');
  assert.equal(await read('перерасчёт.ts'), 'const сумма = 1');
  assert.deepEqual(await index(), initial);

  await refresh();
  await open('Рабочая версия');
  const working = '.scope-toolbar .segmented button:last-child';
  await click(working);
  await pick(long);
  await resize(320, 600);
  assert.ok(await evaluate(() => [...document.querySelectorAll('dialog[open], .dialog-actions, .scope-list, .scope-file, .scope-toolbar')]
    .every(el => el.scrollWidth <= el.clientWidth)));
  await resize(1280, 760);
  await write(long, 'после выбора');
  await click(submit + ':enabled');
  await wait('.scope-error button:enabled');
  assert.deepEqual(await index(), initial);
  assert.equal(gitRun('rev-list', '--count', 'HEAD'), '1');
  await click('.scope-error button');
  await closed('.scope-error');
  await pick(long);
  await write('новый сосед', 'ещё одна версия');
  gitRun('add', 'новый сосед');
  await click(submit + ':enabled');
  await closed(picker);
  assert.equal(gitRun('diff-tree', '--no-commit-id', '--name-only', '-r', '-z', 'HEAD'), long + '\0');
  assert.equal(gitRun('show', 'HEAD:' + long), 'после выбора');
  assert.equal(gitRun('show', ':новый сосед'), 'ещё одна версия');
  assert.equal(gitRun('show', ':фильтр.ts'), 'const сумма = 0');
  assert.equal(await read('фильтр.ts'), 'foreign pending');

  await refresh();
  await click('[aria-label="Отменить все изменения"]');
  await wait(submit);
  await write('особый.ts', 'после открытия диалога');
  await click(submit);
  await waitFor(() => evaluate(() => document.querySelector('dialog[open]')?.innerText.includes('Состояние файлов изменилось')),
    { what: 'stale discard warning' });
  assert.equal(await read('особый.ts'), 'после открытия диалога');
  assert.equal(await read('перерасчёт.ts'), 'const сумма = 1');
  await key('Escape', 27);
  await closed(submit);
  await refresh();

  // Lose only the reply, after the real server writes the commit. Verification must remain read-only.
  await open('Потерянный ответ');
  await click(working);
  await pick('особый.ts');
  await evaluate(() => {
    const send = window.fetch;
    window.commits = 0;
    window.fetch = async (url, options) => {
      const response = await send(url, options);
      if (url === '/api/git/commit' && ++window.commits === 1) {
        await response.text();
        throw new TypeError('lost local reply');
      }
      return response;
    };
  });
  await click(submit + ':enabled');
  await wait('dialog[open] .scope-error');
  await wait('dialog[open] .scope-path');
  assert.match(await evaluate(() => document.querySelector('dialog[open] .scope-path').textContent), /Потерянный ответ/);
  await enter('dialog[open] .dialog-actions button[type=button]');
  await closed(submit);
  await waitFor(() => evaluate(() => document.body.innerText.includes('после открытия диалога')), { what: 'actual commit diff' });
  await enter('.toast-job button');
  await closed('.toast-job');
  assert.equal(await evaluate(() => window.commits), 1);
  assert.equal(gitRun('rev-list', '--count', 'HEAD'), '3');
  console.log('Commit selection, stale discard and lost reply recovery passed.');
} finally {
  socket?.close();
  if (chrome?.pid) {
    chrome.kill();
    await waitPidGone(chrome.pid);
  }
  await app?.close();
  rmrf(root);
}
