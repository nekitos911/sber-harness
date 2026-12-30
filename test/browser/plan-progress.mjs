// node test/browser/plan-progress.mjs (HARNESS_TEST_CHROME may point to a Chromium executable).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor, waitPidGone } from '../helpers.js';

const root = tmpDir('plan-progress-');
const profile = path.join(root, 'profile');
const cwd = path.join(root, 'project');
let chrome, socket, app;
try {
  delete process.env.CONSOLE_MCP_SETTINGS;
  delete process.env.CONSOLE_MCP_SECRETS;
  delete process.env.HARNESS_MCP_SECRETS;
  process.env.HARNESS_USER_SETTINGS = path.join(root, 'no-settings.json');
  await fs.mkdir(cwd);
  const services = ['payments', 'gateway'].map(n => makeRepo(path.join(cwd, n)));
  await fs.writeFile(path.join(cwd, 'preview.png'), Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  // The peer pauses after each ACP frame. A missing session update must not be masked by a
  // later message, a reconnect, or the end of the turn.
  const peer = path.join(root, 'plan-peer.mjs');
  await fs.writeFile(peer, String.raw`
    import fs from 'node:fs';
    import { randomUUID } from 'node:crypto';
    import { createInterface } from 'node:readline';
    import { setTimeout as pause } from 'node:timers/promises';
    const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
    let cancelled = false;
    let frame = 0;
    createInterface({ input: process.stdin }).on('line', async line => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'session/cancel') { cancelled = true; return; }
      if (id == null) return;
      const reply = result => send({ id, result });
      if (method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: {} });
      if (method === 'session/new') return reply({ sessionId: randomUUID() });
      if (method !== 'session/prompt') return reply(null);
      const update = update => send({ method: 'session/update', params: { sessionId: params.sessionId, update } });
      for (;;) {
        const file = new URL('./frame-' + frame++, import.meta.url);
        for (let tries = 0; !fs.existsSync(file); tries++) {
          if (cancelled || tries > 1500) return reply({ stopReason: 'cancelled' });
          await pause(30);
        }
        const events = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!events) break;
        for (const event of events) update(event);
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Готово.' } });
      reply({ stopReason: 'end_turn' });
    });
  `);
  let frame = 0;
  const sendFrame = async events => {
    const file = path.join(root, 'frame-' + frame++);
    await fs.writeFile(file + '.tmp', JSON.stringify(events));
    await fs.rename(file + '.tmp', file);
  };
  const entries = steps => steps.map(({ text, status }) => ({ content: text, status, priority: 'medium' }));
  const publish = steps => sendFrame([{ sessionUpdate: 'plan', entries: entries(steps) }]);
  app = await startTestServer({
    user: { setupDone: true }, workspaces: { root: cwd, repos: services },
    orchestration: { planCheck: false },
    agents: { gigacode: { enabled: false }, mock: { userHooks: false, history: { dirs: [] } },
      peer: { launcher: 'mock', transport: 'acp', userHooks: false, command: [process.execPath, peer] } },
    integrations: { pr: { enabled: false }, tasks: { enabled: false } },
  }, { dev: true });
  const { body: chat, status } = await app.api('POST', '/api/sessions', { kind: 'chat', agent: 'peer', cwd, title: 'Поиск по каталогу' });
  assert.equal(status, 200);
  const { body: fixture } = await app.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, title: 'План команды' });
  assert.ok(fixture.id);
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
  await evaluate(async id => {
    window.store = await import('/src/store.ts');
    window.store.setState({ sidebar: false, panel: false });
    window.store.openSession(id);
  }, chat.id);
  await waitFor(() => evaluate(id => window.store.getState().messages[id] &&
    !!document.querySelector('.chat textarea.composer-input'), chat.id), { what: 'loaded chat' });

  // Client fixtures for legacy transcripts and team state.
  const update = (plan, patch = {}) => evaluate(async (id, planProgress, extra) => {
    const planOpen = planProgress?.steps.filter(s => ['pending', 'in_progress'].includes(s.status)).map(s => s.text) ?? [];
    window.store.setState(s => ({
      sessions: s.sessions.map(row => row.id === id ? { ...row, status: 'running', turnCount: 1, phase: 'streaming',
        planOpen, planProgress, ...extra } : row),
    }));
    for (let frame = 0; frame < 4; frame++) await new Promise(requestAnimationFrame);
  }, fixture.id, plan, patch);
  const open = async () => {
    await evaluate(() => document.querySelector('.chat-activity .plan-trigger').focus());
    await key('Enter', 13);
    await waitFor(() => evaluate(() => !!document.querySelector('.plan-pop:popover-open')), { what: 'plan dialog' });
  };
  const read = () => evaluate(() => {
    const el = document.querySelector('.plan-pop:popover-open');
    const list = el.querySelector('.plan-node-list');
    const box = el.getBoundingClientRect();
    return {
      title: el.querySelector('.plan-pop-head').innerText,
      text: el.innerText,
      items: [...el.querySelectorAll('.plan-native-text')].map(e => e.textContent),
      current: el.querySelector('[aria-current=step] .plan-native-text')?.textContent,
      expanded: !!el.querySelector('.plan-request[open]'),
      fits: box.top >= 7 && box.left >= 7 && box.bottom <= innerHeight - 7 && box.right <= innerWidth - 7 &&
        el.scrollWidth <= el.clientWidth + 1 && list.scrollWidth <= list.clientWidth + 1,
    };
  });

  const steps = [
    { text: 'Проверить структуру каталога', status: 'completed' },
    { text: 'Добавить поиск по названию и автору', status: 'in_progress' },
    { text: 'Обработать пустой результат', status: 'pending' },
    { text: 'Проверить навигацию с клавиатуры', status: 'pending' },
  ];
  const initial = { turn: 1, revision: 1, updatedAt: Date.now(), steps };
  await publish(steps);
  assert.equal((await app.api('POST', '/api/sessions/' + chat.id + '/messages', {
    text: 'Добавить поиск по каталогу.\nСохранить управление с клавиатуры. token=secret',
  })).status, 200);
  await waitFor(() => evaluate(() => !!document.querySelector('.plan-trigger')), { what: 'initial ACP plan' });
  await open();
  const first = await read();
  assert.ok(first.fits);
  assert.deepEqual(first.items, steps.map(s => s.text));
  assert.equal(first.current, steps[1].text);
  assert.match(first.title, /Готово 1 из 4/);
  assert.doesNotMatch(first.text, /Цель|Чат ·|Версия 1|Сохранить управление/);
  await key('Tab', 9);
  await key('Tab', 9);
  assert.ok(await evaluate(() => document.activeElement.matches('.plan-request summary')));
  await key('Enter', 13);
  assert.match((await read()).text, /Сохранить управление/);
  assert.doesNotMatch((await read()).text, /secret/);

  // A later step can start before an earlier check. Pending is neither skipped nor completed.
  const reordered = structuredClone(steps);
  reordered[1].status = 'pending';
  reordered[2].status = 'in_progress';
  await publish(reordered);
  await waitFor(async () => (await read()).current === steps[2].text, { what: 'working on a later step' });
  assert.match((await read()).title, /Готово 1 из 4/);
  assert.deepEqual(await evaluate(() => Array.from(
    document.querySelectorAll('.plan-native .plan-native-row[data-state=pending]'),
    el => el.querySelector('.plan-native-state')?.textContent ?? null)), ['Ожидает', null]);

  const changed = structuredClone(initial);
  changed.steps[1].status = 'completed';
  changed.steps[2].status = 'in_progress';
  await publish(changed.steps);
  await waitFor(async () => /Готово 2 из 4/.test((await read()).title), { what: 'status-only ACP update in the same turn' });
  const next = await read();
  assert.equal(next.current, steps[2].text);
  assert.match(next.title, /Готово 2 из 4/);
  assert.doesNotMatch(next.title, /Версия/);
  assert.ok(next.expanded);
  assert.ok(await evaluate(() => document.activeElement.matches('.plan-request summary')));
  await key('Enter', 13);
  const revised = { ...changed, revision: 2, steps: [...changed.steps, { text: 'Сверхдлинноеназвание'.repeat(32), status: 'cancelled' }] };
  await publish(revised.steps);
  await waitFor(async () => (await read()).items.length === 5, { what: 'new ACP revision before the turn ends' });
  assert.match((await read()).title, /Версия 2/);
  assert.match((await read()).title, /Готово 2 из 5/);
  for (const [width, height, scale] of [[320, 640, 1], [720, 480, 1.25], [320, 560, 1.25], [1366, 768, 1]]) {
    await resize(width, height, scale);
    await waitFor(async () => (await read()).fits, { what: 'plan fits ' + width });
    assert.deepEqual((await read()).items, revised.steps.map(s => s.text));
    if (width === 320 && scale === 1.25) {
      await evaluate(() => document.querySelector('.plan-request summary').focus());
      await key('Enter', 13);
      await waitFor(() => evaluate(() => {
        const request = document.querySelector('.plan-request[open] p')?.getBoundingClientRect();
        const list = document.querySelector('.plan-pop .plan-node-list').getBoundingClientRect();
        return request && request.top >= list.top - 1 && request.bottom <= list.bottom + 1;
      }), { what: 'revealed request is visible at 125%' });
      await key('Enter', 13);
    }
  }
  await sendFrame(null);
  const waitIdle = turn => waitFor(() => evaluate((id, turn) => {
    const session = window.store.getState().sessions.find(s => s.id === id);
    return session?.turnCount === turn && !session.turnClosing && session.status === 'idle';
  }, chat.id, turn), { what: 'peer completed turn ' + turn });
  await waitIdle(1);
  assert.equal((await read()).current, undefined);
  assert.equal((await app.api('POST', '/api/sessions/' + chat.id + '/messages', {
    text: 'Уточнение: проверьте также пустую строку.',
  })).status, 200);
  await sendFrame([{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Проверяю уточнение.' } }]);
  await waitFor(async () => (await read()).text.includes('после уточнения'), { what: 'clarification invalidates the plan' });
  assert.equal((await read()).current, undefined);
  const tool = { toolCallId: 'todos', title: 'TodoWrite', kind: 'other', _meta: { toolName: 'todo_write', provenance: 'builtin' } };
  const todos = entries(revised.steps).map((step, index) => ({ ...step, id: String(index + 1) }));
  await sendFrame([
    { ...tool, sessionUpdate: 'tool_call', status: 'pending', rawInput: {} },
    { ...tool, sessionUpdate: 'tool_call_update', status: 'completed', rawInput: { todos }, rawOutput: 'OK' },
  ]);
  await waitFor(async () => (await read()).current === steps[2].text, { what: 'todo_write confirms the updated plan' });
  assert.doesNotMatch((await read()).text, /после уточнения/);
  assert.match((await read()).title, /Версия 2/);
  await publish(revised.steps.map(s => s.status === 'cancelled' ? s : { ...s, status: 'completed' }));
  await waitFor(() => evaluate(() => !document.querySelector('.plan-trigger, .plan-pop')), { what: 'no open steps' });
  await sendFrame(null);
  await waitIdle(2);

  // Keep the synthetic states separate from the peer's final session notifications.
  await evaluate(id => window.store.openSession(id), fixture.id);
  await waitFor(() => evaluate(id => !!window.store.getState().messages[id], fixture.id), { what: 'fixture chat' });
  await update({ ...initial, legacy: true, needsReview: true, steps: steps.slice(2) });
  await open();
  assert.match((await read()).text, /после уточнения/);
  assert.match((await read()).title, /Осталось 2/);
  assert.doesNotMatch((await read()).text, /Готово|В работе/);
  await update(null, { planOpen: ['Проверить', 'Проверить'] });
  assert.deepEqual((await read()).items, ['Проверить', 'Проверить']);
  assert.equal((await read()).current, undefined);
  const many = Array.from({ length: 60 }, (_, i) => 'Проверка ' + (i + 1));
  await update(null, { planOpen: many });
  await evaluate(() => document.querySelector('.plan-native .ov-search input').focus());
  await call('Input.insertText', { text: many.at(-1) });
  await waitFor(async () => (await read()).items.length === 1, { what: 'search beyond the first page' });
  assert.deepEqual((await read()).items, [many.at(-1)]);
  await key('Escape', 27);
  assert.ok(await evaluate(() => document.activeElement.matches('.plan-trigger')));

  const team = { id: 'team', revision: 1, nodes: [
    { id: 'a', goal: 'Проверить каталог', state: 'accepted' },
    { id: 'b', goal: 'Добавить фильтр', state: 'pending', dependencies: ['a'] },
  ] };
  await update(initial, { orchestrationPlan: team });
  await open();
  assert.match((await read()).title, /План команды[\s\S]*Принято 1 из 2/);
  assert.equal(await evaluate(() => document.querySelectorAll('.plan-pop .plan-node').length), 2);
  assert.equal((await read()).items.length, 4);
  await key('Escape', 27);
  await evaluate(() => window.store.showPanel('overview'));
  await waitFor(() => evaluate(() => !!document.querySelector('.ov .plan-progress .disclosure-toggle')), { what: 'overview plan' });
  await evaluate(() => document.querySelector('.ov .plan-progress .disclosure-toggle').click());
  await waitFor(() => evaluate(() => document.querySelectorAll('.ov .plan-native-row').length === 4), { what: 'overview steps' });
  await evaluate(() => window.store.togglePanel(false, false));
  const cause = 'Не прошла проверка схемы каталога';
  const failed = { ...team, nodes: [
    { ...team.nodes[0], state: 'failed', reason: cause },
    { ...team.nodes[1], state: 'blocked', reason: 'Не принята зависимость' },
  ] };
  await evaluate(id => window.store.setState(s => ({
    messages: { ...s.messages, [id]: [
      { id: 'edit', sessionId: id, turn: 2, at: Date.now(), kind: 'tool', text: '',
        tool: { id: 'edit', name: 'edit', status: 'running' } },
    ] },
  })), fixture.id);
  const trigger = () => evaluate(() => {
    const button = document.querySelector('.chat-activity .plan-trigger');
    return { text: button.innerText, alert: button.dataset.alert };
  });

  // First establish the error is real and readable while the team plan is open.
  await update(null, { orchestrationPlan: failed, turnCount: 2 });
  await waitFor(() => evaluate(() => document.querySelector('.chat-current-activity [role=status]')?.textContent === 'Редактирует'),
    { what: 'current edit activity' });
  assert.equal((await trigger()).alert, 'error');
  await open();
  assert.match((await read()).text, new RegExp(cause));
  await key('Escape', 27);

  // A cancelled executor and a blocked dependency leave an old 0-of-2 team plan attached.
  const cancelled = 'Исполнитель остановлен';
  const blocked = 'Не принята зависимость';
  const stopped = { ...failed, nodes: [
    { ...failed.nodes[0], state: 'cancelled', reason: cancelled },
    { ...failed.nodes[1], reason: blocked },
  ] };
  await update(null, { orchestrationPlan: stopped, turnCount: 2 });
  assert.equal((await trigger()).alert, 'error');
  assert.match((await trigger()).text, /0 из 2/);
  await open();
  assert.match((await read()).text, new RegExp(cancelled));
  assert.match((await read()).text, new RegExp(blocked));
  await key('Escape', 27);

  const closed = { ...stopped, settledAt: Date.now() - 1000 };
  await update({ ...initial, turn: 2 }, { orchestrationPlan: closed, turnCount: 2 });
  assert.equal((await trigger()).alert, undefined);
  assert.match((await trigger()).text, /1 из 4/);
  assert.equal(await evaluate(() => document.querySelector('.chat-current-activity [role=status]')?.textContent), 'Редактирует');
  await open();
  const current = await read();
  assert.match(current.title, /План GigaCode.*Готово 1 из 4/s);
  assert.equal(current.current, steps[1].text);
  assert.match(current.text, /Прошлый план команды · Принято 0 из 2/);
  assert.match(current.text, new RegExp(cancelled));
  assert.match(current.text, new RegExp(blocked));
  await key('Escape', 27);

  await update(null, { orchestrationPlan: closed, turnCount: 2 });
  assert.match((await trigger()).text, /Прошлый план/);
  assert.equal((await trigger()).alert, undefined);
  assert.equal(await evaluate(() => document.querySelector('.chat-current-activity [role=status]')?.textContent), 'Редактирует');
  await open();
  assert.match((await read()).title, /Принято 0 из 2/);
  assert.match((await read()).text, new RegExp(blocked));
  await key('Escape', 27);
  await update(null, { orchestrationPlan: closed, status: 'idle' });
  assert.equal(await evaluate(() => !!document.querySelector('.chat-current-activity')), false);

  await update(null, { orchestrationPlan: { ...failed, settledAt: closed.settledAt } });
  assert.match((await trigger()).text, /Прошлый план с ошибками/);
  await open();
  assert.match((await read()).text, new RegExp(cause));
  await key('Escape', 27);

  for (const [node, alert, label] of [
    [{ unknown: true }, 'unknown', 'результат не подтверждён'],
    [{ waitReason: 'clarification' }, 'ask', 'требуется уточнение'],
    [{ state: 'pending', waitReason: 'dependency' }, undefined, 'ожидает зависимости'],
    [{ state: 'recovering', reason: 'Возобновление после сверки' }, undefined, 'Возобновление после сверки'],
  ]) {
    // Even an inconsistent saved closure marker must not demote unfinished work.
    await update(initial, { orchestrationPlan: { ...closed, nodes: [{ ...closed.nodes[0], ...node }] } });
    assert.equal((await trigger()).alert, alert);
    assert.doesNotMatch((await trigger()).text, /Прошлый/);
    await open();
    assert.match((await read()).text, new RegExp(label));
    await key('Escape', 27);
  }

  await update(initial, { orchestrationPlan: { ...failed, revision: 2, nodes: [
    { ...failed.nodes[0], state: 'pending', reason: 'Повтор запланирован' },
    failed.nodes[1],
  ] } });
  assert.equal((await trigger()).alert, 'error');
  assert.doesNotMatch((await trigger()).text, /Прошлый/);
  await open();
  assert.match((await read()).title, /План команды/);
  assert.match((await read()).text, /Повтор запланирован/);
  await key('Escape', 27);

  // The compact notice keeps reports folded, including long, untrusted worker text.
  await resize(320, 640);
  const reports = ['Проверено <b>первое</b>', 'Второе ' + 'в'.repeat(360)];
  await evaluate((id, summaries) => window.store.setState(s => ({
    sessions: s.sessions.map(row => row.id === id ? { ...row, status: 'idle', turnCount: 3 } : row),
    messages: { ...s.messages, [id]: [
      ...Array.from({ length: 28 }, (_, i) => ({ id: 'earlier-' + i, sessionId: id, turn: 2,
        at: Date.now() - 15000 + i, kind: 'assistant', text: 'Предыдущий ответ ' + i })),
      { id: 'reading', sessionId: id, turn: 3, at: Date.now() - 100, kind: 'tool', text: 'read_file',
        tool: { id: 'read', name: 'read_file', input: { file_path: 'preview.png' }, status: 'ok', autoApproved: true } },
      { id: 'notice', sessionId: id, turn: 3, at: Date.now(), kind: 'user', from: 'harness',
        text: 'План: принято 2 из 2.\n- a: accepted\n- b: accepted',
        planTasks: summaries.map((summary, i) => ({ id: i ? 'b' : 'a', role: 'Исследователь',
          title: 'Проверить файл ' + (i + 1) + '. Подробности поручения и порядок проверки указаны в описании задачи.', summary })) },
      { id: 'thinking', sessionId: id, turn: 3, at: Date.now(), kind: 'thought', text: 'Сверка отчётов' },
      { id: 'answer', sessionId: id, turn: 3, at: Date.now(), kind: 'assistant', text: 'Оба файла проверены.' },
    ] },
  })), fixture.id, reports);
  await waitFor(() => evaluate(() => !!document.querySelector('.technical-plan-head')), { what: 'plan outcome' });
  assert.ok(await evaluate(() => document.querySelector('.plan-result-details').hidden));
  assert.ok(await evaluate(() => {
    const outcome = document.querySelector('.technical-message[data-plan]');
    const head = outcome.querySelector('.technical-plan-head');
    return head.ariaExpanded === 'false' && outcome.offsetHeight === head.offsetHeight && head.offsetHeight <= 32 &&
      !outcome.innerText.includes('Исследователь') && !outcome.innerText.includes('Проверено');
  }), 'a closed plan occupies just one line, including on a phone');
  await evaluate(() => document.querySelector('.technical-plan-head').focus());
  assert.ok(await evaluate(() => document.activeElement.matches('.technical-plan-head')));
  await key('Enter', 13);
  await waitFor(() => evaluate(() => document.querySelector('.plan-result-details').offsetHeight > 0),
    { what: 'accepted reports visible' });
  assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.result-step .ellipsis')].map(e => e.textContent)),
    ['Исследователь №1', 'Исследователь №2']);
  assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.plan-result-summary')].map(e => e.textContent)), reports);
  assert.ok(await evaluate(() => {
    const body = document.querySelector('.technical-message[data-plan]');
    return !body.querySelector('.plan-result-summary b') && body.scrollWidth <= body.clientWidth + 1 &&
      !body.innerText.includes('accepted') && !body.innerText.includes('Подробности поручения') &&
      [...body.querySelectorAll('.technical-tasks li')].every(row => row.querySelector('.plan-result-summary'));
  }));
  await evaluate(() => document.querySelector('.plan-result-details .disclosure-toggle').focus());
  await key('Enter', 13);
  await waitFor(() => evaluate(() => document.querySelector('.plan-result-details pre')?.textContent.includes('a: accepted')),
    { what: 'assignment and raw statuses on request' });
  assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.plan-result-details strong')].map(e => e.textContent)),
    ['Исследователь №1', 'Исследователь №2']);
  assert.ok(await evaluate(() => {
    const body = document.querySelector('.plan-result-details');
    return body.scrollWidth <= body.clientWidth + 1;
  }));
  const settle = () => evaluate(async () => {
    for (let frame = 0; frame < 5; frame++) await new Promise(requestAnimationFrame);
  });
  const toggleOutcome = async () => {
    await evaluate(() => document.querySelector('.technical-plan-head').focus({ preventScroll: true }));
    await key('Enter', 13);
    await settle();
  };
  await toggleOutcome();
  const measure = () => evaluate(() => {
    const plan = document.querySelector('.technical-plan-head');
    const scroller = plan.closest('.chat-scroll');
    const tool = scroller.querySelector('[data-mid="reading"]');
    const thought = scroller.querySelector('[data-mid="thinking"]');
    const message = scroller.querySelector('[data-mid="answer"]');
    const text = message.querySelector('.msg-assistant');
    const actions = message.querySelector('.msg-actions');
    const starts = [plan.querySelector('.plan-result-icon'), tool.querySelector('.step-icon, .tool-st'),
      tool.querySelector('.run-images .thumb'), thought.querySelector('.thought-icon'), text]
      .map(el => el.getBoundingClientRect().left);
    const labels = [plan.querySelector('.plan-result-text'), tool.querySelector('.step-text, .tool-run-text'),
      thought.querySelector('.thought-label')].map(el => el.getBoundingClientRect().left);
    return {
      x: Math.max(...labels) - Math.min(...labels),
      inset: Math.max(...starts) - Math.min(...starts),
      y: plan.getBoundingClientRect().top,
      overflow: scroller.scrollWidth - scroller.clientWidth,
      open: plan.ariaExpanded,
      extraHeight: message.offsetHeight - text.offsetHeight,
      heights: [plan.offsetHeight, thought.offsetHeight, tool.querySelector('.disclosure-head').offsetHeight],
      overlap: text.getBoundingClientRect().right > actions.getBoundingClientRect().left,
    };
  });
  for (const width of [320, 1366]) {
    await resize(width, width === 320 ? 640 : 768);
    await settle();
    await evaluate(() => {
      const el = document.querySelector('.technical-plan-head').closest('.chat-scroll');
      el.scrollTop = el.scrollHeight;
    });
    await settle();
    const before = await measure();
    assert.ok(before.x <= 1 && before.inset <= 1 && before.overflow <= 1 && !before.overlap, JSON.stringify(before));
    assert.ok(before.extraHeight <= 4 && before.heights.every(height => height <= 30), JSON.stringify(before));
    assert.equal(before.open, 'false');
    await toggleOutcome();
    const shown = await measure();
    assert.equal(shown.open, 'true');
    assert.ok(Math.abs(before.y - shown.y) <= 1, JSON.stringify({ width, before, shown }));
    await toggleOutcome();
    await evaluate(() => document.querySelector('[data-mid="answer"] .msg-actions button').focus({ preventScroll: true }));
    await settle();
    assert.deepEqual(await measure(), before, 'copy/reply controls reserve no additional row or text movement');
  }
  // Reading earlier messages must win over the arrival of another response.
  await evaluate(() => {
    const el = document.querySelector('.technical-plan-head').closest('.chat-scroll');
    el.scrollTop -= 155;
  });
  await settle();
  const reading = await measure();
  await evaluate(id => window.store.setState(s => ({
    messages: { ...s.messages, [id]: [...s.messages[id],
      { id: 'next', sessionId: id, turn: 3, at: Date.now(), kind: 'assistant', text: 'Продолжение. '.repeat(40) }] },
  })), fixture.id);
  await settle();
  assert.ok(Math.abs((await measure()).y - reading.y) <= 1, 'appending a reply preserves the reading position');
  await evaluate(() => document.querySelector('[data-mid="reading"] .disclosure-toggle').click());
  await waitFor(() => evaluate(() => !!document.querySelector('[data-mid="reading"] .step-read-file')),
    { what: 'open the file behind a successful tool read' });
  assert.equal(await evaluate(() => document.querySelector('[data-mid="reading"] .step-read-file').ariaLabel), 'Открыть файл preview.png');

  // Two accepted workers in different repositories. Send the same text twice,
  // then follow the second receipt and return to the exact reading position.
  const callTool = async (id, name, args) => {
    const r = await app.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const getState = async () => (await app.api('GET', '/api/state')).body;
  const transcript = async id => (await app.api('GET', '/api/sessions/' + id + '/messages')).body;
  const owner = (await app.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, title: 'Операции возврата' })).body;
  const spaces = (await getState()).workspaces;
  const nodes = services.map((dir, i) => ({ id: 'check' + i, goal: '#hang 3600', access: 'read',
    workspaceId: spaces.find(ws => ws.path === dir).id, acceptance: ['checked'] }));
  await callTool(owner.id, 'submit_plan', { nodes });
  const children = async () => (await getState()).sessions.filter(s => s.parentId === owner.id && s.plan);
  for (const node of nodes) {
    const w = await waitFor(async () => (await children()).find(s => s.pid && s.plan.nodeId === node.id), { what: 'working in ' + node.id });
    await callTool(w.id, 'worker_done', { status: 'done', summary: 'OK', attemptId: w.plan.attemptId, criteria: ['checked'] });
  }
  const [a, b] = await waitFor(async () => {
    const rows = await children();
    return rows.length === 2 && rows.every(s => s.finishedAt) && rows;
  }, { what: 'two completed workers' });
  assert.notEqual(a.cwd, b.cwd);
  const post = (id, text) => app.api('POST', '/api/sessions/' + id + '/messages', {
    intent: 'conversation', text, clientMessageId: 'live-' + id,
  });
  assert.equal((await post(a.id, 'Спроси коллегу')).status, 200);
  await waitFor(async () => (await transcript(a.id)).some(m => m.text === 'Спроси коллегу'));
  const phrase = 'Сверь статус возврата';
  const receipts = [];
  for (let i = 0; i < 2; i++) {
    const sent = await callTool(a.id, 'send_message', { to: b.id, body: phrase });
    const row = await waitFor(async () => (await transcript(b.id)).find(m => m.clientMessageId === sent.receipt.clientMessageId), { what: 'mail delivered' });
    receipts.push(row.id);
  }
  assert.notEqual(receipts[0], receipts[1]);
  assert.ok(!(await transcript(owner.id)).some(m => m.text.includes(phrase)));
  const active = '.tabpanel:not([hidden]) ';
  const visible = id => evaluate(id => window.store.activeTabOfView(window.store.getState()) === 's:' + id, id);
  await evaluate(id => window.store.openSession(id), a.id);
  await waitFor(() => evaluate(root => document.querySelectorAll(root + '.chat-mail-peer[aria-label^="Перейти к сообщению"]').length === 2, active), { what: 'linked recipients' });
  const readAt = () => evaluate(root => document.querySelector(root + '.chat-scroll').scrollTop, active);
  const originTop = await readAt();
  await evaluate(root => {
    const links = document.querySelectorAll(root + '.chat-mail-peer[aria-label^="Перейти к сообщению"]');
    links[1].focus({ preventScroll: true });
  }, active);
  await key('Enter', 13);
  await waitFor(() => visible(b.id), { what: 'other worker' });
  await waitFor(() => evaluate((root, ids) => ids.every((id, i) => {
    const head = document.querySelector(root + '[data-mid="' + id + '"] .chat-mail-toggle');
    return head && head.ariaExpanded === String(i === 1);
  }), active, receipts), { what: 'only the exact delivery is expanded' });
  await settle();
  for (const width of [1366, 620, 320]) {
    await resize(width, 720);
    await settle();
    const layout = await evaluate(root => {
      const area = document.querySelector(root + '.chat-scroll');
      const header = document.querySelector(root + '.chat-session-head');
      const sizes = [area, header, ...area.querySelectorAll('.chat-mail-head')];
      const back = header.querySelector('.chat-lineage button');
      const numbers = [...header.querySelectorAll('.participant-label .num')];
      return { overflow: sizes.map(e => e.scrollWidth - e.clientWidth), label: back?.ariaLabel,
        numbersVisible: numbers.length === 2 && numbers.every(el => el.offsetWidth > 0 &&
          el.getBoundingClientRect().right <= el.parentElement.getBoundingClientRect().right + 1) };
    }, active);
    assert.ok(layout.overflow.every(px => px <= 1) && layout.label?.includes('Вернуться к переписке') &&
      layout.numbersVisible, JSON.stringify(layout));
  }
  await resize(1366, 768);
  await evaluate(root => document.querySelector(root + '.chat-lineage button').focus(), active);
  await key('Enter', 13);
  await waitFor(() => visible(a.id), { what: 'source worker' });
  await settle();
  assert.ok(Math.abs((await readAt()) - originTop) <= 1, 'return to the reading position');
  assert.equal((await transcript(b.id)).filter(m => m.text === phrase).length, 2);
  console.log('Plan progress passed: one-line outcome, stable transcript, compact actions, historical errors, cross-project messages, keyboard, 320px and 125%.');
} finally {
  socket?.close();
  if (chrome?.pid) {
    chrome.kill();
    await waitPidGone(chrome.pid);
  }
  await app?.close();
  rmrf(root);
}
