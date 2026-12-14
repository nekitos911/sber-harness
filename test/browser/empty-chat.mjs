// node test/browser/empty-chat.mjs; HARNESS_EMPTYCHAT_BENCH=1 compares a pre-fix checkout and current code.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { CODE_ROOT } from '../../server/config.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir } from '../helpers.js';

delete process.env.CONSOLE_MCP_SETTINGS;
delete process.env.CONSOLE_MCP_SECRETS;
delete process.env.HARNESS_MCP_SECRETS;
const root = tmpDir('empty-chat-');
process.env.HARNESS_USER_SETTINGS = path.join(root, 'absent-settings.json');
const profile = path.join(root, 'browser');
const projects = path.join(root, 'projects');
const repos = Array.from({ length: 6 }, (_, index) => makeRepo(path.join(projects, 'repo-' + index)));
const linked = path.join(root, 'linked');
gitIn(repos[1], 'worktree', 'add', '-q', '-b', 'linked-test', linked);

let mcpCalls = 0;
const probe = http.createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  if (req.method === 'DELETE') return res.writeHead(204).end();
  mcpCalls++;
  const message = JSON.parse(text);
  if (message.id == null) return res.writeHead(202).end();
  const result = message.method === 'initialize' ? { protocolVersion: '2025-06-18' } : { tools: [] };
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
});
await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));

const chrome = spawn(process.env.HARNESS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
  '--headless=new', '--disable-background-networking', '--disable-component-update', '--disable-sync',
  '--disable-extensions', '--no-default-browser-check', '--no-first-run', '--remote-debugging-port=0',
  '--user-data-dir=' + profile, 'about:blank',
], { stdio: 'ignore', windowsHide: true });
let chromeError;
chrome.on('error', (error) => { chromeError = error; });
async function until(label, probe) {
  for (let attempt = 0; attempt < 160; attempt++) {
    if (chromeError) throw chromeError;
    const value = await probe();
    if (value) return value;
    await pause(40);
  }
  throw new Error('Timed out: ' + label);
}
const read = (file) => fs.readFile(file, 'utf8').catch((err) => { if (err.code === 'ENOENT') return ''; throw err; });
const records = (text) => text.split(/\r?\n/).filter(Boolean).map(JSON.parse);
const stats = (samples) => {
  const values = samples.map((x) => x.ms).sort((a, b) => a - b);
  const p = (q) => values.length ? Math.round(values[Math.ceil(values.length * q) - 1] * 10) / 10 : null;
  return { n: values.length, p50: p(0.5), p95: p(0.95),
    git: samples.reduce((n, s) => n + s.git.length, 0),
    worktreeLists: samples.flatMap((s) => s.git).filter((args) => args[0] === 'worktree').length,
    remoteGit: samples.flatMap((s) => s.git).filter((args) => args.some((a) => ['fetch', 'ls-remote', 'pull', 'push'].includes(a))).length,
    mcp: samples.reduce((n, s) => n + s.mcp, 0), files: samples.filter((s) => s.prepared).length };
};

