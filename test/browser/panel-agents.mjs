// node test/browser/panel-agents.mjs (HARNESS_TEST_CHROME may point to a Chromium executable).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { gitIn, rmrf, startTestServer, tmpDir, waitFor, waitPidGone } from '../helpers.js';

const root = tmpDir('panel-agents-');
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
  app = await startTestServer({
    user: { setupDone: true }, workspaces: { root: cwd, repos: [repo] },
    orchestration: { planCheck: false },
    agents: { gigacode: { enabled: false }, mock: { userHooks: false, history: { dirs: [] } } },
    integrations: { pr: { enabled: false }, tasks: { enabled: false } },
  }, { dev: true });
  const { body: chat } = await app.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, title: 'Проверить итог' });
  const { body: git } = await app.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, title: 'Платежи' });
  assert.ok(chat.id && git.id);
  chrome = spawn(process.env.HARNESS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-background-networking', '--disable-sync', '--disable-extensions', '--disable-component-update',
    '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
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
  await call('Emulation.setFocusEmulationEnabled', { enabled: true });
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
  await resize(1366, 768);
  const wait = (selector) => waitFor(() => evaluate(sel => !!document.querySelector(sel), selector), { what: selector });
  const focus = async (selector) => {
    await wait(selector);
    await evaluate(sel => document.querySelector(sel).focus(), selector);
  };
  const enter = async (selector) => { await focus(selector); await key('Enter', 13); };
  const show = (id, tab) => evaluate((id, tab) => {
    window.store.openSession(id);
    window.store.showPanel(tab);
  }, id, tab);

  await evaluate(async () => {
    window.store = await import('/src/store.ts');
    window.store.setState({ sidebar: false, panel: true, panelWidth: 290 });
  });
  await show(chat.id, 'overview');
  await wait('.ov-goal');
  // Replay only the combinations absent from a blank mock chat. Use a real worktree for Git.
  await evaluate(id => {
    const source = window.store.getState().sessions.find(s => s.id === id);
    const parent = { ...source, lastActivityAt: Date.now(), turnCount: 1, nativeWorkflow: { phase: 'verifying', profile: 'STANDARD',
      revision: 1, required: 1, verified: 0, retryAttemptId: 'attempt' } };
    const worker = { ...source, id: 'worker', externalSessionId: 'cli-worker', parentId: id, title: 'Проверка списаний',
      status: 'done', role: 'worker', model: 'модель'.repeat(12), branch: 'проверка'.repeat(10),
      report: { status: 'done', summary: 'Сверено' } };
    const old = { ...worker, id: 'old', externalSessionId: null, archived: true, status: 'failed',
      title: 'Старый исполнитель', report: { status: 'failed', summary: 'Архив' } };
    const tools = ['ok', 'running', 'skipped', 'error', 'ok', 'ok'].map((status, i) => ({
      id: 'msg-' + i, sessionId: id, turn: 1, kind: 'tool', text: '', at: Date.now(),
      tool: { id: 'edit-' + i, name: 'edit', status, unconfirmed: i === 4, exitCode: i === 5 ? 1 : 0,
        input: { file_path: 'итог-' + i + '.ts', old_string: 'до', new_string: 'после' } },
    }));
    window.store.setState(s => ({
      sessions: [parent, worker, old, ...s.sessions.filter(x => x.id !== id)],
      messages: { ...s.messages, [id]: tools, worker: [], old: [] },
      subagents: { [id]: { items: [{ id: 'cli-worker', name: worker.title, state: 'working' }], problems: [] } },
    }));
  }, chat.id);
  await wait('.ov-retry');
  assert.equal(await evaluate(() => document.querySelector('.ov-workers .ov-section-end').textContent), '2');
  assert.equal(await evaluate(() => !!document.querySelector('.ov-next')), false);
  await enter('.ov-workers .disclosure-toggle');
  await enter('.ov-worker-group[data-group=done] .ov-fold');
  await wait('.ov-sub-body');
  for (const panelWidth of [290, 320, 400]) {
    await evaluate(width => window.store.setState({ panelWidth: width, theme: width === 290 ? 'light' : 'dark' }), panelWidth);
    await waitFor(() => evaluate(width => document.querySelector('.wpanel').offsetWidth === width, panelWidth));
    assert.ok(await evaluate(() => {
      const row = document.querySelector('.ov-sub-body');
      return row.clientWidth > 0 && row.scrollWidth <= row.clientWidth + 1;
    }));
  }
  await enter('.ov-history-row .ov-fold');
  await wait('.ov-history-preview');
  assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.ov-history-name')].map(e => e.innerText)), ['итог-0.ts']);
  assert.match(await evaluate(() => document.querySelector('.ov-history-preview').innerText), /после/);

  // A stale confirmation and a lost reply must never submit a new turn automatically.
  await evaluate(() => {
    window.requests = [];
    const original = window.fetch;
    window.fetch = (url, opts) => {
      if (!String(url).endsWith('/workflow/retry')) return original(url, opts);
      window.requests.push({ url, method: opts.method, body: JSON.parse(opts.body) });
      return new Promise((_, reject) => { window.disconnect = () => reject(new TypeError('lost')); });
    };
  });
  const question = count => evaluate((id, count) => window.store.setState(s => ({
    sessions: s.sessions.map(x => x.id === id ? { ...x, openQuestionCount: count } : x),
  })), chat.id, count);
  const submit = 'dialog[open] [type=submit]';
  await enter('.ov-retry');
  await wait(submit);
  await question(1);
  await enter(submit);
  await wait('.toast[role=alert]');
  assert.equal(await evaluate(() => window.requests.length), 0);
  await evaluate(id => window.store.setState(s => ({
    sessions: s.sessions.map(x => x.id === id
      ? { ...x, nativeWorkflow: { ...x.nativeWorkflow, phase: 'blocked', retryRequiresReview: true } } : x),
  })), chat.id);
  await question(0);
  await enter('.ov-retry');
  await wait(submit);
  assert.equal(await evaluate(sel => document.querySelector(sel).textContent, submit), 'Повторить с ревью');
  assert.match(await evaluate(() => document.querySelector('dialog[open]').innerText), /новое независимое ревью/);
  await enter(submit);
  await wait('.ov-retry:disabled');
  await evaluate(() => { document.querySelector('.ov-retry').click(); window.disconnect(); });
  await wait('.toast-job[role=alert]');
  await show(chat.id, 'changes');
  await wait('.ov-history-name');
  assert.equal(await evaluate(() => document.querySelectorAll('.ov-history-row').length), 1);
  await show(chat.id, 'overview');
  await wait('.ov-retry:disabled');
  const requests = await evaluate(() => window.requests);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/sessions/' + chat.id + '/workflow/retry');
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].body.attemptId, 'attempt');
  assert.match(requests[0].body.clientMessageId, /^[0-9a-f-]{36}$/);

  await resize(720, 680);
  await show(git.id, 'changes');
  const group = '.scm-group-head-row .scm-group-head';
  const search = '.scm-list-view [aria-label="Искать файл"]';
  await enter(group);
  await wait(group + '[aria-expanded=false]');
  await enter(search);
  await wait('.scm-search:focus');
  await call('Input.insertText', { text: 'ОСОБЫЙ' });
  await wait('.change-list .change-row');
  assert.match(await evaluate(sel => document.querySelector(sel).innerText, group), /1 из 3/);
  await enter(group);
  await wait(group + '[aria-expanded=false]');
  await focus('.scm-search');
  await key('Escape', 27);
  await wait(search + ':focus');
  await enter(search);
  await wait('.scm-search:focus');
  await call('Input.insertText', { text: 'особый' });
  await wait(group + '[aria-expanded=true]');
  await key('Escape', 27);
  await wait(search + ':focus');
  assert.equal(await evaluate(sel => document.querySelector(sel).ariaExpanded, group), 'false');
  assert.equal(await evaluate(() => !!document.querySelector('.wpanel .scm-compare')), false,
    'a repository without commits has no comparison base yet');

  await evaluate(() => window.store.openScreen('agents'));
  await focus('.ag-search input');
  await call('Input.insertText', { text: 'списаний' });
  await wait('.ag-match');
  assert.match(await evaluate(() => document.querySelector('.ag-match').innerText), /списаний/);
  await key('Escape', 27);
  await wait('.ag-grouping');
  // A nested member is reachable via Tab. Arrows always move between work titles.
  await evaluate(() => window.store.setState({ agentsMode: 'done' }));
  await focus('#agent-title-' + chat.id);
  await key('ArrowRight', 39);
  await wait('.ag-member .ag-name');
  await key('ArrowDown', 40);
  assert.ok(await evaluate(id => document.activeElement.matches('.ag-row .ag-name') &&
    document.activeElement.id !== 'agent-title-' + id, chat.id));
  await key('ArrowUp', 38);
  assert.equal(await evaluate(() => document.activeElement.id), 'agent-title-' + chat.id);
  await focus('.ag-search input');
  await call('Input.insertText', { text: 'Платежи' });
  await waitFor(() => evaluate(() => document.querySelectorAll('.ag-row').length === 1));
  const menuItem = async (label) => {
    await enter('.ag-row .ag-actions .icon-btn');
    await wait('[role=menuitem]');
    const index = await evaluate(text => [...document.querySelectorAll('[role=menuitem]')].findIndex(x => x.innerText === text), label);
    assert.ok(index >= 0, label);
    await key('Home', 36);
    for (let i = 0; i < index; i++) await key('ArrowDown', 40);
    assert.equal(await evaluate(() => document.querySelector('[role=menuitem][data-active]').innerText), label);
    await key('Enter', 13);
  };
  const archived = async () => (await app.api('GET', '/api/state')).body.sessions.find(s => s.id === git.id).archived;
  await menuItem('В архив…');
  await enter(submit);
  await waitFor(archived);
  await enter('.ag-empty .link');
  await wait('.ag-row[data-cat=archive]');
  assert.equal(await evaluate(() => document.querySelector('.ag-search input').value), 'Платежи');
  await menuItem('Вернуть из архива');
  await waitFor(async () => !(await archived()));
  await focus('.ag-search input');
  await key('Escape', 27);
  await evaluate(() => {
    const source = window.store.getState().sessions[0];
    window.store.setState({ agentsMode: 'done', sessions: Array.from({ length: 60 }, (_, i) => ({
      ...source, id: 'list-' + i, status: 'done', title: 'Проверка начислений ' + i,
    })) });
  });
  await wait('#agent-title-list-0');
  await evaluate(() => { document.querySelector('.ag-workspace').scrollTop = 500; });
  const top = () => evaluate(() => document.querySelector('.ag-workspace').scrollTop);
  assert.ok(await top() > 0);
  await call('Input.insertText', { text: 'начислений' });
  await waitFor(() => evaluate(() => document.querySelector('.ag-group')?.innerText.includes('В названии')));
  assert.equal(await top(), 0);
  console.log('Panel and agents passed: team, confirmed edits, retry, Git search, keyboard and archive.');
} finally {
  socket?.close();
  if (chrome?.pid) {
    chrome.kill();
    await waitPidGone(chrome.pid);
  }
  await app?.close();
  rmrf(root);
}
