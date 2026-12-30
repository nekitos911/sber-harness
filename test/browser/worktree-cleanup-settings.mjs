import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('../..', import.meta.url));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cleanup-settings-ui-'));
const profile = path.join(temp, 'profile');
const requests = [];
const agent = { launcher: 'mock', approvalModes: ['default', 'auto'], approvalMode: 'default',
  modelGrades: {}, allowedGrades: [], models: [] };
const settings = { defaultAgent: 'mock', agents: { mock: agent, second: agent }, sessions: {}, git: {}, tasks: {},
  orchestration: { showFinishedSubagents: false }, mcp: { acpStartTimeoutMs: 30000 } };
let failSave = true;
const workspace = { id: 'mock-repo', name: 'Проект A', path: path.join(temp, 'repo'), isGit: true, kind: 'repo' };
const accessPath = '/api/projects/mock-repo/hooks';
const servicePath = '/api/mcp/servers/mock-tasks';
const access = { trusted: true, hooks: 'inherit' };
const service = { name: 'mock-tasks', transport: 'stdio', enabled: false, roles: ['tasks'] };
const tree = (branch, reasons = []) => ({
  workspaceId: workspace.id, project: workspace.name, path: path.join(temp, branch), branch, reasons,
});
const safe = tree('feature-ready');
const protectedTree = tree('feature-protected', ['Есть незакоммиченные изменения']);
const policyPath = '/api/worktrees/cleanup/policy';
const candidatesPath = '/api/worktrees/cleanup/candidates';
const previewPath = '/api/worktrees/cleanup/preview';
const applyPath = '/api/worktrees/cleanup/apply';
let policy = { enabled: false, merged: true, unchanged: false, inactive: true, days: 5, includeAgentTrees: true,
  lastRunAt: null, nextRunAt: null, lastRemoved: 0, lastSkipped: 0, running: false };
let emptyPreview = false;
const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { SettingsView } from '/src/views/SettingsView.tsx';
  import { Dialogs } from '/src/components/Dialogs.tsx';
  import { setState } from '/src/store.ts';
  import '/src/styles/tokens.css';
  import '/src/styles/base.css';
  import '/src/styles/layout.css';
  import '/src/styles/views.css';
  import '/src/styles/ui.css';
  setState({ conn: 'open', features: ['integrations-check', 'mcp-connections'],
    settingsCategory: 'Рабочее место', settings: ${JSON.stringify(settings)}, workspaces: ${JSON.stringify([workspace])} });
  createRoot(document.querySelector('#root')).render(React.createElement('div', { className: 'app', 'data-settings': true },
    React.createElement('main', { className: 'main' }, React.createElement('div', { className: 'panels' },
      React.createElement('section', { className: 'tabpanel' }, React.createElement(SettingsView)))),
    React.createElement(Dialogs)));