let socket;
let app;
try {
  const marker = await until('isolated Chromium', () => read(path.join(profile, 'DevToolsActivePort')));
  const [port] = marker.trim().split(/\r?\n/);
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  socket = new WebSocket(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
  const listeners = new Map();
  let sequence = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    listeners.get(message.id)?.(message);
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => { listeners.delete(id); reject(new Error(method + ' timed out')); }, 20000);
    listeners.set(id, (reply) => {
      clearTimeout(timeout);
      listeners.delete(id);
      if (reply.error) reject(new Error(reply.error.message));
      else resolve(reply.result);
    });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (fn, ...args) => {
    const expression = '(' + fn.toString() + ')(...'+ JSON.stringify(args) + ')';
    const reply = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value;
  };

  const bench = process.env.HARNESS_EMPTYCHAT_BENCH === '1';
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode });
  };
  const move = async (selector) => {
    const point = await evaluate(selector => {
      const r = document.querySelector(selector).getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, selector);
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  };
  const checkChatRows = async () => {
    const [short, long] = (await app.api('GET', '/api/state')).body.sessions.filter(s => s.cwd === projects && !s.turnCount);
    const title = 'Проверить изменение банковских тарифов за последний месяц и подготовить отчёт';
    await app.api('PATCH', '/api/sessions/' + short.id, { title: 'План' });
    await app.api('PATCH', '/api/sessions/' + long.id, { title });
    await call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
    await evaluate(async id => {
      const store = await import('/src/store.ts');
      store.setState({ sidebar: true });
      store.openSession(id);
    }, short.id);
    const label = id => `.sidebar [data-session-id="${id}"] .label`;
    const tip = () => evaluate(() => document.querySelector('[role=tooltip]')?.textContent);
    await until('named chat rows', () => evaluate((a, b, t) => {
      return document.querySelector(a)?.textContent === 'План' && document.querySelector(b)?.textContent === t;
    }, label(short.id), label(long.id), title));
    await move(label(short.id));
    await pause(1050); // Longer than the pointer hover delay.
    assert.ok(!await tip(), 'a readable chat name needs no tooltip');
    await move(label(long.id));
    await until('only the clipped title', async () => (await tip()) === title);
    assert.ok(await evaluate(() => document.querySelector('[role=tooltip]').getBoundingClientRect().left >=
      document.querySelector('.sidebar').getBoundingClientRect().right), 'the tooltip leaves other chats visible');
    await key('Escape', 27);
    await until('dismiss chat title', async () => !await tip());

    await call('Emulation.setDeviceMetricsOverride', { width: 360, height: 580, deviceScaleFactor: 1, mobile: false });
    await evaluate(async () => {
      const { setState, openDialog } = await import('/src/store.ts');
      setState({ recovery: { sessions: [], message: '' } });
      openDialog({ kind: 'recovery' });
    });
    await until('empty recovery closes without a dialog', () => evaluate(async () =>
      !(await import('/src/store.ts')).getState().dialog && !document.querySelector('dialog[open]')));
    await evaluate(async (title, cwd) => {
      const { setState, openDialog } = await import('/src/store.ts');
      const sessions = Array.from({ length: 90 }, (_, i) => ({
        id: 'preview-' + i, title: title + i, cwd, at: Date.now(), role: 'worker', reason: 'harness_restart',
      }));
      setState({ recovery: { sessions, message: '' } });
      openDialog({ kind: 'recovery' });
    }, title, projects);
    await until('long recovery list', () => evaluate(() => document.querySelectorAll('.recovery-row').length === 90));
    await evaluate(() => document.querySelector('.recovery-row input').click());
    await until('partial selection has a mixed checkbox', () => evaluate(() =>
      document.querySelector('.recovery-choose input')?.indeterminate &&
      document.querySelector('.recovery-choose').textContent.includes('89 из 90')));
    await evaluate(() => document.querySelector('.recovery-row:last-child input').focus());
    await until('keyboard focus reveals the last checkbox inside the list', () => evaluate(() => {
      const row = document.querySelector('.recovery-row:last-child');
      const box = row.querySelector('.checkbox-box').getBoundingClientRect();
      const label = row.querySelector('.recovery-title').getBoundingClientRect();
      return box.right < label.left && row.contains(document.elementFromPoint(box.x + 5, box.y + 5));
    }));
    await key('Escape', 27);
  };
  const checkQuickPanel = async () => {
    const count = async () => (await app.api('GET', '/api/state')).body.sessions.length;
    const before = await count();
    const panel = () => evaluate(() => !!document.querySelector('.quick-agent-panel'));
    await move('.quick-agent-options');
    assert.equal(await panel(), false, 'passing the arrow must not instantly open a panel');
    await until('delayed agent preview', panel);
    assert.ok(await evaluate(() => document.activeElement.matches('.quick-tab-search input')), 'hover preserves search focus');
    await move('.quick-agent-panel textarea');
    await evaluate(() => document.querySelector('.quick-agent-panel textarea').focus());
    await call('Input.insertText', { text: 'Только черновик' });
    await evaluate(() => [...document.querySelectorAll('.quick-agent-models button')].find(el => el.textContent.includes('mock-beta')).click());
    await move('.quick-agent-options');
    await move('.quick-agent-panel input');
    await evaluate(() => document.querySelector('.quick-agent-panel input').focus());
    await call('Input.insertText', { text: 'mock-alpha' });
    await until('chosen model remains visible outside filter', () => evaluate(() =>
      document.querySelector('[aria-label="Показать выбранную модель"]')?.textContent.includes('mock-beta')));
    await key('Escape', 27);
    await until('Esc closes only the agent panel', () => evaluate(() =>
      !document.querySelector('.quick-agent-panel') && document.activeElement.matches('.quick-agent-options')));
    await key('ArrowRight', 39);
    await until('keyboard opens the panel', () => evaluate(() => document.activeElement.matches('.quick-agent-panel input')));
    await evaluate(() => document.querySelector('[aria-label="Показать выбранную модель"]').click());
    assert.deepEqual(await evaluate(() => [
      document.querySelector('.quick-agent-panel textarea').value,
      document.querySelector('.quick-agent-models [aria-selected=true]').textContent.trim(),
    ]), ['Только черновик', 'mock-beta']);
    await evaluate(() => document.querySelector('[aria-label="К агентам"]').click());
    await evaluate(() => document.querySelector('.quick-agent-options').click());
    await until('click restores the draft', () => evaluate(() =>
      document.querySelector('.quick-agent-panel textarea')?.value === 'Только черновик'));
    await key('Escape', 27);
    assert.equal(await count(), before, 'hover, model choice and editing the draft create no sessions');
  };
  const rounds = bench ? Number(process.env.HARNESS_EMPTYCHAT_ROUNDS || 5) : 1;
  const samples = { root: { cold: [], warm: [] }, repo: { cold: [], warm: [] }, linked: { cold: [], warm: [] } };
  let idleRuns = 0;
  let mcpDuringTrial = 0;
  for (let round = 0; round < rounds; round++) {
    const argv = path.join(root, 'argv-' + round + '.jsonl');
    const trace = path.join(root, 'git-' + round + '.jsonl');
    process.env.MOCK_AGENT_ARGV_FILE = argv;
    const discovery = { prompt: bench ? '/models' : '/model __harness_empty_chat__', timeoutMs: 3000 };
    const seenBefore = mcpCalls;
    app = await startTestServer({
      user: { setupDone: true },
      workspaces: { root: projects, repos },
      agents: {
        gigacode: { enabled: false, modelRefsScan: [], history: { dirs: [] } },
        mock: { modelsDiscovery: discovery, history: { dirs: [] }, ...(!bench && { models: ['mock-alpha', 'mock-beta'] }) },
        second: { launcher: 'mock', modelsDiscovery: discovery },
        acpmock: { launcher: 'mock', transport: 'acp', command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')] },
        steermock: { launcher: 'mock', transport: 'acp', command: [process.execPath, path.join(CODE_ROOT, 'test/fixtures/steer-provider.mjs')],
          approvalMode: 'auto', approvalModes: ['plan', 'default', 'auto-edit', 'auto'] },
        missing: { launcher: 'mock', command: [path.join(root, 'missing-agent.exe')] },
      },
      integrations: { tasks: { enabled: false, server: 'bench' }, pr: { enabled: false } },
      mcpServers: { bench: { url: 'http://127.0.0.1:' + probe.address().port + '/mcp' } },
    }, { dev: true });

    await call('Page.navigate', { url: app.srv.url });
    await until('ready store', () => evaluate(async (origin) => location.origin === origin && !!document.querySelector('.app') &&
      (await import('/src/store.ts')).getState().loaded, app.srv.url).catch(() => false));
    const workspaces = (await app.api('GET', '/api/state')).body.workspaces;
    const ws = workspaces.find((entry) => entry.path === repos[1]);
    const linkedList = (await app.api('GET', '/api/workspaces/' + ws.id + '/worktrees')).body;
    await evaluate(async (id, list) => {
      const store = await import('/src/store.ts');
      store.setState((s) => ({ sidebar: false, panel: false, worktrees: { ...s.worktrees, [id]: list } }));
    }, ws.id, linkedList);
    const locations = [['root', projects], ['repo', repos[0]], ['linked', linked]];
    let lastId;
    for (const [kind, cwd] of locations) {
      for (let iteration = 0; iteration < (bench ? 4 : 2); iteration++) {
        await evaluate(async (folder) => (await import('/src/store.ts')).openWorktreeOverview(folder), cwd);
        const useHomeButton = iteration === 0;
        if (!useHomeButton) {
          await evaluate(() => document.querySelector('[aria-label="Новая вкладка в этом дереве"]').click());
        }
        // The first row is the configured default agent. Match the old menu too for baseline runs.
        const selector = useHomeButton ? '.wt-home-head button' : bench
          ? '.quick-tab-agent button[aria-label^="Начать чат · "], [role=menuitem]' : '.quick-tab-agent > .quick-agent-start';
        const actionIndex = await until('empty chat action', () => evaluate((selector) => {
          const index = [...document.querySelectorAll(selector)].findIndex(el => el.getClientRects().length && !el.disabled &&
            (el.getAttribute('aria-label')?.startsWith('Начать чат · ') || ['Новый чат', 'Начать работу'].includes(el.textContent.trim())));
          return index >= 0 && { index };
        }, selector));
        if (!bench && !useHomeButton && kind === 'root') await checkQuickPanel();
        const before = !bench && !useHomeButton ? (await app.api('GET', '/api/state')).body.sessions : null;
        const previousTrace = await read(trace);
        const mcpBefore = mcpCalls;
        process.env.GIT_TRACE2_EVENT = trace;
        let result;
        try {
          result = await evaluate(async (selector, index) => {
            const store = await import('/src/store.ts');
            const prior = new Set(store.getState().sessions.map((s) => s.id));
            const action = document.querySelectorAll(selector)[index];
            const start = performance.now();
            (action.querySelector('.ellipsis') ?? action).click();
            while (performance.now() - start < 10000) {
              await new Promise(requestAnimationFrame);
              const state = store.getState();
              if (state.view.kind !== 'wt') continue;
              const active = state.wt[store.wtKey(state.view.cwd)]?.active;
              const id = active?.startsWith('s:') ? active.slice(2) : null;
              const created = id && !prior.has(id) && state.sessions.find((s) => s.id === id);
              const input = document.querySelector('.tabpanel:not([hidden]) textarea.composer-input');
              if (created && input?.getClientRects().length) return { ms: performance.now() - start, session: created };
            }
            throw new Error('Composer was not ready');
          }, selector, actionIndex.index);
        } finally { delete process.env.GIT_TRACE2_EVENT; }
        if (before) {
          const created = (await app.api('GET', '/api/state')).body.sessions.filter(s => !before.some(old => old.id === s.id));
          assert.deepEqual(created.map(s => s.id), [result.session.id], 'click on the agent name creates exactly one session');
          assert.equal(result.session.agent, 'mock');
          assert.notEqual(result.session.model, 'mock-beta', 'the name uses defaults, not the model draft');
          assert.equal(result.session.turnCount ?? 0, 0, 'the draft was not sent');
        }
        const git = records((await read(trace)).slice(previousTrace.length)).filter((e) => e.event === 'start').map((e) => e.argv.slice(1));
        const prepared = result.session.settingsPath && await fs.stat(result.session.settingsPath).then(() => true, () => false);
        const expected = workspaces.find((entry) => entry.path === (kind === 'linked' ? repos[1] : cwd));
        assert.deepEqual([result.session.cwd, result.session.workspaceId, result.session.worktreePath, result.session.status],
          [cwd, expected.id, kind === 'root' ? null : cwd, 'idle']);
        samples[kind][iteration ? 'warm' : 'cold'].push({ ms: result.ms, git, mcp: mcpCalls - mcpBefore, prepared });
        if (!bench) assert.equal(prepared, false);
        lastId = result.session.id;
      }
    }
    const launches = records(await read(argv));
    idleRuns += launches.length;
    mcpDuringTrial += mcpCalls - seenBefore;
    if (!bench) {
      assert.deepEqual(launches.map((event) => event.argv), [], 'neither model discovery nor a turn has launched an agent process');
      assert.equal(mcpCalls - seenBefore, 0, 'startup/empty chat do not probe MCP');
      await evaluate(() => { window.beforeHarnessReload = true; });
      await call('Page.reload');
      await until('same empty chat after reload', () => evaluate(async (id) => {
        // Let the page install React Refresh before importing its modules from the test.
        if (window.beforeHarnessReload || !document.querySelector('.app')) return false;
        const { getState, wtKey } = await import('/src/store.ts');
        const s = getState();
        const input = document.querySelector('.tabpanel:not([hidden]) textarea.composer-input');
        if (s.loaded && s.view.kind === 'wt' && s.wt[wtKey(s.view.cwd)]?.active === 's:' + id && input?.getClientRects().length) {
          input.focus();
          return true;
        }
        return false;
      }, lastId).catch(() => false));
      await call('Input.insertText', { text: 'first real message' });
      await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await until('first turn', async () => (await app.api('GET', '/api/state')).body.sessions.find((s) => s.id === lastId)?.finishedAt);
      const firstLaunches = records(await read(argv));
      assert.equal(firstLaunches.filter((event) => event.env.HARNESS_SESSION_ID === lastId).length, 1);
      assert.equal(firstLaunches.filter(event => !event.env.HARNESS_SESSION_ID && event.argv.includes(discovery.prompt)).length, 1,
        'the first actual turn discovers the model catalogue exactly once');
      assert.equal(firstLaunches.length, 2);

      const rootWorkspace = workspaces.find((entry) => entry.path === projects);
      const folderInLinked = path.join(linked, 'nested');
      await fs.mkdir(folderInLinked);
      const traceBefore = await read(trace);
      process.env.GIT_TRACE2_EVENT = trace;
      let acp;
      let missing;
      try {
        acp = await app.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd: folderInLinked, workspaceId: rootWorkspace.id });
        missing = await app.api('POST', '/api/sessions', { kind: 'chat', agent: 'missing', cwd: projects, workspaceId: rootWorkspace.id });
      } finally { delete process.env.GIT_TRACE2_EVENT; }
      assert.equal(acp.status, 200);
      assert.equal(missing.status, 200);
      assert.deepEqual([acp.body.cwd, acp.body.workspaceId, acp.body.worktreePath, acp.body.branch, acp.body.status],
        [folderInLinked, ws.id, linked, 'linked-test', 'idle']);
      await assert.rejects(fs.stat(acp.body.settingsPath), { code: 'ENOENT' });
      await assert.rejects(fs.stat(missing.body.settingsPath), { code: 'ENOENT' });
      assert.equal((await read(trace)).slice(traceBefore.length), '', 'idle create API launches no Git executable even with a wrong workspace hint');
      assert.deepEqual(records(await read(argv)), firstLaunches, 'opening pending ACP does not start a child');
      assert.equal((await app.api('POST', '/api/sessions/' + acp.body.id + '/messages', { text: 'ACP first real message' })).status, 200);
      await until('first ACP turn', async () => (await app.api('GET', '/api/state')).body.sessions.find((s) => s.id === acp.body.id)?.finishedAt);
      const acpStarts = records(await read(argv)).filter((event) => event.env.HARNESS_SESSION_ID === acp.body.id);
      assert.equal(acpStarts.length, 1);
      assert.equal(acpStarts[0].acp, true);

      assert.equal((await app.api('POST', '/api/sessions/' + missing.body.id + '/messages', { text: 'try unavailable agent' })).status, 200);
      const failure = await until('missing CLI notice', async () => (await app.api('GET', '/api/sessions/' + missing.body.id + '/messages')).body.find((m) => m.kind === 'error'));
      assert.match(failure.text, /missing-agent[.]exe|не найден|ENOENT/u);
      assert.equal(records(await read(argv)).length, firstLaunches.length + 1, 'missing binary did not trigger a fallback');

      const deferred = await evaluate(async (root, first, second) => {
        const store = await import('/src/store.ts');
        const { newChat } = await import('/src/lib/actions.ts');
        store.openWorktreeOverview(root);
        const before = new Set(store.getState().sessions.map((s) => s.id));
        const fetch = window.fetch;
        const releases = [];
        window.fetch = (input, init) => {
          if (!String(input).endsWith('/api/sessions') || init?.method !== 'POST') return fetch(input, init);
          return new Promise((resolve) => releases.push(resolve)).then(() => fetch(input, init));
        };
        try {
          const a = newChat({ cwd: first });
          const duplicate = newChat({ cwd: first });
          const b = newChat({ cwd: second });
          const pending = releases.length;
          store.openScreen('inbox');
          for (const release of releases.reverse()) release();
          await Promise.all([a, duplicate, b]);
          const state = store.getState();
          const created = state.sessions.filter((s) => !before.has(s.id));
          return { pending, same: a === duplicate, view: state.view, locations: created.map((s) => s.cwd).sort(),
            allTabs: created.every((s) => state.wt[store.wtKey(s.worktreePath || s.cwd)]?.tabs.some((tab) => tab.id === s.id)) };
        } finally { window.fetch = fetch; }
      }, projects, repos[2], linked);
      assert.equal(deferred.pending, 2);
      assert.equal(deferred.same, true);
      assert.deepEqual(deferred.view, { kind: 'screen', screen: 'inbox' });
      assert.deepEqual(deferred.locations, [repos[2], linked].sort());
      assert.equal(deferred.allTabs, true);

      const passive = await app.api('GET', '/api/mcp/servers?passive=1');
      assert.equal(passive.body.find((m) => m.name === 'bench').checked, false);
      assert.equal(mcpCalls - seenBefore, 0);
      assert.equal((await app.api('GET', '/api/mcp/servers')).body.find((m) => m.name === 'bench').ok, true);
      const afterProbe = mcpCalls;
      const cached = await app.api('GET', '/api/mcp/servers?passive=1');
      assert.equal(cached.body.find((m) => m.name === 'bench').ok, true);
      assert.equal(mcpCalls, afterProbe, 'passive service status reuses the health check');
      assert.equal((await app.api('GET', '/api/agents/second/info?discover=1')).status, 200);
      await until('model discovery on demand', async () => (await app.api('GET', '/api/agents/second/info')).body.models.some((m) => m.available === true));
      assert.equal(records(await read(argv)).length, firstLaunches.length + 2, 'requesting the second catalogue adds one CLI run');
      await checkChatRows();
      await call('Emulation.setDeviceMetricsOverride', { width: 720, height: 480, deviceScaleFactor: 1.25, mobile: false });
      await evaluate(async () => (await import('/src/store.ts')).openScreen('home'));
      await until('home composer', () => evaluate(() => !!document.querySelector('.handoff .composer-input')));
      for (const text of ['/', '$', '@']) {
        await evaluate(() => document.querySelector('.handoff .composer-input').select());
        await call('Input.insertText', { text });
        await until('suggestions above the whole composer for ' + text, () => evaluate(() => {
          const menu = document.querySelector('.suggest:has([role=listbox][aria-busy=false])')?.getBoundingClientRect();
          const box = document.querySelector('.handoff-box').getBoundingClientRect();
          return !!menu && Math.abs(box.top - menu.bottom - 4) < 2 && Math.abs(box.width - menu.width) < 2 &&
            menu.top > 0 && box.bottom <= document.querySelector('.statusbar').getBoundingClientRect().top + 1;
        }));
        await key('Escape', 27);
        await until('closing suggestions keeps the draft', () => evaluate(value =>
          !document.querySelector('.suggest') && document.querySelector('.handoff .composer-input').value === value, text));
      }
      await evaluate(async id => (await import('/src/store.ts')).openSession(id), lastId);
      await until('message to quote', () => evaluate(() => {
        const chat = document.querySelector('.tabpanel:not([hidden]) .chat');
        if (!chat?.querySelector('.msg-user > .md p')) return false;
        chat.querySelector('.composer-input').focus();
        return true;
      }));
      await call('Input.insertText', { text: 'Уточни этот фрагмент' });
      await evaluate(() => {
        const line = document.querySelector('.tabpanel:not([hidden]) .msg-user > .md p');
        line.scrollIntoView({ block: 'center', behavior: 'instant' });
        const start = line.textContent.indexOf('real message');
        getSelection().setBaseAndExtent(line.firstChild, start, line.firstChild, start + 12);
      });
      const point = await until('selection action', () => evaluate(() => {
        const box = document.querySelector('.quote-selection')?.getBoundingClientRect();
        return box && { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      }));
      assert.equal(await evaluate(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, cancelable: true }));
        return document.activeElement?.matches('.quote-selection');
      }), false, 'a tab switch must not focus the quote button');
      for (const type of ['mousePressed', 'mouseReleased']) {
        await call('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
      }
      await until('excerpt above unchanged draft', () => evaluate(() =>
        document.querySelector('.composer .reply-excerpt')?.textContent === 'real message' &&
        document.activeElement?.value === 'Уточни этот фрагмент'));
      await key('Enter', 13);
      const quoted = await until('quoted response', async () =>
        (await app.api('GET', '/api/sessions/' + lastId + '/messages')).body.find(m => m.reply));
      assert.equal(quoted.reply.text, 'real message');
      assert.equal(quoted.text, 'Уточни этот фрагмент');
      await verifyLiveSend(app, evaluate, call);
      await verifyToolTranscript(app, evaluate);
      await verifyIdleTranscript(app, evaluate, call);
      await verifyResourceSettings(app, evaluate, until);
      await evaluate(async () => (await import('/src/store.ts')).setState({ conn: 'closed', authExpired: true }));
      await until('reload is focused in the restart warning', () => evaluate(() =>
        document.activeElement?.matches('dialog.auth-card:modal button')));
      await key('Escape', 27);
      assert.equal(await evaluate(() => {
        const reload = document.querySelector('dialog.auth-card:modal button');
        let received = false;
        reload?.addEventListener('click', event => { event.stopPropagation(); received = true; }, { once: true });
        reload?.click();
        return received;
      }), true, 'the offline guard must let the local reload action through');
    }
    await app.close();
    app = null;
  }
  for (const [kind, timings] of Object.entries(samples)) {
    console.log(JSON.stringify({ kind, cold: stats(timings.cold), warm: stats(timings.warm) }));
    if (!bench) assert.equal(stats([...timings.cold, ...timings.warm]).remoteGit, 0);
  }
  console.log(JSON.stringify({ repositories: repos.length, idleCliProcesses: idleRuns, mcpRequests: mcpDuringTrial }));
} finally {
  delete process.env.GIT_TRACE2_EVENT;
  delete process.env.MOCK_AGENT_ARGV_FILE;
  socket?.close();
  chrome.kill();
  if (app) await app.close();
  probe.closeAllConnections();
  await new Promise((resolve) => probe.close(resolve));
  rmrf(root);
}

async function verifyLiveSend(server, evaluate, call) {
  const cwd = repos[4];
  const { body: chat } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'steermock', cwd });
  const route = '/api/sessions/' + chat.id;
  const state = async () => (await server.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
  const messages = async () => (await server.api('GET', route + '/messages')).body;
  const gate = name => fs.writeFile(path.join(cwd, name), '');
  const active = '.tabpanel:not([hidden]) .chat ';
  await until('fresh chat received', () => evaluate(async id =>
    (await import('/src/store.ts')).getState().sessions.some(s => s.id === id), chat.id));
  await evaluate(async id => {
    localStorage.setItem('harness.composer.delivery', 'queue');
    (await import('/src/store.ts')).openSession(id);
  }, chat.id);
  const send = async (text, modifiers, image = false) => {
    await until('live composer', () => evaluate(sel => {
      const field = document.querySelector(sel);
      field?.focus();
      return field && document.activeElement === field;
    }, active + '.composer-input'));
    await call('Input.insertText', { text });
    await until('draft visible', () => evaluate((sel, t) => document.querySelector(sel + '.composer-input').value === t, active, text));
    if (image) {
      await evaluate(sel => {
        const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));
        const input = document.querySelector(sel + 'input[type=file]');
        const dt = new DataTransfer();
        dt.items.add(new File([bytes], 'Снимок.png', { type: 'image/png' }));
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }, active);
      await until('uploaded image in the live draft', () => evaluate(sel =>
        document.querySelector(sel + '.composer-input').value.includes('[Изображение'), active));
    }
    assert.ok(await evaluate(sel => !document.querySelector(sel + '.delivery-menu') &&
      !!document.querySelector(sel + 'button[aria-label="Режим подтверждений"]'), active));
    for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers });
  };
  await until('chat ready for first message', () => evaluate((sel, id) =>
    document.querySelector(sel)?.closest('.tabpanel')?.id.includes(id), active + '.composer-input', chat.id));
  await evaluate(async (id, sel) => {
    const root = document.querySelector(sel);
    window.queueFrames = 0;
    window.queueObserver = new MutationObserver(changes => {
      for (const change of changes) for (const el of change.addedNodes) {
        if (el instanceof Element && (el.matches('.composer-queue') || el.querySelector('.composer-queue'))) window.queueFrames++;
      }
    });
    window.queueObserver.observe(root, { subtree: true, childList: true });
    const { setState } = await import('/src/store.ts');
    const queue = [{ id: 'pending', clientMessageId: 'pending-first', from: 'user', text: 'Первое сообщение', at: Date.now() }];
    setState(s => ({ sessions: s.sessions.map(c => c.id !== id ? c : { ...c, queue, queued: 1, executionQueued: true }) }));
  }, chat.id, active.trim());
  await until('first message appears directly in transcript while awaiting admission', () => evaluate(sel =>
    document.querySelector(sel + '.msg-user')?.textContent.includes('Первое сообщение') &&
    !document.querySelector(sel + '.composer-queue'), active));
  await evaluate(async id => {
    const { setState } = await import('/src/store.ts');
    setState(s => ({ sessions: s.sessions.map(c => c.id !== id ? c : { ...c, queue: [], queued: 0, executionQueued: false }) }));
  }, chat.id);
  await send('#steer-flow', 0);
  await until('first active tool', async () => (await messages()).some(m => m.tool?.id === 'first'));
  const pid = (await state()).acpConnection.pid;
  assert.ok(pid, 'the current chat has a live ACP process');
  assert.equal(await evaluate(() => { window.queueObserver.disconnect(); return window.queueFrames; }), 0);
  assert.equal(await evaluate(sel => document.querySelectorAll(sel + '.msg-user').length, active), 1);
  await send('Уточнение до передачи', 0);
  const cancel = active + '.msg-actions button[aria-label="Отменить до передачи"]';
  await until('cancel next to copy under the pending message', () => evaluate(sel =>
    !!document.querySelector(sel)?.parentElement.querySelector('[aria-label="Скопировать текст"]'), cancel));
  const [pending] = (await state()).queue;
  assert.equal(pending.inBandTurn, 1);
  const clock = active + '.msg-actions .delivery-pending';
  const point = await until('pending delivery clock in view', () => evaluate(async (sel, id) => {
    const badge = document.querySelector(sel);
    if (badge?.closest('[data-mid]')?.dataset.mid !== id) return;
    // TooltipLayer dismisses on scroll. Wait for the transcript to settle
    // after the new bubble is added before moving the mouse to its clock.
    const before = badge.getBoundingClientRect();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const r = badge.getBoundingClientRect();
    if (before.x !== r.x || before.y !== r.y) return;
    if (!r.width || !badge.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))) return;
    return { text: badge.textContent, x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, clock, pending.id));
  assert.equal(await evaluate(sel => document.querySelector(sel)?.parentElement.querySelector('.delivery-wait-label')?.textContent, clock), 'Ждёт передачи');
  assert.equal(point.text, '');
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await until('delivery tooltip below the bubble', () => evaluate(sel => {
    const tip = document.querySelector('[role=tooltip]');
    return tip?.textContent === 'Ожидает отправки' && tip.getBoundingClientRect().top >= document.querySelector(sel).getBoundingClientRect().bottom;
  }, clock));
  await evaluate(sel => document.querySelector(sel).click(), cancel);
  await until('only the pending message was cancelled', async () =>
    (await server.api('GET', route + '/delivery/' + pending.clientMessageId)).body.receipt.state === 'cancelled');
  await send('После ответа', 2);
  const now = active + '.cq-actions .btn';
  await until('alternate delivery queued in the same chat', () => evaluate(sel => !!document.querySelector(sel), now));
  await evaluate(sel => document.querySelector(sel).click(), now);
  await until('prioritized without interrupt', async () => (await state()).queue[0]?.priorityTurn === 1);
  assert.equal(await evaluate(() => !!document.querySelector('dialog[open]')), false);
  await gate('first.open');
  await gate('first.publish');
  await until('correction delivered', async () => (await messages()).some(m => m.deliveryVia === 'mcp' && m.text === 'После ответа'));
  assert.equal((await state()).acpConnection.pid, pid);
  await until('cancel hidden after delivery', () => evaluate(sel => !document.querySelector(sel), cancel));
  await until('second active tool', async () => (await messages()).some(m => m.tool?.id === 'second'));
  await send('Продолжай с этим уточнением', 0);
  await until('normal Enter still steers', async () => (await state()).queue[0]?.inBandTurn === 1);
  await send('Учитывай и эту схему', 0, true);
  await until('both text and image join the same live turn', async () => (await state()).queue[1]?.inBandTurn === 1);
  const { body: question } = await server.api('POST', '/api/agent/ask',
    { question: 'Где хранить результат?', blocking: false }, { 'x-harness-session': chat.id });
  const answer = await server.api('POST', route + '/answer', {
    questionId: question.questionId, expectedTurn: question.expectedTurn, answer: 'Рядом с проектом',
  });
  assert.equal(answer.status, 200);
  const historyState = label => evaluate((sel, value) =>
    [...document.querySelectorAll(sel + '.ask-history .step-meta')].some(item => item.textContent === value) &&
    !document.querySelector(sel + '.composer-queue') && !document.querySelector(sel)?.innerText.includes('[harness] Ответ на'), active, label);
  await until('answer pending only in question history', () => historyState('Ждёт передачи'));
  assert.equal(await evaluate(sel => !!document.querySelector(sel + '.composer-queue'), active), false);
  assert.equal((await state()).acpConnection.pid, pid);
  await gate('second.open');
  await until('answer awaiting tool receipt', () => historyState('Передаётся'));
  await gate('second.publish');
  await until('same turn completed', async () => (await state()).status === 'idle');
  await until('answer delivered only once', () => historyState('Отвечено'));
  assert.equal((await state()).turnCount, 1);
  assert.equal((await messages()).filter(m => m.text === 'После ответа').length, 1);
  assert.equal((await messages()).filter(m => m.deliveryVia === 'mcp' && m.text === 'Продолжай с этим уточнением').length, 1);
  const delivered = (await messages()).filter(m => m.text?.startsWith('Учитывай и эту схему'));
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].deliveryVia, 'mcp');
  assert.match(delivered[0].text, /\[Изображение №1\][\s\S]*Вложения:\n1\. .*Снимок\.png$/);
}