`;
const html = '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/src/cleanup-fixture.js"></script></html>';
let vite, chrome, socket;
const server = http.createServer(async (req, res) => {
  if (req.url === '/') {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(await vite.transformIndexHtml('/', html));
    return;
  }
  if (req.url.startsWith('/api/')) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    requests.push({ method: req.method, url: req.url, body });
    let result = null;
    if (req.url === accessPath) {
      if (req.method === 'PUT') {
        Object.assign(access, body);
        // Запись уже принята, но браузер не получит ответа до тайм-аута.
        return;
      }
      result = access;
    }
    if (req.url === '/api/mcp/config') result = { servers: [service] };
    if (req.url === '/api/integrations/check?kind=tasks') {
      if (requests.filter(row => row.url === req.url).length === 1) return;
      result = { tasks: { server: service.name, found: true, checked: true, ok: true, missing: [] }, servers: [service.name] };
    }
    if (req.url === '/api/integrations/check?passive=1') result = {
      tasks: { server: service.name, found: true, checked: false, ok: false, missing: [],
        error: service.enabled ? 'Ошибка проверки источника' : 'сервер выключен в настройках' },
      pr: { server: null, found: false, checked: false, ok: false, missing: [] },
      servers: service.enabled ? [service.name] : [],
    };
    if (req.url === servicePath && req.method === 'PUT') {
      service.enabled = body.backendEnabled;
      // Заголовки уже дошли. Обрыв соединения до заголовков Chromium может повторить сам.
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': 16 });
      res.write('{');
      setTimeout(() => res.destroy(), 50);
      return;
    }
    if (req.url === '/api/settings') {
      if (req.method === 'PUT') {
        if (failSave) {
          failSave = false;
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Ошибка записи' }));
          return;
        }
        Object.assign(settings.orchestration, body.orchestration);
      }
      result = settings;
    }
    if (req.url === policyPath) {
      if (req.method === 'PUT') policy = { ...policy, ...body, nextRunAt: body.enabled ? Date.now() + 3600000 : null };
      result = policy;
    }
    if (req.url === candidatesPath) result = {
      id: emptyPreview ? null : 'auto-preview',
      rows: (emptyPreview ? [protectedTree] : [safe, protectedTree]).map(row => ({ ...row, lastActivityAt: null, rule: 'inactive' })),
      scanned: 2, truncated: emptyPreview,
    };
    if (req.url === previewPath) result = { id: 'manual-preview', operation: 'remove',
      rows: [safe, protectedTree].filter(row => body.rows.some(selected => selected.path === row.path)) };
    if (req.url === applyPath) result = { operation: 'remove', rows: [
      { ...safe, reasons: ['Дерево изменилось после проверки'], outcome: 'skipped' },
    ] };
    if (req.url === '/api/workspaces/mock-repo/worktrees') result = [
      { ...safe, main: false }, { ...protectedTree, main: false },
      { ...tree('develop'), main: true },
    ];
    res.writeHead(result ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result ?? { error: 'Unexpected mock request' }));
    return;
  }
  vite.middlewares(req, res);
});

async function waitFor(fn, description, timeout = 10000) {
  const end = Date.now() + timeout;
  do {
    const value = await fn();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 40));
  } while (Date.now() < end);
  throw new Error(description);
}

try {
  vite = await createServer({
    configFile: path.join(root, 'vite.config.js'),
    cacheDir: path.join(temp, 'vite'),
    server: { middlewareMode: true, hmr: { server } },
    appType: 'custom',
    plugins: [{ name: 'cleanup-mock-ui', resolveId(id) { return id === '/src/cleanup-fixture.js' ? id : null; },
      load(id) { return id === '/src/cleanup-fixture.js' ? fixture : null; } }],
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  chrome = spawn(process.env.HARNESS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-background-networking', '--disable-sync', '--disable-extensions', '--disable-component-update',
    '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  await once(chrome, 'spawn');
  const port = await waitFor(async () => Number((await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split(/\r?\n/)[0]), 'Chromium did not start');
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
  await once(socket, 'open');
  let sequence = 0;
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { socket.removeEventListener('message', receive); reject(new Error(method)); }, 10000);
    function receive({ data }) {
      const reply = JSON.parse(data);
      if (reply.id !== id) return;
      clearTimeout(timer);
      socket.removeEventListener('message', receive);
      if (reply.error) reject(new Error(reply.error.message));
      else resolve(reply.result);
    }
    socket.addEventListener('message', receive);
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const reply = await call('Runtime.evaluate', { expression, returnByValue: true });
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value;
  };
  const click = (selector, label) => evaluate(`
    (() => {
      const target = Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
        .find(node => node.getClientRects().length && (!${JSON.stringify(label)} || node.textContent.trim() === ${JSON.stringify(label)}));
      if (!target || target.disabled) throw Error('Control unavailable: ' + ${JSON.stringify(label || selector)});
      target.click();
      return true;
    })()
  `);
  const visible = (selector, text) => evaluate(
    `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).some(node => node.getClientRects().length && node.textContent.includes(${JSON.stringify(text)}))`);
  const writes = url => requests.filter(request => request.url === url && request.method !== 'GET');
  const setDays = value => evaluate(`
    (() => {
      const field = document.querySelector('[aria-label="Минимальный срок, дней"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(value)});
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()
  `);
  const dialog = 'dialog[open]';
  const assertFit = selector => evaluate(`
    Array.from(document.querySelectorAll(${JSON.stringify(selector)})).filter(node => node.getClientRects().length).every(node => {
      const r = node.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth + 1 && node.scrollWidth <= node.clientWidth + 1;
    })
  `);
  await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await call('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port });
  await waitFor(() => evaluate('!!document.querySelector("#set-chats")'), 'Settings did not render');
  const search = async value => {
    await evaluate(`document.querySelector('.settings-search input').select()`);
    await call('Input.insertText', { text: value });
  };
  await search('полный доступ');
  await waitFor(() => visible('#set-access [aria-label="Режим подтверждений"]', 'Спрашивать разрешение'), 'Режим должен находиться и по невыбранному варианту');
  assert.ok(await visible('#set-access [aria-label="Профиль для настройки доступа"]', 'mock'));
  await search('тайм-аут MCP');
  await waitFor(() => visible('.settings-links button', 'Время ожидания ответа MCP'), 'Переход к вложенному разделу должен быть видим');
  await search('автозакрытие');
  const showFinished = '[aria-label="Показывать завершённых исполнителей"]';
  await waitFor(() => visible('#set-chats', '2 минуты'), 'Поиск должен показывать срок автозакрытия');
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  assert.ok(await evaluate(`document.activeElement.matches('${showFinished}')`));
  await click(showFinished);
  await waitFor(() => visible('.settings-failures', 'Не сохранено'), 'Нужна ошибка записи');
  assert.equal(settings.orchestration.showFinishedSubagents, false);
  await click('.settings-failures');
  await click('#settings-failures button', 'Повторить');
  await waitFor(() => settings.orchestration.showFinishedSubagents && writes('/api/settings').length === 2, 'Повтор не сохранил поле');
  for (const { body } of writes('/api/settings')) assert.deepEqual(body, { orchestration: { showFinishedSubagents: true } });
  await click('button[aria-label="Очистить поиск настроек"]');
  await click('#set-chats .disclosure-toggle', 'Хранение истории чатов');
  await click('button[aria-label="Автоархив неактивных чатов"]');
  assert.ok(await visible('[role=option]', '5 дней'));
  await click('button[aria-label="Автоархив неактивных чатов"]');
  await click('button[aria-label="Проекты"]');
  await click('.project-entry');
  const trust = '[aria-label="Доверять папке в Harness"]';
  await waitFor(() => visible(trust, ''), 'Не загрузился доступ к проекту');
  // Ускоряем только ожидание ответа PUT в этой тестовой вкладке.
  await evaluate(`window.restoreDeadline = AbortSignal.timeout;
    AbortSignal.timeout = ms => window.restoreDeadline(ms === 15000 ? 500 : ms)`);
  await click(trust);
  await waitFor(() => visible(trust + '[aria-checked=false]:enabled', ''), 'После тайм-аута нужно перечитать доступ');
  await evaluate('AbortSignal.timeout = window.restoreDeadline');
  assert.ok(await evaluate('document.querySelector(\'[aria-label="Хуки GigaCode"]\').disabled'));
  assert.deepEqual(writes(accessPath).map(r => r.body), [{ trusted: false }]);
  await click('button[aria-label="Интеграции"]');
  await click('#set-tracker .disclosure-toggle');
  await waitFor(() => visible('#set-tracker .connection-state', 'Сервер выключен'), 'Нет статуса сервера');
  assert.equal(await visible('#set-tracker .field-error', 'сервер выключен в настройках'), false);
  await click('#set-tracker [role=switch]');
  await waitFor(() => visible('#set-tracker [role=switch][aria-checked=true]:enabled', ''), 'Состояние сервера не перечитано после потери подтверждения');
  await waitFor(() => visible('#set-tracker .field-error', 'Ошибка проверки источника'), 'Ошибки включённого сервера должны оставаться видимыми');
  assert.deepEqual(writes(servicePath).map(r => r.body), [{ backendEnabled: true }]);
  // An unresponsive catalogue must not leave the check button disabled.
  await evaluate('AbortSignal.timeout = ms => window.restoreDeadline(ms === 60000 ? 500 : ms)');
  await click('#set-tracker button', 'Проверить');
  await waitFor(() => visible('#set-tracker .field-error', 'срок ожидания'), 'Зависшая проверка источника должна завершиться сообщением', 3500);
  await evaluate('AbortSignal.timeout = window.restoreDeadline');
  await click('#set-tracker button', 'Проверить');
  await waitFor(() => visible('#set-tracker .connection-state', 'Доступен'), 'Повтор проверки должен восстановить статус');
  assert.equal(requests.filter(row => row.url === '/api/integrations/check?kind=tasks').length, 2);
  assert.equal(writes(servicePath).length, 1);
  await click('button[aria-label="Проекты и Git"]');
  await waitFor(() => visible('#set-worktree-cleanup h2', 'Очистка рабочих пространств'), 'Cleanup settings unavailable from Projects and Git');
  await waitFor(() => evaluate('!!document.querySelector(\'[aria-label="Автоматическая очистка"][aria-checked="false"]\')'), 'Policy defaults did not load');
  assert.equal(await evaluate('document.querySelector(\'[aria-label="Минимальный срок, дней"]\').value'), '5');
  assert.equal(writes(policyPath).length, 0);
  assert.equal(writes(applyPath).length, 0);
  assert.ok(await assertFit('#set-worktree-cleanup, .worktree-cleanup-controls'));
  await setDays('3651');
  await waitFor(() => visible('#worktree-cleanup-days-error', 'Введите целое число'), 'Days out of range must be rejected');
  assert.equal(await evaluate('Array.from(document.querySelectorAll(".worktree-cleanup-controls button")).every(button => button.disabled)'), true);
  await setDays('5');
  await waitFor(() => evaluate('!document.querySelector("#worktree-cleanup-days-error")'), 'Restoring five days must clear validation');

  await click('#set-worktree-cleanup button', 'Просмотреть деревья…');
  await waitFor(() => visible(dialog, 'feature-protected'), 'Manual inventory missing');
  assert.equal(await visible(dialog, 'develop'), false);
  await click(`${dialog} .cleanup-entry .checkbox strong`, 'feature-ready');
  await click(`${dialog} .cleanup-entry .checkbox strong`, 'feature-protected');
  await click(`${dialog} button`, 'Проверить перед удалением');
  await waitFor(() => visible(dialog, 'Есть незакоммиченные изменения'), 'Manual preview must show protection');
  assert.equal(writes(applyPath).length, 0);
  assert.deepEqual(writes(previewPath)[0].body.rows, [safe, protectedTree].map(({ workspaceId, path }) => ({ workspaceId, path })));
  await click(`${dialog} button[type=submit]`, 'Удалить (1)');
  await waitFor(() => visible(dialog, 'Дерево изменилось после проверки'), 'Refusal after server recheck must be shown');
  assert.deepEqual(writes(applyPath)[0].body, { id: 'manual-preview' });
  await click(`${dialog} .dialog-head button[aria-label="Закрыть"]`);

  await click('[role=switch][aria-label="Автоматическая очистка"]');
  await click('#set-worktree-cleanup button', 'Сохранить правила');
  await waitFor(() => visible(dialog, 'Включить автоматическую очистку?'), 'Enabling needs explicit confirmation');
  assert.equal(writes(policyPath).length, 0);
  await click(`${dialog} button`, 'Отмена');
  assert.equal(writes(policyPath).length, 0);
  await click('#set-worktree-cleanup button', 'Сохранить правила');
  await click(`${dialog} button[type=submit]`, 'Включить и сохранить');
  await waitFor(() => visible('#set-worktree-cleanup [role=status]', 'Правила сохранены'), 'Policy save did not complete');
  assert.deepEqual(writes(policyPath)[0].body, { enabled: true, merged: true, unchanged: false, inactive: true, days: 5, includeAgentTrees: true });
  assert.equal(writes(applyPath).length, 1, 'saving settings must not apply cleanup');
  assert.equal(await visible('.worktree-cleanup-schedule', 'Выключено'), false);

  await click('#set-worktree-cleanup button', 'Предварительный просмотр…');
  await waitFor(() => visible(dialog, 'Можно удалить 1'), 'Auto preview missing');
  assert.deepEqual(writes(candidatesPath)[0].body, {});
  assert.equal(writes(applyPath).length, 1);
  await click(`${dialog} button[type=submit]`, 'Удалить деревья (1)');
  await waitFor(() => visible('.worktree-cleanup-results', 'Дерево изменилось после проверки'), 'Auto apply refusal missing');
  assert.deepEqual(writes(applyPath)[1].body, { id: 'auto-preview' });

  await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await evaluate('document.documentElement.dataset.theme = "light"; document.querySelector(".app").dataset.compact = "true"');
  await click('button[aria-label="Раздел настроек"]');
  assert.ok(await visible('[role=option]', 'Проекты и Git'));
  await click('[role=option]', 'Проекты и Git');
  assert.ok(await assertFit('#set-worktree-cleanup, .worktree-cleanup-controls, .worktree-cleanup-schedule'));
  assert.ok(await evaluate(`
    Array.from(document.querySelectorAll('#set-worktree-cleanup .set-row:has(.switch)')).every(row =>
      row.querySelector('.switch').getBoundingClientRect().left > row.querySelector('.set-label').getBoundingClientRect().left)
  `));
  emptyPreview = true;
  await click('#set-worktree-cleanup button', 'Предварительный просмотр…');
  await waitFor(() => visible(dialog, 'Показана часть'), 'Truncated preview must be disclosed');
  assert.equal(await evaluate('document.querySelector("dialog[open] button[type=submit]").disabled'), true);
  assert.ok(await assertFit('dialog[open], .worktree-cleanup-review'));
  assert.equal(writes(applyPath).length, 2);
  console.log('Worktree cleanup settings passed in isolated Chromium at 1280 px dark and 390 px light/compact.');
} finally {
  socket?.close();
  if (chrome?.exitCode === null) {
    const exited = once(chrome, 'exit');
    chrome.kill();
    await exited;
  }
  await vite?.close();
  server.closeAllConnections();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