async function verifyToolTranscript(server, evaluate) {
  const { body: chat } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] });
  await until('transcript fixture', () => evaluate(async id =>
    (await import('/src/store.ts')).getState().sessions.some(s => s.id === id), chat.id));
  await evaluate(async id => {
    const { saveDraft } = await import('/src/lib/draft.ts');
    saveDraft('seen:' + id, Date.now() - 15000);
    (await import('/src/store.ts')).openSession(id);
  }, chat.id);
  await until('transcript in store', () => evaluate(async id => !!(await import('/src/store.ts')).getState().messages[id], chat.id));
  await evaluate(async id => {
    const now = Date.now() - 5000;
    const rows = Array.from({ length: 28 }, (_, i) => ({ id: 'm' + i, sessionId: id, kind: 'assistant',
      turn: 1, at: now - 25000 + i, text: 'Previous message ' + i }));
    const base = { sessionId: id, turn: 2, at: now, text: '' };
    const command = 'node --test ' + 'example-'.repeat(20) + 'last.test.js';
    const tool = { id: 'sh', name: 'run_shell_command', input: { command }, output: null, status: 'running', autoApproved: true };
    rows.push({ ...base, id: 'write', kind: 'tool', tool: { id: 'file', name: 'edit', status: 'ok',
      input: { file_path: '.gitignore', old_string: 'one', new_string: 'two' }, output: '--- .gitignore\n+++ .gitignore\n-context\n-one\n+context\n+two' } },
      { ...base, id: 'permission', kind: 'system', systemInfo: 'auto-permission', autoPermissionToolId: 'sh', text: 'Разрешено автоматически: run_shell_command' },
      { ...base, id: 'command', kind: 'tool', tool });
    const { setState } = await import('/src/store.ts');
    setState(s => ({ messages: { ...s.messages, [id]: rows }, sessions: s.sessions.map(row => row.id !== id ? row :
      { ...row, status: 'running', phase: 'streaming', turnCount: 2, turnStartedAt: now, lastEventAt: now }) }));
  }, chat.id);
  const active = '.tabpanel:not([hidden]) .chat ';
  const click = selector => evaluate(sel => document.querySelector(sel).click(), active + selector);
  await until('one group and a visible unread marker', () => evaluate(sel =>
    document.querySelector(sel + '.new-divider') && document.querySelectorAll(sel + '.tool-run-wrap').length === 1, active));
  await click('.tool-run > .disclosure-head button');
  await click('.tool-steps [data-mid=write] .disclosure-toggle');
  await click('[data-mid=command] .disclosure-toggle');
  await until('single diff and full silent command', () => evaluate(sel => {
    const body = document.querySelector(sel);
    return !!body.querySelector('.chat-diff .dr[data-k=add]') && !body.querySelector('.tool-output [aria-label="Вывод"], .perm-history, .tool-noinput') &&
      body.querySelector('[aria-label="Команда"]')?.textContent.endsWith('last.test.js') && body.querySelectorAll('.step-approval').length === 1;
  }, active));
  await evaluate(async id => (await import('/src/store.ts')).setState(s => ({ messages: { ...s.messages,
    [id]: s.messages[id].map(m => m.id !== 'command' ? m : { ...m, tool: { ...m.tool, liveOutput: 'Checking…' } }) } })), chat.id);
  await until('running output', () => evaluate(sel => document.querySelector(sel + '[aria-label="Вывод"]')?.textContent === 'Checking…', active));
  const bottom = () => evaluate(sel => { const el = document.querySelector(sel); el.scrollTop = el.scrollHeight }, active + '.chat-scroll');
  await bottom();
  await click('.turn-files-head');
  await click('.turn-file .disclosure-toggle');
  await evaluate(sel => { document.querySelector(sel).scrollTop -= 200 }, active + '.chat-scroll');
  await until('scrolled up', () => evaluate(sel => !!document.querySelector(sel + '.to-bottom'), active));
  await bottom();
  await until('open file survives scrolling, no stale arrow or unread marker', () => evaluate(sel =>
    document.querySelector(sel + '.turn-file[data-open=true]') && !document.querySelector(sel + '.to-bottom') && !document.querySelector(sel + '.new-divider'), active));
}

// Последняя сотня сообщений сворачивается до нескольких строк. Правки хода
// находятся на предыдущей странице, а её кнопка попадает в область предзагрузки.
async function verifyIdleTranscript(server, evaluate, call) {
  const { body: { id } } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] });
  await call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
  await until('idle chat fixture', () => evaluate(async id =>
    (await import('/src/store.ts')).getState().sessions.some(s => s.id === id), id));
  const result = await evaluate(async id => {
    const store = await import('/src/store.ts');
    const { legacyPage, PAGE_SIZE } = await import('/src/lib/transcriptPages.ts');
    const at = Date.now() - 10000;
    const message = (id, kind, text, turn = 2) => ({ id, kind, text, at, turn });
    const commands = Array.from({ length: PAGE_SIZE - 2 }, (_, i) => i === 68 ? message('q3', 'user', 'И ещё проверь файлы') : ({
      ...message('cmd-' + i, 'tool', ''), tool: { id: 'tool-' + i, name: 'run_shell_command', status: 'ok', input: { command: 'node --test' }, output: 'ok' },
    }));
    const rows = [
      message('q1', 'user', 'Что уже сделано?', 1),
      message('a1', 'assistant', 'Проверили требования.', 1),
      message('q2', 'user', 'Сверь правки'),
      ...Array.from({ length: 12 }, (_, i) => ({ ...message('edit-' + i, 'tool', ''), tool: {
        id: 'edit-' + i, name: 'edit', status: 'ok', input: { file_path: 'src/report-' + i + '.ts', old_string: 'one', new_string: 'two' },
      } })),
      ...commands, message('report', 'assistant', Array.from({ length: 6 }, (_, i) => (i + 1) + '. Проверен компонент').join('\n')),
      { ...commands[0], id: 'last', tool: { ...commands[0].tool, id: 'last' } },
    ].map(row => ({ ...row, sessionId: id }));
    const original = window.fetch;
    let loads = 0;
    window.fetch = (input, init) => {
      const url = new URL(input, location.href);
      if (url.pathname === '/api/sessions/' + id + '/messages') {
        const view = url.searchParams.get('view');
        if (view === 'user-nav') return Promise.resolve(Response.json({ count: 3, before: url.searchParams.get('anchor') === 'q1' ? 0 : 2, items: [] }));
        if (view === 'page') {
          const before = url.searchParams.get('before') ?? undefined;
          if (before) loads++;
          return Promise.resolve(Response.json({ ...legacyPage(rows, { before }), first: rows[0], refs: [], cursor: 0 }));
        }
      }
      return original(input, init);
    };
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const find = sel => document.querySelector('.tabpanel:not([hidden]) .chat ' + sel);
    try {
      store.openSession(id);
      for (let i = 0; i < 120 && (!loads || !find('.msg-nav-mark[aria-current]') || !find('.turn-files-head')); i++) await frame();
      const el = find('.chat-scroll');
      const measure = () => [el.scrollTop, el.scrollHeight, el.clientHeight, find('.latest-turn-files')?.offsetHeight ?? 0,
        find('.msg-nav-mark[aria-current]')?.dataset.number];
      for (let i = 0; i < 10; i++) await frame();
      const start = measure();
      let movement = 0;
      for (let i = 0; i < 36; i++) {
        await frame();
        if (measure().some((v, k) => v !== start[k])) movement++;
      }
      return { loads, start, movement };
    } finally { window.fetch = original; }
  }, id);
  assert.equal(result.loads, 1, 'the previous page must not be reloaded while idle');
  assert.equal(result.movement, 0, 'scroll position, size, changes and message navigator remain still');
  const [top, height, viewport, summary, marker] = result.start;
  assert.ok(top > 0 && Math.abs(height - viewport - top) <= 1 && summary > 0 && marker === '3', JSON.stringify(result));
  const files = '.tabpanel:not([hidden]) .chat .latest-turn-files';
  await evaluate(sel => document.querySelector(sel + ' .turn-files-head').click(), files);
  await until('changes expand directly to files', () => evaluate(sel => {
    const body = document.querySelector(sel);
    return body?.querySelector('.turn-file') && !body.querySelector('input[type=search]');
  }, files));
  await evaluate(sel => document.querySelector(sel + ' .turn-files > button:last-child').click(), files);
  await until('all twelve files available', () => evaluate(sel => document.querySelectorAll(sel + ' .turn-file').length === 12, files));
  await evaluate(sel => document.querySelector(sel + ' .turn-file .disclosure-toggle').click(), files);
  await until('expanded diff on the loaded page', () => evaluate(sel => !!document.querySelector(sel + ' .turn-file[data-open=true] .chat-diff'), files));
}

async function verifyResourceSettings(app, evaluate, until) {
  const ui = label => '.settings-body button[aria-label="' + label + '"]';
  const pick = async (label, value) => {
    const selector = ui(label);
    await until(label, () => evaluate(s => !!document.querySelector(s), selector));
    await evaluate(s => document.querySelector(s).click(), selector);
    const option = '[role="listbox"][aria-label="' + label + '"] [data-value="' + value + '"]';
    await until(option, () => evaluate(s => !!document.querySelector(s), option));
    await evaluate(s => document.querySelector(s).click(), option);
  };
  const saved = async () => (await app.api('GET', '/api/settings')).body;
  const before = await saved();
  const agent = 'acpmock';
  assert.equal(before.agents[agent].transport, 'acp');
  await evaluate(async () => {
    const store = await import('/src/store.ts');
    store.setState({ settingsCategory: 'Рабочее место' });
    store.openScreen('settings');
  });
  await until('default agent in general settings', () => evaluate(s => !!document.querySelector(s), ui('Профиль новых чатов')));
  const nav = '.settings-links button[aria-label="Ресурсы"]';
  await evaluate(s => document.querySelector(s).click(), nav);
  await pick('Бюджет памяти Harness', '4096');
  await pick('Лимит исполнителей', '7');
  await pick('Исполнителей на одну задачу', '5');
  await pick('Параллельные проверки', '2');
  await pick('Дополнительный резерв памяти', '512');
  await pick('Профиль для настройки ресурсов', agent);
  await pick('Одновременных запусков', '3');
  await pick('Чатов в памяти', '6');
  await pick('Из них без активности', '1');
  await pick('Отключать после простоя', '10');
  await until('resource limits persisted', async () => {
    const { orchestration: o, agents } = await saved(), a = agents[agent];
    return o.memoryBudgetMiB === 4096 && o.minFreeMemoryMiB === 512 && o.maxActiveWorkers === 7 &&
      o.maxWorkersPerTask === 5 && o.maxConcurrentChecks === 2 && a.maxStarting === 3 &&
      a.acpMaxLoaded === 6 && a.acpMaxWarm === 1 && a.acpIdleMin === 10;
  });
  const result = await saved();
  assert.equal(result.defaultAgent, before.defaultAgent);
  assert.equal(result.recovery.autoResume, before.recovery.autoResume);
  assert.deepEqual(result.orchestration.smartFeatures, before.orchestration.smartFeatures);
  assert.deepEqual(result.orchestration.workAreaByWorkspace, before.orchestration.workAreaByWorkspace);
  for (const id of Object.keys(before.agents)) if (id !== agent) assert.deepEqual(result.agents[id], before.agents[id]);
  await evaluate(() => document.querySelector('.settings-back').click());
  await until('resource monitoring', () => evaluate(() => !!document.querySelector('.resource-trigger')));
  await evaluate(() => document.querySelector('.resource-trigger').click());
  await until('resource settings shortcut', () => evaluate(() => !!document.querySelector('.resource-actions button')));
  await evaluate(() => document.querySelector('.resource-actions button').click());
  await until('direct navigation to resources', () => evaluate(s =>
    !!document.querySelector(s + '[aria-current=page]') && !!document.querySelector('#set-resources'), nav));
  await evaluate(() => document.querySelector('.settings-back').click());
}
