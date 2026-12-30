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
  const marker = await until('isolated Chromium', async () => {
    // Chrome can still hold the marker exclusively while writing its port on Windows.
    try {
      const file = await read(path.join(profile, 'DevToolsActivePort'));
      return /^\d+\r?\n\//.test(file) && file;
    } catch (error) {
      if (error.code !== 'EBUSY') throw error;
      return false;
    }
  });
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
  const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence;
    // Keep the initiating scenario's location when the protocol times out.
    const deadline = new Error(method + ' timed out after 20000 ms');
    const timeout = setTimeout(() => { listeners.delete(id); reject(deadline); }, 20000);
    listeners.set(id, (reply) => {
      clearTimeout(timeout);
      listeners.delete(id);
      if (reply.error) reject(new Error(reply.error.message));
      else resolve(reply.result);
    });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const evaluateIn = sessionId => async (fn, ...args) => {
    const expression = '(' + fn.toString() + ')(...'+ JSON.stringify(args) + ')';
    const reply = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value;
  };
  const evaluate = evaluateIn();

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
  const checkProjectSearch = async (hiddenId) => {
    // Restore a saved sidebar search with one hidden project. Clearing just the query must keep that choice.
    await evaluate(async (id) => {
      const { setSbPrefs } = await import('/src/components/WorkspaceParams.tsx');
      setSbPrefs({ hiddenProjects: [id] });
      localStorage.setItem('harness.draft.sb:query', JSON.stringify('repo-1'));
    }, hiddenId);
    await call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
    await call('Page.reload');
    const rows = '#sidebar-projects .tree-project';
    const clear = '.sb-head [aria-label="Очистить поиск по сессиям и проектам"]';
    await until('restored project search', () => evaluate((selector) =>
      document.querySelector('.sb-search input')?.value === 'repo-1' &&
      document.querySelectorAll(selector).length === 1 && document.querySelector(selector).textContent.includes('repo-1'), rows).catch(() => false));
    assert.equal(await evaluate(selector => document.querySelector(selector)?.textContent.trim(), clear), '1 из 5');
    await evaluate(async () => (await import('/src/store.ts')).setState({ sidebar: true }));
    await until('sidebar search visible', () => evaluate(() => document.querySelector('.sb-search input')?.offsetWidth > 0));
    assert.ok(await evaluate(() => {
      const field = document.querySelector('.sb-search input');
      field.focus();
      field.select();
      return document.activeElement === field;
    }));
    await call('Input.insertText', { text: 'absent-project' });
    await until('empty search can be cleared', () => evaluate(selector =>
      document.querySelector(selector)?.textContent.trim() === '0 из 5', clear));
    await evaluate(selector => document.querySelector(selector).click(), clear);
    await until('projects returned without losing exclusions', () => evaluate((selector, button, id) =>
      document.querySelectorAll(selector).length === 5 && !document.querySelector(button) &&
      document.activeElement.matches('.sb-search input') && document.activeElement.value === '' &&
      localStorage.getItem('harness.draft.sb:query') === null &&
      JSON.parse(localStorage.getItem('harness.draft.sb:prefs')).hiddenProjects[0] === id, rows, clear, hiddenId));
    await evaluate(async () => (await import('/src/components/WorkspaceParams.tsx')).setSbPrefs({ hiddenProjects: [] }));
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
    if (process.argv.includes('--outbox')) {
      await verifyOutboxSubmit(app, evaluate, call);
      await verifyOutboxWindows(app, evaluate, evaluateIn, call);
      await verifyOutboxOrder(app, evaluate);
      console.log('Outbox browser checks passed at 390px and 1280px');
      await app.close();
      app = null;
      break;
    }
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
        if (!bench && !useHomeButton && kind === 'root') {
          await until('local icons for every installed terminal, including before native extraction', () => evaluate(async () => {
            const profiles = (await import('/src/store.ts')).getState().shellProfiles;
            const buttons = [...document.querySelectorAll('.quick-tab-tools button')];
            if (!profiles.length) return buttons.some(b => b.getAttribute('aria-label') === 'Новый терминал');
            return profiles.every(profile => {
              const button = buttons.find(b => b.getAttribute('aria-label') === 'Терминал · ' + profile.label);
              return button?.querySelector('img')?.naturalWidth > 0;
            });
          }));
          await checkQuickPanel();
        }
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
      await checkProjectSearch(workspaces.find((entry) => entry.path === repos[5]).id);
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
      await verifyModelChange(app, evaluate);
      await verifyUnknownContextLimit(app, evaluate, call);
      await verifyContextWindowAction(app, evaluate);
      await verifyFirstTurnPosition(app, evaluate, call);
      await verifyDeliveryRecovery(app, evaluate);
      await verifyMessagePriority(app, evaluate);
      await verifyLateReceipt(app, evaluate);
      await verifyParallelLateReceipts(app, evaluate);
      await verifyOutboxOrder(app, evaluate);
      await verifyOutboxWindows(app, evaluate, evaluateIn, call);
      await verifyOutboxSubmit(app, evaluate, call);
      await verifyLiveSend(app, evaluate, call);
      await verifyMailNavigation(app, evaluate);
      await verifyToolTranscript(app, evaluate, call);
      await verifyIdleTranscript(app, evaluate, call);
      await verifyCommandScroll(app, evaluate, call);
      await verifyLargeHistoryPreview(app, evaluate);
      await verifyHistoryRetry(app, evaluate);
      await verifyHistoryRefreshFrames(app, evaluate, call);
      await verifyChatFirstPage(app, evaluate);
      await verifyUnknownPr(app, evaluate);
      await verifyPoolWait(evaluate);
      await verifyResourceRefresh(app, evaluate);
      await verifyResourceSettings(app, evaluate, until);
      await verifyPreviousMessage(app, evaluate, call);
      await verifySkillNotice(evaluate);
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


async function verifyOutboxWindows(server, evaluate, evaluateIn, call) {
  const { body: { id } } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] });
  const { targetId } = await call('Target.createTarget', { url: 'about:blank', background: true });
  const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
  const second = evaluateIn(sessionId);
  const install = async (id, first) => {
    const { getState, openSession } = await import('/src/store.ts');
    const { deliver } = await import('/src/lib/outbox.ts');
    const original = window.fetch;
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    const tracker = window.outboxWindowsFixture = { sent: [], reads: [], release, original, deliver };
    window.fetch = async (input, init) => {
      const { pathname } = new URL(input, location.href);
      const route = '/api/sessions/' + id;
      const ack = clientMessageId => Response.json({ receipt: { id: 'fixture', state: 'queued', clientMessageId } });
      if (init?.method === 'POST' && pathname === route + '/messages') {
        const body = JSON.parse(init.body);
        tracker.sent.push(body);
        if (body.text === 'A1') { await hold; return ack('foreign'); }
        if (body.text === 'B1') return Response.json({ error: 'Synthetic rejection' }, { status: 403 });
        return ack(body.clientMessageId);
      }
      if (pathname.startsWith(route + '/delivery/') && tracker.sent[0]) {
        tracker.reads.push(pathname.split('/').at(-1));
        return ack(tracker.sent[0].clientMessageId);
      }
      return original(input, init);
    };
    if (first) openSession(id);
    return getState().conn;
  };
  const forChat = async id => (await import('/src/lib/outbox.ts')).getOutbox().filter(o => o.sessionId === id);
  const ready = async id => {
    const store = (await import('/src/store.ts')).getState();
    return store.loaded && store.conn === 'open' && store.sessions.some(o => o.id === id);
  };
  try {
    await call('Page.navigate', { url: server.srv.url }, sessionId);
    await until('two independent windows connected', () => second(ready, id).catch(() => false));
    await until('first window sees the chat', () => evaluate(ready, id));
    assert.equal(await evaluate(install, id, true), 'open');
    assert.equal(await second(install, id, false), 'open');
    await evaluate(id => {
      const f = window.outboxWindowsFixture;
      f.first = f.deliver(id, 'A1', 'queue');
      return f.deliver(id, 'A2', 'steer');
    }, id);
    await second(id => window.outboxWindowsFixture.deliver(id, 'B1', 'queue'), id);
    const firstIDs = (await evaluate(forChat, id)).map(o => o.id);
    const [b] = await second(forChat, id);
    assert.equal(b.text, 'B1');
    assert.equal(firstIDs.length, 2);
    await call('Page.reload', {}, sessionId);
    await until('second window restored all IDs without replay', async () => {
      const rows = await second(forChat, id).catch(() => []);
      return rows.length === 3 && rows.every(o => o.restored);
    });
    assert.deepEqual((await second(forChat, id)).map(o => o.id).sort(), [...firstIDs, b.id].sort());
    await second(async id => (await import('/src/lib/outbox.ts')).dismissOutgoing(id), b.id);
    await call('Page.bringToFront');
    await evaluate(async id => {
      const { getState, openScreen, subscribe } = await import('/src/store.ts');
      const { getOutbox } = await import('/src/lib/outbox.ts');
      openScreen('agents');
      const f = window.outboxWindowsFixture;
      f.disconnected = new Promise(resolve => {
        const unsubscribe = subscribe(() => {
          if (getState().conn !== 'closed') return;
          unsubscribe();
          f.release();
          void f.first.then(() => resolve({
            conn: getState().conn,
            deferred: getOutbox().find(o => o.sessionId === id && o.text === 'A2')?.localOnly,
            posts: f.sent.length,
          }));
        });
      });
    }, id);
    const objectGroup = 'outbox-reconnect';
    const prototype = await call('Runtime.evaluate', { expression: 'WebSocket.prototype', objectGroup });
    try {
      const { objects } = await call('Runtime.queryObjects', { prototypeObjectId: prototype.result.objectId, objectGroup });
      const { result } = await call('Runtime.callFunctionOn', { objectId: objects.objectId, returnByValue: true,
        functionDeclaration: `function() {
          const ws = this.find(socket => socket.readyState === WebSocket.OPEN && new URL(socket.url).pathname === '/ws');
          ws?.close();
          return !!ws;
        }` });
      assert.equal(result.value, true, 'connected Harness WebSocket was closed');
    } finally {
      await call('Runtime.releaseObjectGroup', { objectGroup });
    }
    assert.deepEqual(await evaluate(() => window.outboxWindowsFixture.disconnected), { conn: 'closed', deferred: true, posts: 1 });
    assert.deepEqual(await evaluate(() => window.outboxWindowsFixture.reads), [firstIDs[0]]);
    await until('hidden chat advanced after reconnect', () => evaluate(async () =>
      (await import('/src/store.ts')).getState().conn === 'open' && window.outboxWindowsFixture.sent.length === 2));
    const result = await evaluate(async () => {
      const { getState } = await import('/src/store.ts');
      return { screen: getState().view.screen, sent: window.outboxWindowsFixture.sent };
    });
    assert.equal(result.screen, 'agents');
    assert.deepEqual(result.sent.map(o => [o.text, o.deliveryMode, o.clientMessageId]), [
      ['A1', 'queue', firstIDs[0]], ['A2', 'steer', firstIDs[1]],
    ]);
    assert.deepEqual((await server.api('GET', '/api/sessions/' + id + '/messages')).body, []);
  } finally {
    await call('Target.closeTarget', { targetId });
    await evaluate(async id => {
      const f = window.outboxWindowsFixture;
      if (!f) return;
      f.release();
      await f.first;
      window.fetch = f.original;
      const { getOutbox, dismissOutgoing } = await import('/src/lib/outbox.ts');
      for (const o of getOutbox()) if (o.sessionId === id) dismissOutgoing(o.id);
    }, id);
  }
}

async function verifyOutboxSubmit(server, evaluate, call) {
  const { body: { id } } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] });
  const selector = '.tabpanel:not([hidden]) .composer';
  await until('outbox submit chat', () => evaluate(async id =>
    (await import('/src/store.ts')).getState().sessions.some(s => s.id === id), id));
  await evaluate(async id => {
    const { saveDraft } = await import('/src/lib/draft.ts');
    const { pasteTag, saveDraftPaste } = await import('/src/lib/pastedText.ts');
    const { closeSessionTab, getState, setDraft, setState, openSession } = await import('/src/store.ts');
    const { queueFollowups, sidebar, panel, sessions, view } = getState();
    const chat = sessions.find(c => c.id === id);
    const slot = saveDraftPaste(id, 'synthetic large paste');
    saveDraft('reply:' + id, { id: 'quoted-message', author: 'assistant', turn: 1, text: 'Quoted excerpt', excerpt: true });
    saveDraft('chat-attachments:' + id, [{ path: 'README.md', name: 'README.md', image: false }]);
    setDraft(id, 'Keep this draft ' + pasteTag(slot));
    setState(s => ({ queueFollowups: true, sidebar: false, panel: false,
      sessions: s.sessions.map(c => c.id === id ? { ...c, status: 'running' } : c) }));
    openSession(id);
    const original = window.fetch;
    const write = Storage.prototype.setItem;
    const posts = [];
    window.fetch = async (input, init) => {
      if (init?.method !== 'POST' || new URL(input, location.href).pathname !== '/api/sessions/' + id + '/messages') return original(input, init);
      const body = JSON.parse(init.body);
      posts.push(body);
      return Response.json({ receipt: { id: 'fixture', clientMessageId: body.clientMessageId, state: 'queued' } });
    };
    const fixture = window.outboxSubmitFixture = { posts, writes: 0, deny: true, restore() {
      window.fetch = original;
      Storage.prototype.setItem = write;
      closeSessionTab(id);
      setState(s => ({ queueFollowups, sidebar, panel, view, sessions: s.sessions.map(c => c.id === id ? chat : c) }));
    } };
    Storage.prototype.setItem = function(key, value) {
      if (key.startsWith('harness.outbox.entry.')) {
        fixture.writes++;
        if (fixture.deny) throw new DOMException('Synthetic quota failure', 'QuotaExceededError');
      }
      return write.call(this, key, value);
    };
  }, id);
  const send = async () => {
    await evaluate(sel => document.querySelector(sel + ' textarea').focus(), selector);
    for (const type of ['keyDown', 'keyUp']) {
      await call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 2 });
    }
  };
  const snapshot = () => evaluate(sel => {
    const el = document.querySelector(sel);
    const input = el?.querySelector('textarea');
    if (!input || input.getBoundingClientRect().width === 0) return null;
    return {
      text: input.value,
      quote: el.querySelector('.reply-excerpt')?.textContent,
      attachments: el.querySelector('.composer-atts')?.innerText,
      mode: el.querySelector('.composer-send')?.getAttribute('aria-label'),
      width: innerWidth,
      geometry: [el, input].map(node => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return [x, y, width, height].map(Math.round);
      }),
    };
  }, selector);
  try {
    for (const [index, width] of [390, 1280].entries()) {
      await call('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false });
      const before = await until('composer with quote and attachments at ' + width, async () => {
        const row = await snapshot();
        return row?.width === width && row.quote === 'Quoted excerpt' && row.attachments?.replace(/\s/g, '').includes('README.md') && row;
      }).catch(async error => { throw new Error(error.message + ' ' + JSON.stringify(await snapshot())); });
      assert.equal(before.mode, 'Поставить в очередь');
      await send();
      await until('attempted to persist the draft', () => evaluate(count => window.outboxSubmitFixture.writes === count, index + 1));
      const result = await evaluate(async id => {
        const { getState } = await import('/src/store.ts');
        return { posts: window.outboxSubmitFixture.posts, pastes: Object.keys(JSON.parse(localStorage.getItem('harness.pasted.' + id) || '{}')),
          mode: getState().queueFollowups };
      }, id);
      assert.equal(result.posts.length, 0);
      assert.deepEqual(result.pastes, ['1'], 'failed submit keeps the local paste payload');
      assert.equal(result.mode, true);
      await until('visible storage error', () => evaluate(() =>
        document.querySelector('.toast[data-tone="error"]')?.textContent.includes('Не удалось сохранить исходящее')));
      assert.deepEqual(await snapshot(), before, 'failed submit keeps the composer contents and layout');
    }
    await evaluate(() => { window.outboxSubmitFixture.deny = false; });
    await pause(120);
    assert.deepEqual(await evaluate(() => window.outboxSubmitFixture.posts), []);
    await send();
    const post = await until('explicit retry makes one POST', () => evaluate(() => window.outboxSubmitFixture.posts[0]));
    assert.match(post.text, /Keep this draft .*\[\[harness-paste:/);
    assert.match(post.text, /README\.md/);
    assert.equal(post.replyTo, 'quoted-message');
    assert.equal(post.replyQuote, 'Quoted excerpt');
    assert.equal(post.deliveryMode, 'steer');
    await until('accepted retry clears the draft', async () => (await snapshot())?.text === '');
    assert.equal(await evaluate(() => window.outboxSubmitFixture.posts.length), 1);
  } finally {
    await evaluate(async id => {
      window.outboxSubmitFixture.restore();
      const { getOutbox, dismissOutgoing } = await import('/src/lib/outbox.ts');
      for (const o of getOutbox()) if (o.sessionId === id) dismissOutgoing(o.id);
    }, id);
    await call('Emulation.clearDeviceMetricsOverride');
  }
}

async function verifyContextWindowAction(server, evaluate) {
  const { body: { id } } = await server.api('POST', '/api/sessions', {
    kind: 'chat', agent: 'mock', cwd: repos[0], model: 'DeepSeek-V4.1-Flash-1017',
  });
  const sessionPath = '/api/sessions/' + id;
  assert.equal((await server.api('POST', sessionPath + '/messages', { text: '#usage' })).status, 200);
  const completed = await until('mock turn with usage and no window', async () => {
    const { body } = await server.api('GET', '/api/state');
    const chat = body.sessions.find(c => c.id === id);
    return chat?.context?.tokens > 0 && chat.status === 'idle' && !chat.turnClosing && chat;
  });
  assert.equal(completed.cliModel, 'DeepSeek-V4.1-Flash-1017');
  assert.equal(completed.contextWindow, null);
  await until('browser sees completed turn', () => evaluate(async id => {
    const { getState } = await import('/src/store.ts');
    return getState().sessions.some(c => c.id === id && c.status === 'idle' && !c.turnClosing && c.context?.tokens > 0);
  }, id));
  await evaluate(async id => (await import('/src/store.ts')).openSession(id), id);
  await until('context ring for mock chat', () => evaluate(() =>
    !!document.querySelector('.tabpanel:not([hidden]) .ctx-ring')));

  try {
    await evaluate(async id => {
      const { getState, setState } = await import('/src/store.ts');
      const original = window.fetch;
      const chat = getState().sessions.find(c => c.id === id);
      const posts = [];
      const gets = [];
      let hangRead = true;
      const pendingResponse = new Promise(resolve => {
        window.contextWindowActionTest = { original, posts, gets, releasePending: () => resolve(new Response('{}', {
          status: 400, headers: { 'content-type': 'application/json' },
        })) };
      });
      window.fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        if (url.pathname === '/api/sessions/' + id + '/context') {
          gets.push(url.search);
          if (hangRead) {
            hangRead = false;
            return new Promise((_resolve, reject) => {
              init.signal.addEventListener('abort', () => {
                window.contextWindowActionTest.readAbort = init.signal.reason.name;
                reject(init.signal.reason);
              }, { once: true });
            });
          }
        }
        if (method === 'POST' && url.pathname === '/api/sessions/' + id + '/messages') {
          const message = JSON.parse(init.body);
          if (message.text === 'pending context fixture') return pendingResponse;
          posts.push(message);
        }
        return original(input, init);
      };
      // A second chat running the same profile should disable both CLI actions.
      setState(s => ({ sessions: [...s.sessions, { ...chat, id: 'context-fixture-busy', status: 'running' }] }));
      document.querySelector('.tabpanel:not([hidden]) .ctx-ring').click();
    }, id);

    await until('saved-context GET times out', () => evaluate(() =>
      document.querySelector('.ctx-pop:popover-open .ctx-analysis')?.textContent.includes('Не удалось прочитать')));
    const first = await evaluate(() => {
      const panel = document.querySelector('.ctx-pop:popover-open');
      const action = [...panel.querySelectorAll('button')].find(x => x.textContent.includes('Получить размер окна'));
      const hint = document.getElementById(action.getAttribute('aria-describedby')).textContent;
      action.click();
      [...panel.querySelectorAll('button')].find(x => x.textContent.includes('Повторить чтение')).click();
      const { posts, readAbort } = window.contextWindowActionTest;
      return { hint, disabled: action.disabled, posts: posts.length, readAbort, panelText: panel.textContent };
    });
    assert.match(first.hint, /Отправит \/context в этот чат/);
    assert.equal(first.disabled, true);
    assert.equal(first.readAbort, 'TimeoutError');
    assert.match(first.panelText, /CLI не передал данные о загрузке модели\. Команда \/context их не возвращает\./);
    assert.equal(first.posts, 0, 'opening the ring and reading saved details must never send a command');

    await until('busy profile explains disabled estimate refresh', () => evaluate(() => {
      const panel = document.querySelector('.ctx-pop:popover-open');
      const refresh = [...panel.querySelectorAll('button')].find(x => x.textContent.includes('Обновить оценку'));
      return refresh?.disabled && panel.textContent.includes('Профиль занят');
    }));
    assert.deepEqual(await evaluate(() => window.contextWindowActionTest.gets), ['?detail=1', '?detail=1']);

    await evaluate(async id => {
      const { setState } = await import('/src/store.ts');
      setState(s => ({ sessions: s.sessions.filter(c => c.id !== 'context-fixture-busy').map(c => c.id === id ? {
        ...c, contextWindow: { model: c.cliModel, limit: 200000, source: 'catalogue', precision: 'exact', stale: true },
      } : c) }));
    }, id);
    await until('window action ready before the delivery race', () => evaluate(() =>
      [...document.querySelectorAll('.ctx-pop:popover-open button')].some(x => !x.disabled && x.textContent.includes('Получить размер окна'))));
    const pending = await evaluate(async id => {
      const { deliver, getOutbox } = await import('/src/lib/outbox.ts');
      const fixture = window.contextWindowActionTest;
      const { getState, setState } = await import('/src/store.ts');
      const action = [...document.querySelectorAll('.ctx-pop:popover-open button')].find(x => x.textContent.includes('Получить размер окна'));
      const original = getState().sessions.find(c => c.id === id);
      setState(s => ({ sessions: s.sessions.map(c => c.id === id ? { ...c, model: 'GLM-5.3-Flash' } : c) }));
      action.click();
      setState(s => ({ sessions: s.sessions.map(c => c.id === id ? original : c) }));
      fixture.delivered = deliver(id, 'pending context fixture', 'queue');
      action.click();
      return fixture.pendingId = getOutbox().find(o => o.sessionId === id && o.text === 'pending context fixture').id;
    }, id);
    await until('pending delivery disables the window action', () => evaluate(() => {
      const panel = document.querySelector('.ctx-pop:popover-open');
      const action = [...panel.querySelectorAll('button')].find(x => x.textContent.includes('Получить размер окна'));
      return action?.disabled && panel.textContent.includes('Дождитесь подтверждения сообщения');
    }));
    await evaluate(async pending => {
      const fixture = window.contextWindowActionTest;
      const { getOutbox } = await import('/src/lib/outbox.ts');
      const outbox = getOutbox();
      if (outbox.some(o => o.id !== pending && o.sessionId === outbox.find(p => p.id === pending)?.sessionId && o.text === '/context')) {
        throw new Error('click queued /context before React committed the pending delivery');
      }
      fixture.releasePending();
      await fixture.delivered;
      (await import('/src/lib/outbox.ts')).dismissOutgoing(pending);
    }, pending);
    await until('stale window offers the same action', () => evaluate(() => {
      const panel = document.querySelector('.ctx-pop:popover-open');
      return panel?.textContent.includes('Размер окна устарел') &&
        [...panel.querySelectorAll('button')].some(x => !x.disabled && x.textContent.includes('Получить размер окна'));
    }));
    await evaluate(() => {
      const panel = document.querySelector('.ctx-pop:popover-open');
      const action = [...panel.querySelectorAll('button')].find(x => x.textContent.includes('Получить размер окна'));
      action.click();
      action.click();
    });

    await until('native command populated the ring', () => evaluate(async id => {
      const { getState } = await import('/src/store.ts');
      const chat = getState().sessions.find(c => c.id === id);
      const panel = document.querySelector('.ctx-pop:popover-open');
      return chat?.status === 'idle' && !chat.turnClosing && chat.contextWindow?.limit === 262100 &&
        !!document.querySelector('.tabpanel:not([hidden]) .ctx-ring .ctx-fill') &&
        !panel?.textContent.includes('Получить размер окна');
    }, id));
    const { posts, gets } = await evaluate(() => ({ posts: window.contextWindowActionTest.posts, gets: window.contextWindowActionTest.gets }));
    assert.equal(posts.length, 1, 'a repeated click must not send a second command');
    assert.equal(posts[0].text, '/context');
    assert.equal(posts[0].deliveryMode, 'queue');
    assert.ok(posts[0].clientMessageId);
    assert.ok(gets.every(query => query === '?detail=1'), 'cache reads must not start a helper');
    const messages = (await server.api('GET', sessionPath + '/messages')).body;
    assert.equal(messages.filter(m => m.kind === 'user' && m.text === '/context').length, 1);
    const chat = (await server.api('GET', '/api/state')).body.sessions.find(c => c.id === id);
    assert.equal(chat.agent, completed.agent);
    assert.equal(chat.model, completed.model);
    assert.equal(chat.cliModel, completed.cliModel);
  } finally {
    await evaluate(async () => {
      const fixture = window.contextWindowActionTest;
      if (fixture) {
        fixture.releasePending();
        await fixture.delivered;
        if (fixture.pendingId) (await import('/src/lib/outbox.ts')).dismissOutgoing(fixture.pendingId);
        window.fetch = fixture.original;
      }
      delete window.contextWindowActionTest;
      const { setState } = await import('/src/store.ts');
      setState(s => ({ sessions: s.sessions.filter(c => c.id !== 'context-fixture-busy') }));
      document.querySelector('.ctx-pop:popover-open button[aria-label="Закрыть сведения о контексте"]')?.click();
    });
  }
}

async function verifyUnknownContextLimit(server, evaluate, call) {
  const { body: { id } } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] });
  await until('context test chat', () => evaluate(async id =>
    (await import('/src/store.ts')).getState().sessions.some(s => s.id === id), id));
  await evaluate(async id => (await import('/src/store.ts')).openSession(id), id);
  await until('context indicator', () => evaluate(() => !!document.querySelector('.tabpanel:not([hidden]) .ctx-ring')));
  const result = await evaluate(async id => {
    const { getState, setState } = await import('/src/store.ts');
    const before = getState();
    const agent = before.agents.find(a => a.id === 'mock');
    const chat = before.sessions.find(s => s.id === id);
    const observations = {};
    const model = 'fixture-selected';
    const tick = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    try {
      for (const test of ['missing', 'known', 'configured', 'legacy', 'fallback', 'zero', 'estimated', 'stale', 'other', 'absent', 'busy', 'expired']) {
        const now = Date.now();
        const limit = test === 'configured' ? { model, limit: 262144, source: 'configured', precision: 'exact' }
          : ['known', 'stale'].includes(test)
          ? { model, limit: 200000, source: 'catalogue', precision: 'exact', stale: test === 'stale' } : null;
        const load = ['busy', 'expired'].includes(test)
          ? { level: 'high', at: now - 120000, expiresAt: test === 'expired' ? now - 1 : now + 150000, source: 'catalogue' } : null;
        setState(s => ({
          settings: { ...before.settings, agents: { ...before.settings.agents, mock: {
            ...before.settings.agents.mock, contextFallbackTokens: test === 'fallback' ? 262144 : null,
          } } },
          agents: s.agents.map(a => a.id === 'mock' ? { ...a, models: [{ id: model, available: true, contextWindow: limit, load }] } : a),
          sessions: s.sessions.map(c => c.id !== id ? c : { ...c, status: 'idle', turnCount: 1, model, cliModel: model,
            context: test === 'absent' ? null : { model: test === 'other' ? 'earlier' : model, tokens: test === 'zero' ? 0 : 154862, at: now, turn: 1 },
            contextWindow: limit, contextLimit: ['other', 'legacy'].includes(test) ? 262144 : null, contextMatchesWindow: test !== 'other',
            contextGauge: test === 'estimated' ? { used: 4000, estimated: true, percent: null, level: 'unknown' } : null }),
        }));
        await tick();
        const button = document.querySelector('.tabpanel:not([hidden]) .ctx-ring');
        button.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }));
        await tick();
        if (!button.parentElement.querySelector('.ctx-preview .ctx-head') || button.getAttribute('aria-expanded') === 'true' ||
            !button.hasAttribute('data-tip-off') || button.hasAttribute('title')) {
          throw new Error('Hover must show only the styled context preview');
        }
        button.click();
        await tick();
        const panel = document.querySelector('.ctx-pop:popover-open');
        if (!panel || button.parentElement.querySelector('.ctx-preview')) throw new Error('Click must replace the preview with context details');
        const track = button.querySelector('svg .ctx-track');
        observations[test] = {
          text: button.innerText.replace(/\s+/gu, ''),
          ring: !!track && track.getBoundingClientRect().width > 0,
          dashed: !!track && getComputedStyle(track).strokeDasharray !== 'none',
          width: button.getBoundingClientRect().width,
          hint: button.getAttribute('aria-label'),
          fill: !!button.querySelector('.ctx-fill'),
          fraction: button.querySelector('.ctx-fill') ? 1 - Number(button.querySelector('.ctx-fill').getAttribute('stroke-dashoffset')) /
            Number(button.querySelector('.ctx-fill').getAttribute('stroke-dasharray')) : null,
          details: panel.innerText,
          fits: button.scrollWidth <= button.clientWidth + 1,
        };
        panel.querySelector('button[aria-label="Закрыть сведения о контексте"]').click();
        await tick();
      }
    } finally {
      setState(s => ({ settings: before.settings, agents: s.agents.map(a => a.id === 'mock' ? agent : a), sessions: s.sessions.map(c => c.id === id ? chat : c) }));
    }
    return observations;
  }, id);
  assert.ok(result.missing.ring, 'keep the ring when usage is known but the window size is missing');
  assert.match(result.missing.hint, /размер окна неизвестен/i);
  assert.match(result.missing.details, /154\s*862 токенов/);
  assert.match(result.missing.details, /не передал данные о загрузке/i);
  assert.match(result.zero.details, /0 токенов/);
  assert.match(result.estimated.hint, /оценка.*4\s*000 токенов/i);
  assert.equal(result.known.fill, true);
  assert.match(result.known.hint, /77,4%/);
  assert.match(result.fallback.hint, /≈59,1%.*предварительный/);
  assert.match(result.stale.details, /154\s*862 токенов/);
  assert.match(result.stale.hint, /устарел/);
  assert.equal(result.other.text, '');
  assert.equal(result.absent.text, '');
  assert.match(result.busy.details, /высокая/i);
  assert.match(result.expired.details, /устарели/i);
  const controls = await evaluate(async id => {
    const { getState, setState, setDraft } = await import('/src/store.ts');
    const saved = getState();
    const chat = saved.sessions.find(s => s.id === id);
    const tick = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const find = css => document.querySelector('.tabpanel:not([hidden]) ' + css);
    const priorDraft = saved.drafts[id] || '';
    const values = {};
    try {
      setDraft(id, 'Мой черновик');
      const step = (key, name, status, output) => ({ id: key, sessionId: id, turn: 2, at: Date.now(), kind: 'tool', text: name,
        tool: { id: key, name, status, output, input: {} } });
      setState(s => ({ sessions: s.sessions.map(c => c.id === id ? { ...c, turnCount: 2, status: 'idle',
        incompleteTurn: 2, incompleteReason: 'tool_error' } : c),
        messages: { ...s.messages, [id]: [step('stopped', 'mcp__harness__check_in', 'error', 'Сбой связи'),
          step('other', 'mcp__harness__plan_status', 'error', 'Другая ошибка'), step('ok', 'run_shell_command', 'ok', 'OK'),
          { id: 'notice', sessionId: id, turn: 2, at: Date.now(), kind: 'system', systemInfo: 'tool-stop',
            stoppedToolMessageId: 'stopped', text: 'Агент остановился после ошибки инструмента. Нет итогового ответа.' }] } }));
      await tick();
      values.status = find('.chat-head-state')?.textContent;
      const notice = '[data-mid="notice"] .msg-warn';
      const details = find(notice + ' details');
      values.closed = details && !details.open && details.querySelector('summary').textContent.trim() === 'Подробнее' &&
        !find(notice).innerText.includes('Сбой связи') && !find('.chat-alert');
      setState(s => ({ sessions: s.sessions.map(c => c.id === id ? { ...chat, turnCount: 3, status: 'idle' } : c),
        messages: { ...s.messages, [id]: [...s.messages[id],
          { id: 'next', sessionId: id, turn: 3, at: Date.now(), kind: 'user', text: 'Продолжай' },
          { id: 'shell-summary', sessionId: id, turn: 3, at: Date.now(), kind: 'assistant',
            text: 'Background shell "compile" failed. Первая попытка. Background shell "compile && report || recover" completed. Последний ответ.' }] } }));
      await tick();
      values.history = !!find(notice) && !!find('[data-mid="next"]') && !find('.chat-alert');
      const summary = find('[data-mid="shell-summary"] .shell-notices');
      values.unconfirmed = !!summary && summary.textContent.includes('Итог не подтверждён') && !summary.querySelector('.shell-result.completed');
      values.historyAfterReply = summary?.previousElementSibling?.textContent.includes('Последний ответ.') &&
        summary.textContent.includes('История') && summary.querySelector('.shell-result.failed') != null;
      if (!values.unconfirmed) values.summary = find('.chat-scroll')?.innerText.slice(-450);
      details?.querySelector('summary').click();
      await tick();
      values.cause = details?.querySelector('pre')?.innerText;
      details?.querySelector('summary').click();
      values.preserved = !details?.open && getState().drafts[id] === 'Мой черновик' && !find('.chat-alert button.link-btn');
      setDraft(id, priorDraft);
      const command = 'mvn -o clean verify > .mvn-verify.log 2>&1';
      const change = canStop => setState(s => ({ sessions: s.sessions.map(c => c.id === id ? { ...chat, bgShells: ['bg-check'] } : c),
        messages: { ...s.messages, [id]: [{ id: 'bg-check', sessionId: id, turn: 1, at: Date.now(), kind: 'tool', text: 'run_shell_command',
          tool: { id: 'cmd', name: 'run_shell_command', status: 'ok', input: { command, is_background: true },
            bgShell: { command, state: 'running', verifiedAt: Date.now(), startedAt: Date.now(), canStop,
              buildProgress: canStop ? { lines: ['Running sample.Test'], updatedAt: Date.now() - 15000, reports: 1, tests: 8,
                failed: 0, errors: 0, skipped: 0, partial: false } : undefined,
              stopReason: canStop ? undefined : 'Не подтверждён процесс' } } }] } }));
      change(false);
      await tick();
      find('.chat-activity-toggle')?.click();
      await tick();
      const lock = document.querySelector('.chat-stop-reason summary');
      values.compact = !!lock?.querySelector('svg') && !lock.textContent.trim() && lock.offsetWidth <= 36;
      lock?.click();
      await tick();
      const line = lock?.closest('.chat-activity-row');
      values.redirect = line?.innerText.includes('Вывод перенаправлен в .mvn-verify.log');
      const reason = document.querySelector('.chat-stop-reason small');
      values.reason = reason?.getBoundingClientRect().height > 0 && reason.innerText.includes('Не подтверждён процесс') &&
        line.scrollWidth <= line.clientWidth + 1;
      change(true);
      await tick();
      values.stop = !!document.querySelector('.chat-activity-row [aria-label="Остановить фоновую команду"]') &&
        !document.querySelector('.chat-stop-reason');
      values.count = find('.chat-activity-toggle')?.innerText.includes('8 тестов');
      document.querySelector('.chat-activity-row .chat-activity-entry')?.click();
      await tick();
      const progress = document.querySelector('.chat-activity-pop .build-log')?.innerText || '';
      values.progress = progress.includes('8 тестов') && progress.includes('Running sample.Test') &&
        progress.includes('Вывод обновлён') && progress.includes('Процесс подтверждён');
      find('.chat-activity-toggle')?.click();
    } finally {
      setDraft(id, priorDraft);
      setState(s => ({ sessions: s.sessions.map(c => c.id === id ? chat : c), messages: { ...s.messages, [id]: saved.messages[id] || [] } }));
    }
    return values;
  }, id);
  assert.equal(controls.status, 'Нет итогового ответа');
  assert.ok(controls.unconfirmed, JSON.stringify(controls));
  assert.ok(controls.historyAfterReply, JSON.stringify(controls));
  assert.ok(controls.redirect && controls.count && controls.progress, JSON.stringify(controls));
  assert.ok(controls.closed && controls.history, JSON.stringify(controls));
  assert.equal(controls.cause, 'check_in\nСбой связи');
  assert.ok(controls.preserved && controls.compact && controls.reason && controls.stop, JSON.stringify(controls));
  assert.equal((await server.api('GET', '/api/sessions/' + id + '/messages')).body.length, 0, 'draft does not submit a request');
  await evaluate(async id => {
    const { getState, setState } = await import('/src/store.ts');
    const agents = getState().agents;
    const original = window.fetch;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    window.__pendingCommands = { seen: 0, release: () => { release(); window.fetch = original; setState({ agents }); } };
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (url.pathname.endsWith('/workflow-tools') && url.searchParams.get('sessionId') === id) {
        window.__pendingCommands.seen++;
        await gate;
      }
      return original.call(window, input, init);
    };
    setState({ agents: agents.map(a => a.id === 'mock' ? { ...a, contextCommand: '/context', compressCommand: '/compress', tasksCommand: '/tasks' } : a) });
    document.querySelector('.tabpanel:not([hidden]) .composer-input').focus();
  }, id);
  try {
    await call('Input.insertText', { text: '/co' });
    await until('immediate commands while the catalogue is blocked', () => evaluate(() =>
      window.__pendingCommands.seen && document.querySelector('.suggest-tools [aria-busy="true"]')?.innerText.includes('/context')));
    assert.equal(await evaluate(() => window.__pendingCommands.seen), 1);
    assert.ok(await evaluate(() => document.querySelector('.suggest-tools').innerText.includes('/compress')));
    await evaluate(() => document.querySelector('.tabpanel:not([hidden]) .composer-input').select());
    await call('Input.insertText', { text: '/task' });
    await until('immediate tasks lookup', () => evaluate(() => document.querySelector('.suggest-tools')?.innerText.includes('/tasks')));
    assert.equal(await evaluate(() => window.__pendingCommands.seen), 1, 'typing filters in place');
  } finally {
    await evaluate(async id => {
      window.__pendingCommands.release();
      (await import('/src/store.ts')).setDraft(id, '');
    }, id);
  }
  for (const [name, sample] of Object.entries(result)) {
    assert.ok(sample.fits, name);
    assert.ok(sample.ring, name);
    assert.equal(sample.text, '', name);
    assert.equal(sample.width, result.known.width, name);
    const known = ['known', 'configured', 'legacy', 'fallback'].includes(name);
    assert.equal(sample.dashed, !known, name);
    if (known) {
      assert.ok(Math.abs(sample.fraction - 154862 / (name === 'known' ? 200000 : 262144)) < 0.00001, name);
    } else {
      assert.equal(sample.fill, false);
      assert.doesNotMatch(sample.hint, /%/);
    }
  }
}

async function verifyModelChange(server, evaluate) {
  const { body: { id } } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] });
  await until('model fixture', () => evaluate(async id =>
    (await import('/src/store.ts')).getState().sessions.some(s => s.id === id), id));
  await evaluate(async id => {
    const store = await import('/src/store.ts');
    store.openSession(id);
    store.setState(s => ({ sessions: s.sessions.map(row => row.id !== id ? row : {
      ...row, model: 'mock-alpha', cliModel: 'mock-alpha', cliModelTurn: 1, turnCount: 1,
    }) }));
  }, id);
  const selector = '.tabpanel:not([hidden]) .composer .model-chip';
  await until('previous model visible', () => evaluate(s => document.querySelector(s)?.textContent.includes('alpha'), selector));
  const result = await evaluate(async (id, sel) => {
    const { getState, setState } = await import('/src/store.ts');
    // The full suite has already refreshed the mock catalogue. Its original
    // placeholder choices are retired, so provide this test's two live IDs.
    const previous = getState().agents;
    setState({ agents: previous.map(a => a.id !== 'mock' ? a : { ...a, models: [
      { id: 'mock-alpha', available: true }, { id: 'mock-beta', available: true },
    ] }) });
    const original = window.fetch;
    const events = [];
    let release;
    const waitForSave = new Promise(resolve => { release = resolve; });
    const chip = () => document.querySelector(sel);
    const tick = () => new Promise(resolve => setTimeout(resolve, 55));
    window.fetch = async (input, init) => {
      if (new URL(input, location.href).pathname === '/api/sessions/' + id && init?.method === 'PATCH') {
        const { model } = JSON.parse(init.body);
        events.push(model);
        await waitForSave;
        return Response.json({ ...getState().sessions.find(s => s.id === id), model });
      }
      return original(input, init);
    };
    try {
      chip().click();
      const option = () => [...document.querySelectorAll('.model-picker [role=option]')].find(o =>
        o.getAttribute('aria-disabled') !== 'true' && o.querySelector('.model-name')?.textContent === 'mock-beta');
      for (let n = 0; n < 35 && !option(); n++) await tick();
      if (!option()) throw new Error('test model is missing from picker');
      option().click();
      await tick();
      const pending = chip().textContent;
      release();
      for (let n = 0; n < 40 && getState().sessions.find(s => s.id === id)?.model !== 'mock-beta'; n++) await tick();
      await tick();
      return { pending, saved: chip().textContent, detail: chip().getAttribute('aria-description'), events };
    } finally { release(); window.fetch = original; setState({ agents: previous }); }
  }, id, selector);
  assert.deepEqual(result.events, ['mock-beta']);
  assert.match(result.pending, /beta/i, 'the selection is visible even before the settings acknowledgement');
  assert.match(result.saved, /beta/i, 'the last CLI model cannot mask an idle selection');
  assert.match(result.detail, /mock-alpha/);
  const states = await evaluate(async (id, sel) => {
    const { getState, setState } = await import('/src/store.ts');
    const before = getState().sessions.find(s => s.id === id);
    const existing = getState().messages[id] ?? [];
    const primary = 'Example-V4-Flash-1214';
    const reserve = 'Reserve-5.3-Flash';
    const update = async (patch, messages = existing) => {
      setState(s => ({ sessions: s.sessions.map(row => row.id === id ? { ...before, ...patch } : row),
        messages: { ...s.messages, [id]: messages } }));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const el = document.querySelector(sel);
      return { label: el.innerText, description: el.getAttribute('aria-description'),
        warning: document.querySelector('.tabpanel:not([hidden]) .chat .msg-warn')?.innerText };
    };
    const idle = await update({ model: primary });
    const changing = await update({ status: 'running', model: primary, modelSelection: { requested: 'mock-alpha' } });
    const fallback = await update({ status: 'running', model: primary, cliModel: reserve,
      modelSelection: { grade: 'default', requested: primary, chosen: reserve, primary } }, [{
      id: 'm-reserve', sessionId: id, at: Date.now(), kind: 'system', turn: 1,
      text: '⚠ Выбрана резервная модель «' + reserve + '» вместо «' + primary + '». Провайдер не нашёл модель (404).',
    }]);
    const user = { id: 'm-held', sessionId: id, at: Date.now(), kind: 'user', turn: 1, text: 'Проверь модель', queueId: 'q-held' };
    const error = { id: 'm-pick', sessionId: id, at: Date.now(), kind: 'error', turn: 1, action: 'pick-model', text: 'Выберите модель' };
    const controls = () => [...document.querySelectorAll('.tabpanel:not([hidden]) .msg-error button')].map(b => b.textContent);
    await update({ status: 'error', queued: 1, queue: [{ id: user.queueId, from: 'user', text: user.text, at: user.at }] }, [user, error]);
    const held = controls();
    await update({ status: 'error', queued: 0, queue: [] }, [user, error]);
    const failed = controls();
    await update({});
    return { idle, changing, fallback, held, failed };
  }, id, selector);
  assert.match(states.idle.label, /1214/);
  assert.match(states.changing.label, /Далее.*1214/);
  assert.match(states.changing.description, /Сейчас.*mock-alpha/);
  assert.match(states.fallback.label, /Reserve/);
  assert.match(states.fallback.warning, /резервная модель.*Reserve.*1214.*404/);
  assert.deepEqual(states.held, ['Выбрать другую модель']);
  assert.deepEqual(states.failed, ['Выбрать другую модель', 'Повторить']);
}

async function verifyPreviousMessage(server, evaluate, call) {
  const { body: { id } } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] });
  const expected = 'Сверка контракта, сохранённая до обновления';
  await evaluate((id, text) => {
    const now = new Date();
    now.setHours(13, 28, 0, 0);
    const msg = { id: 'old-receipt-test', sessionId: id, createdAt: +now, deliveryMode: 'steer', text };
    const withdrawn = { ...msg, id: 'old-withdrawn-test', skipped: true, text: 'Previously withdrawn draft' };
    localStorage.setItem('harness.outbox', JSON.stringify([...JSON.parse(localStorage.getItem('harness.outbox') || '[]'), msg, withdrawn]));
  }, id, expected);
  await call('Page.reload');
  await until('restored state before inspecting a prior message', () => evaluate(async id => {
    const state = (await import('/src/store.ts')).getState();
    return state.loaded && state.conn === 'open' && state.sessions.some(s => s.id === id);
  }, id).catch(() => false));
  const result = await evaluate(async (id, expected) => {
    const store = await import('/src/store.ts');
    const original = window.fetch;
    const base = '/api/sessions/' + id;
    const counters = { posts: 0, pages: 0, receipts: 0, bounded: true };
    window.fetch = async (input, init) => {
      const url = new URL(input, location.href);
      if (url.pathname === base + '/messages' && init?.method === 'POST') {
        counters.posts++;
        throw new TypeError('the old request must not be sent');
      }
      if (url.pathname === base + '/delivery/old-receipt-test') counters.receipts++;
      if (url.pathname === base + '/messages' && url.searchParams.get('view') === 'page') {
        counters.pages++;
        counters.bounded &&= !!init?.signal;
        if (counters.pages === 1) throw new TypeError('transcript connection interrupted');
      }
      return original(input, init);
    };
    try {
      store.openSession(id);
      const current = () => document.querySelector('.tabpanel:not([hidden]) .chat');
      const started = performance.now();
      while (performance.now() - started < 5500) {
        const status = current()?.querySelector('.msg-out-state');
        if (status?.innerText.includes('не подтверждён') && store.getState().messages[id]) break;
        await new Promise(resolve => setTimeout(resolve, 55));
      }
      const chat = current();
      const saved = (await import('/src/lib/outbox.ts')).getOutbox();
      return { ...counters, loaded: !!store.getState().messages[id], old: chat?.querySelector('.msg-out-state')?.innerText,
        keptWithdrawal: saved.some(o => o.id === 'old-withdrawn-test') || chat?.innerText.includes('Previously withdrawn draft'),
        text: chat?.innerText.includes(expected), loadError: chat?.innerText.includes('Не удалось загрузить историю') };
    } finally { window.fetch = original; (await import('/src/lib/outbox.ts')).dismissOutgoing('old-receipt-test'); }
  }, id, expected);
  assert.ok(result.loaded && !result.loadError && result.bounded && result.pages === 2, JSON.stringify(result));
  assert.ok(result.text && result.receipts > 0 && result.old.includes('13:28'), JSON.stringify(result));
  assert.equal(result.posts, 0);
  assert.equal(result.keptWithdrawal, false, 'withdrawn local drafts from earlier builds are removed on reload');
}

async function verifyFirstTurnPosition(server, evaluate, call) {
  const { body: { id } } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] });
  await call('Emulation.setDeviceMetricsOverride', { width: 1366, height: 900, deviceScaleFactor: 1, mobile: false });
  await until('first turn session', () => evaluate(async id =>
    (await import('/src/store.ts')).getState().sessions.some(s => s.id === id), id));
  await evaluate(async id => (await import('/src/store.ts')).openSession(id), id);
  await until('empty transcript ready', () => evaluate(async id =>
    !!(await import('/src/store.ts')).getState().messages[id], id));
  const positions = await evaluate(async id => {
    const store = await import('/src/store.ts');
    const { deliver, dismissOutgoing } = await import('/src/lib/outbox.ts');
    const at = Date.now();
    const q = { id: 'queued', from: 'user', text: 'Проверь схему', at, clientMessageId: 'draft-first', deliveryMode: 'steer' };
    const first = { ...q, sessionId: id, queueId: q.id, id: 'first', kind: 'user', turn: 1 };
    const response = { sessionId: id, turn: 1, at, kind: 'assistant', id: 'answer', text: 'Проверяю.' };
    const edit = { ...response, kind: 'tool', id: 'edit', text: '', tool: {
      id: 'edit', name: 'edit', status: 'ok', input: { file_path: 'schema.yml', old_string: 'old', new_string: 'new' },
    } };
    const find = sel => document.querySelector('.tabpanel:not([hidden]) .chat ' + sel);
    const sample = async (rows, patch) => {
      store.setState(s => ({ sessions: s.sessions.map(chat => chat.id === id ? { ...chat, ...patch } : chat),
        messages: { ...s.messages, [id]: rows } }));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const el = find('.chat-scroll');
      const bubble = find('.chat-scroll .msg-user');
      return { top: bubble ? Math.round(bubble.getBoundingClientRect().top - el.getBoundingClientRect().top) : null,
        starters: !!find('.chat-starters'), replayAnimation: !!bubble?.closest('[data-enter]'),
        changes: !!find('.latest-turn-files .turn-files-head'), overflow: el.scrollHeight - el.clientHeight };
    };
    const original = window.fetch;
    let release;
    const ack = new Promise(resolve => { release = resolve; });
    window.fetch = async (input, init) => {
      if (new URL(input, location.href).pathname === '/api/sessions/' + id + '/messages' && init?.method === 'POST') {
        first.clientMessageId = q.clientMessageId = JSON.parse(init.body).clientMessageId;
        await ack;
        return Response.json({ receipt: { clientMessageId: q.clientMessageId, state: 'queued' } });
      }
      return original(input, init);
    };
    const sent = deliver(id, q.text, 'steer');
    try {
      const local = await sample([], {});
      release();
      await sent;
      const activeFiles = async () => {
        const measured = await sample([first, response, edit], { status: 'running', turnCount: 1 })
        if (!find('.chat-bottom .latest-turn-files .turn-files-head') || find('.chat-scroll .latest-turn-files') ||
            find('.chat-bottom .latest-turn-files .turn-files-scope')) {
          throw new Error('one complete live summary belongs above the activity line')
        }
        return measured
      }
      return [local,
        await sample([], { queue: [q], queued: 1, status: 'idle', executionQueued: true }),
        await sample([first], { queue: [], queued: 0, status: 'running', turnCount: 1, executionQueued: false }),
        await sample([first, response], {}),
        await activeFiles(),
        await sample([first, response, edit], { status: 'idle' }),
        await sample([first, response, edit, { ...first, id: 'second', turn: 2, clientMessageId: 'next' }], { turnCount: 2 }),
      ];
    } finally { release(); await sent; window.fetch = original; dismissOutgoing(q.clientMessageId); }
  }, id);
  assert.ok(positions[4].changes && positions[5].changes && !positions[6].changes, JSON.stringify(positions));
  assert.ok(positions.every(p => !p.starters && !p.replayAnimation), JSON.stringify(positions));
  assert.ok(positions.every(p => p.top !== null && p.overflow === 0 && Math.abs(p.top - positions[0].top) <= 1),
    'the first message must stay in place from ACP wait through first file summary and follow-up: ' + JSON.stringify(positions));
  await call('Emulation.clearDeviceMetricsOverride');
}

async function verifyChatFirstPage(server, evaluate) {
  const { body: { id } } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] });
  const rows = Array.from({ length: 1901 }, (_, i) => ({
    id: 'm-' + i, sessionId: id, at: Date.now() - 15000 + i, turn: 1,
    ...(i === 0 ? { kind: 'user', text: 'Start here', from: 'user' }
      : i === 1900 ? { kind: 'assistant', text: 'Newest answer' }
        : { kind: 'tool', text: '', tool: { id: 'tool-' + i, name: 'run_shell_command', input: { command: 'list' }, output: 'ok', status: 'ok' } }),
  }));
  await fs.writeFile(path.join(server.dataDir, 'transcripts', id + '.json'), JSON.stringify(rows));
  await until('chat ready for first page', () => evaluate(async id =>
    (await import('/src/store.ts')).getState().sessions.some(s => s.id === id), id));
  const result = await evaluate(async id => {
    const { api } = await import('/src/api.ts');
    const { openSession } = await import('/src/store.ts');
    const { loadMessages } = await import('/src/ws.ts');
    const original = window.fetch;
    const chat = () => document.querySelector('.tabpanel:not([hidden]) .chat');
    const visible = () => chat()?.innerText.includes('Newest answer');
    const button = () => chat()?.querySelector('button.chat-older');
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const wait = async fn => {
      for (let i = 0; i < 160 && !fn(); i++) await delay(25);
      if (!fn()) throw new Error('test chat did not settle, reads: ' + pages.join());
    };
    let release, pending = 0;
    const blocked = new Promise(resolve => { release = resolve; });
    const pages = [];
    window.fetch = async (input, init) => {
      const url = new URL(input, location.href);
      if (url.pathname.startsWith('/api/slow-prefetch/')) {
        pending++;
        await blocked;
        return Response.json({});
      }
      if (url.pathname === '/api/sessions/' + id + '/messages' && url.searchParams.get('view') === 'page') {
        pages.push(url.searchParams.get('before') || 'tail');
      }
      return original(input, init);
    };
    const calls = Array.from({length: 6}, (_, i) => api('GET', '/slow-prefetch/' + i));
    try {
      await wait(() => pending === 4);
      const queuedTail = loadMessages(id);
      openSession(id);
      await wait(() => pages.includes('tail'));
      const during = pending === 4;
      release();
      await Promise.all([...calls, queuedTail]);
      await wait(() => visible() && button() && !button().disabled);
      await delay(800);
      const eager = pages.length;
      await wait(() => button() && !button().disabled);
      button().click();
      await wait(() => pages.length > eager && button() && !button().disabled);
      return {during, eager, pages, visible: visible()};
    } finally { release(); window.fetch = original; }
  }, id);
  console.log('first page probe', JSON.stringify(result));
  assert.ok(result.during, 'a visible chat must start before background requests finish');
  assert.ok(result.eager <= 3, 'a collapsed group should not download 18 pages on opening');
  assert.ok(result.visible && result.pages.length > result.eager, 'manual navigation remains available');
  assert.equal(new Set(result.pages).size, result.pages.length, 'no repeated pages');
}

async function verifyHistoryRetry(server, evaluate) {
  const { body: { id } } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] });
  const { body: { id: other } } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] });
  const rows = Array.from({ length: 111 }, (_, i) => ({
    id: 'm-' + i, sessionId: id, at: Date.now() - 15000 + i, turn: 1,
    ...(i === 0 ? { kind: 'user', text: 'Oldest question', from: 'user' }
      : i === 110 ? { kind: 'assistant', text: 'Visible reply' }
        : { kind: 'tool', text: '', tool: { id: 'tool-' + i, name: 'read_file', input: { file_path: 'file.txt' }, output: 'ok', status: 'ok' } }),
  }));
  await fs.writeFile(path.join(server.dataDir, 'transcripts', id + '.json'), JSON.stringify(rows));
  await until('history retry fixtures visible', () => evaluate(async (id, other) => {
    const { getState } = await import('/src/store.ts');
    return [id, other].every(key => getState().sessions.some(s => s.id === key));
  }, id, other));
  const result = await evaluate(async (id, other) => {
    const { openSession } = await import('/src/store.ts');
    const original = window.fetch;
    const chat = () => document.querySelector('.tabpanel:not([hidden]) .chat');
    const text = () => chat()?.innerText || '';
    const button = () => chat()?.querySelector('button.chat-older');
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const wait = async fn => {
      for (let i=0; i<120 && !fn(); i++) await delay(30);
      if (!fn()) throw new Error('test history did not settle after ' + reads + ' earlier-page requests');
    };
    let reads = 0, allow = false, posts = 0;
    let obsoleteReads = 0, obsoleteSignal;
    let releaseObsolete;
    const obsolete = new Promise(resolve => { releaseObsolete = resolve; });
    window.fetch = async (input, init) => {
      const url = new URL(input, location.href);
      if (url.pathname === '/api/sessions/' + id + '/messages') {
        if (init?.method === 'POST') posts++;
        if (url.searchParams.get('around') === 'obsolete-target') {
          obsoleteReads++;
          obsoleteSignal = init.signal;
          // Even if transport completes after abort, its stale page must not become visible.
          await obsolete;
          return Response.json({ items: [{ id: 'obsolete-target', kind: 'assistant', text: 'Obsolete history page', sessionId: id, at: 1, turn: 1 }],
            offset: 0, before: null, after: null });
        }
        if (url.searchParams.has('before')) {
          reads++;
          if (!allow) throw new TypeError('lost background page');
        }
      }
      return original(input, init);
    };
    try {
      openSession(id);
      await wait(() => text().includes('Visible reply') && reads > 0 && button() && !button().disabled);
      await delay(850);
      const automatic = { reads, rawError: text().includes('Связь с сервером'), visible: text().includes('Visible reply') };
      button().click();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await wait(() => reads > automatic.reads && button() && !button().disabled);
      const manual = { reads, label: button().innerText, visible: text().includes('Visible reply') };
      allow = true;
      button().click();
      await wait(() => text().includes('Oldest question') && !button());
      window.dispatchEvent(new CustomEvent('harness:goto', { detail: { sessionId: id, messageId: 'obsolete-target' } }));
      await wait(() => obsoleteReads === 1);
      openSession(other);
      await wait(() => obsoleteSignal.aborted);
      releaseObsolete();
      openSession(id);
      await wait(() => text().includes('Visible reply'));
      return { automatic, manual, posts, reads, obsoleteReads, stalePage: text().includes('Obsolete history page'),
        visible: text().includes('Visible reply'), cleared: !text().includes('Связь с сервером') };
    } finally { releaseObsolete(); window.fetch = original; }
  }, id, other);
  assert.equal(result.obsoleteReads, 1, 'a page invalidated by switching tabs must not retry');
  assert.equal(result.stalePage, false, 'a late obsolete response must not replace the reopened history');
  assert.equal(result.automatic.rawError, false, 'a failed prefetch must not inject a transport error above the transcript');
  assert.ok(result.automatic.visible && result.manual.visible && result.visible && result.cleared);
  assert.match(result.manual.label, /Повторить/i);
  assert.equal(result.posts, 0);
  assert.ok(result.reads <= 5, 'failed reads must not loop');
}

async function verifyHistoryRefreshFrames(server, evaluate, call) {
  const create = async () => (await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] })).body.id;
  const [id, other] = await Promise.all([create(), create()]);
  await until('refresh fixtures visible', () => evaluate(async (id, other) => {
    const { getState } = await import('/src/store.ts');
    return [id, other].every(key => getState().sessions.some(session => session.id === key));
  }, id, other));

  const objectGroup = 'history-refresh-socket';
  try {
    const { result: prototype } = await call('Runtime.evaluate', { expression: 'WebSocket.prototype', objectGroup });
    const { objects } = await call('Runtime.queryObjects', { prototypeObjectId: prototype.objectId, objectGroup });
    const socket = await call('Runtime.callFunctionOn', { objectId: objects.objectId, returnByValue: true,
      functionDeclaration: `function () {
        window.refreshFixtureSocket = this.find(ws => ws.readyState === WebSocket.OPEN && new URL(ws.url).pathname === '/ws');
        return !!window.refreshFixtureSocket;
      }` });
    assert.equal(socket.result.value, true, 'the Harness WebSocket must be connected');

    const result = await evaluate(async (id, other) => {
      const { getState, openSession } = await import('/src/store.ts');
      const { loadMessages } = await import('/src/ws.ts');
      const original = window.fetch;
      let mode = 'seed', reads = 0, posts = 0, reconnectReads = 0, release, held;
      let beforeReconnectCursor;
      const hold = () => { held = new Promise(resolve => { release = resolve; }); };
      const row = (key, text) => ({ id: key, sessionId: id, text, kind: 'assistant', at: 1, turn: 1 });
      const emit = event => window.refreshFixtureSocket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }));
      const frame = (msg, seq, position) => emit({ t: 'msg', sessionId: id, msg, seq, position });
      const flush = () => document.dispatchEvent(new Event('visibilitychange'));
      const rows = () => getState().messages[id]?.map(({ id, text }) => [id, text]);
      const fill = Array.from({ length: 20 }, (_, i) => 'refresh-fixture-fill-' + i);
      const wait = async (check, label) => {
        for (let i = 0; i < 160 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 25));
        if (!check()) throw new Error('test history did not reach ' + label);
      };
      const waitForReads = count => wait(() => reads === count, count + ' history GETs');
      const snapshot = (items, cursor) => Response.json({ items, cursor, offset: 0, before: null, after: null, first: null, refs: [] });
      const seed = row('seed', 'Original line');
      const otherMessages = '/api/sessions/' + other + '/messages';
      window.fetch = async (input, init) => {
        const { pathname: path, searchParams } = new URL(input, location.href);
        if (fill.some(key => path === '/api/sessions/' + key + '/messages')) return snapshot([], 200);
        if (path === otherMessages && init?.method === 'GET' && searchParams.get('withCursor') === '1') {
          if (mode !== 'reconnect') {
            const response = await original(input, init);
            if (response.ok) beforeReconnectCursor = (await response.clone().json()).cursor;
            return response;
          }
          if (++reconnectReads === 1) {
            await held;
            return snapshot([{ ...row('obsolete-snapshot', 'Before reconnect'), sessionId: other }], beforeReconnectCursor);
          }
          return snapshot([{ ...row('reconnect-msg', 'New socket snapshot'), sessionId: other }], beforeReconnectCursor + 2);
        }
        if (path !== '/api/sessions/' + id + '/messages') return original(input, init);
        if (init?.method === 'POST') { posts++; return Response.json(null, { status: 500 }); }
        if (mode === 'seed') return snapshot([seed], 100);
        reads++;
        if (mode === 'failure') {
          if (reads === 2) await held;
          throw new TypeError('lost history refresh');
        }
        await held;
        return snapshot([seed, row('new-a', 'From the snapshot')], 103);
      };
      try {
        openSession(id);
        await loadMessages(id);
        mode = 'failure';
        hold();
        const refresh = loadMessages(id).then(() => false, () => true);
        await waitForReads(2);
        frame(row('seed', 'Too old'), 99, 0);
        frame(row('new-a', 'Partial'), 101, 1);
        frame(row('new-b', 'Second live line'), 102, 2);
        frame(row('new-a', 'First live line'), 103, 1);
        flush(); // Drain the pending WS batch while the GET is held.
        openSession(other);
        release();
        const rejected = await refresh;
        const afterFailure = rows();

        mode = 'snapshot';
        hold();
        const recovery = loadMessages(id);
        await waitForReads(3);
        frame(row('new-a', 'Superseded by the snapshot'), 103, 1);
        frame(row('new-b', 'After the snapshot cursor'), 104, 2);
        flush();
        release();
        await recovery;
        frame(row('new-a', 'Stale after recovery'), 103, 1);
        flush();
        const afterRecovery = rows();

        hold();
        const evicted = loadMessages(id);
        await waitForReads(4);
        await Promise.all(fill.map(loadMessages));
        const wasEvicted = rows() === undefined;
        release();
        await evicted;
        const stayedEvicted = rows() === undefined;

        mode = 'seed';
        await loadMessages(id);
        mode = 'snapshot';
        hold();
        const deleted = loadMessages(id);
        await waitForReads(5);
        frame(row('late', 'Before deleting the chat'), 105, 1);
        emit({ t: 'session.del', id });
        flush();
        release();
        await deleted;
        const stayedDeleted = rows() === undefined && !getState().sessions.some(session => session.id === id);
        for (const key of fill) emit({ t: 'session.del', id: key });
        flush();

        await loadMessages(other);
        if (!Number.isSafeInteger(beforeReconnectCursor)) throw new Error('test expected a real cursor for the reconnect chat');
        mode = 'reconnect';
        hold();
        const preReconnect = loadMessages(other);
        await wait(() => reconnectReads === 1, 'a pending refresh before reconnect');
        emit({ t: 'msg', sessionId: other, position: 0, seq: beforeReconnectCursor + 1,
          msg: { ...row('reconnect-msg', 'Just before disconnect'), sessionId: other } });
        window.refreshFixtureSocket.close();
        await wait(() => getState().conn === 'closed', 'disconnect');
        const keptBeforeReconnect = getState().messages[other]?.[0]?.text === 'Just before disconnect';
        await wait(() => getState().messages[other]?.[0]?.text === 'New socket snapshot', 'the new socket snapshot');
        release();
        await preReconnect;
        return { rejected, reads, posts, afterFailure, afterRecovery, wasEvicted, stayedEvicted, stayedDeleted, keptBeforeReconnect,
          afterReconnect: getState().messages[other]?.map(({ id, text }) => [id, text]) };
      } finally {
        release?.();
        for (const key of fill) emit({ t: 'session.del', id: key });
        flush();
        window.fetch = original;
      }
    }, id, other);
    assert.equal(result.rejected, true);
    assert.deepEqual(result.afterFailure, [['seed', 'Original line'], ['new-a', 'First live line'], ['new-b', 'Second live line']]);
    assert.deepEqual(result.afterRecovery, [['seed', 'Original line'], ['new-a', 'From the snapshot'], ['new-b', 'After the snapshot cursor']]);
    assert.ok(result.wasEvicted && result.stayedEvicted && result.stayedDeleted);
    assert.equal(result.keptBeforeReconnect, true);
    assert.deepEqual(result.afterReconnect, [['reconnect-msg', 'New socket snapshot']]);
    assert.equal(result.reads, 5);
    assert.equal(result.posts, 0);
  } finally {
    await evaluate(() => { delete window.refreshFixtureSocket; });
    await call('Runtime.releaseObjectGroup', { objectGroup });
  }
}

async function verifyLargeHistoryPreview(server, evaluate) {
  const { body: { id } } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] });
  const rows = [
    { id: 'query', kind: 'user', text: 'Проверь схему', from: 'user' },
    { id: 'large', kind: 'tool', text: '', tool: { id: 'validation', name: 'mcp__test__validate', status: 'ok',
      input: { schema: 'x'.repeat(40000) + 'INPUT_END', token: 'hidden-fixture-value' },
      output: 'preview\n' + 'y'.repeat(77000) + 'OUTPUT_END' } },
    { id: 'answer', kind: 'assistant', text: 'Проверка завершена' },
  ].map((m, n) => ({ ...m, at: Date.now() - 3000 + n, turn: 1, sessionId: id }));
  await fs.writeFile(path.join(server.dataDir, 'transcripts', id + '.json'), JSON.stringify(rows));
  await until('history fixture visible', () => evaluate(async id =>
    (await import('/src/store.ts')).getState().sessions.some(s => s.id === id), id));
  await evaluate(async id => {
    const { saveDraft } = await import('/src/lib/draft.ts');
    saveDraft('events:' + id, 'diagnostic');
    (await import('/src/store.ts')).openSession(id);
  }, id);
  const active = '.tabpanel:not([hidden]) .chat';
  await until('deferred tool row', () => evaluate(sel => !!document.querySelector(sel + ' [data-mid=large]'), active));
  const meta = await evaluate(async id => {
    const { getState } = await import('/src/store.ts');
    const tool = getState().messages[id].find(m => m.id === 'large').tool;
    return [tool.inputDeferred, tool.outputTruncated, tool.output.length, !!tool.input.schema];
  }, id);
  assert.deepEqual(meta, [true, true, 6000, false]);
  await evaluate(sel => {
    const row = document.querySelector(sel + ' [data-mid=large]');
    if (!row.innerText.includes('Показать аргументы')) row.querySelector('.disclosure-toggle')?.click();
  }, active);
  for (const label of ['Показать аргументы', 'Показать весь вывод']) {
    await until(label, () => evaluate((sel, text) => {
      const link = Array.from(document.querySelectorAll(sel + ' button')).find(b => b.innerText === text);
      if (link) link.click();
      return !!link;
    }, active, label));
  }
  await until('full safe tool details', () => evaluate(sel => {
    const text = document.querySelector(sel).innerText;
    return text.includes('INPUT_END') && text.includes('OUTPUT_END') && !text.includes('hidden-fixture-value');
  }, active));
}

async function verifyUnknownPr(server, evaluate) {
  const { body: { id } } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] });
  await until('PR recovery fixture', () => evaluate(async id =>
    (await import('/src/store.ts')).getState().sessions.some(s => s.id === id), id));
  await evaluate(async id => (await import('/src/store.ts')).openSession(id), id);
  await until('PR recovery chat', () => evaluate(async id =>
    !!(await import('/src/store.ts')).getState().messages[id], id));
  const interrupt = tool => evaluate(async (id, tool) => {
    const { setState } = await import('/src/store.ts');
    setState(state => ({ sessions: state.sessions.map(row => row.id !== id ? row : { ...row, status: 'error',
      interrupted: { at: Date.now(), reason: 'unknown_result', lastActivity: tool + ' {}' } }) }));
  }, id, tool);
  const card = '.tabpanel:not([hidden]) .chat-review-strip';
  await evaluate(async id => {
    const { setState } = await import('/src/store.ts');
    const at = Date.now();
    const message = { id: 'm-started', sessionId: id, kind: 'user', from: 'user', at, turn: 1,
      queueId: 'q-accepted', text: 'Проверь результат', clientMessageId: 'accepted-first', deliveryState: 'unknown_delivery' };
    setState(state => ({
      messages: { ...state.messages, [id]: [message] },
      sessions: state.sessions.map(row => row.id !== id ? row : { ...row, status: 'error', turnCount: 1,
        acpRecovery: { at, turn: 1, state: 'required', reason: 'unknown_delivery', detail: '400 terminated' } }),
    }));
  }, id);
  await until('server admission remains distinct from agent completion', () => evaluate(() => {
    const live = document.querySelector('.tabpanel:not([hidden])');
    return live?.querySelector('.msg-delivery')?.innerText.includes('Принято сервером') &&
      live.innerText.includes('Сверить ход') && !live.innerText.includes('Результат доставки неизвестен') &&
      !live.innerText.includes('400 terminated') && !live.querySelector('.chat-failure');
  }));
  await evaluate(card => document.querySelector(card + ' [aria-expanded=false]').click(), card);
  await until('turn diagnostics on demand', () => evaluate(card =>
    document.querySelector(card)?.innerText.includes('400 terminated'), card));
  const checkPosts = await evaluate(async card => {
    const original = window.fetch, sent = [];
    window.fetch = (input, options) => {
      if (options?.method !== 'POST') return original(input, options);
      sent.push(new URL(input, location.href).pathname);
      return Promise.resolve(Response.json({ queued: true }));
    };
    try {
      const buttons = Array.from(document.querySelectorAll(card + ' button'));
      const button = buttons.find(b => b.textContent === 'Сверить ход');
      button.click();
      button.click();
      await new Promise(resolve => setTimeout(resolve, 80));
      return sent;
    } finally { window.fetch = original; }
  }, card);
  assert.deepEqual(checkPosts, ['/api/sessions/' + id + '/revive']);
  await evaluate(card => document.querySelector(card + ' [aria-expanded=true]').click(), card);
  await evaluate(async id => {
    const { setState } = await import('/src/store.ts');
    setState(state => ({ sessions: state.sessions.map(row => row.id !== id ? row : { ...row, queued: 1,
      acpRecovery: { ...row.acpRecovery, attemptId: 'old-attempt', state: 'exhausted', detail: 'Internal error: Connection error' } }) }));
  }, id);
  await until('failed check keeps the queue and offers only a check, never a new message', () => evaluate(card => {
    const el = document.querySelector(card);
    return el?.innerText.includes('Сверка прервалась') && el.innerText.includes('в очереди 1') &&
      el.innerText.includes('Повторить сверку') && !el.innerText.includes('Internal error');
  }, card));
  const retryCheck = await evaluate(async card => {
    const original = window.fetch, sent = [];
    window.fetch = (input, options) => {
      if (options?.method !== 'POST') return original(input, options);
      sent.push([new URL(input, location.href).pathname, JSON.parse(options.body)]);
      return Promise.resolve(Response.json({ queued: true }));
    };
    try {
      const el = document.querySelector(card);
      el.querySelector('[aria-expanded=false]').click();
      await new Promise(resolve => setTimeout(resolve, 60));
      const evidence = el.innerText.includes('Connection error') && el.innerText.includes('Открыть изменения Git') &&
        el.innerText.includes('Продолжить в новом чате');
      const check = Array.from(el.querySelectorAll('button')).find(b => b.textContent === 'Повторить сверку');
      check.click();
      check.click();
      await new Promise(resolve => setTimeout(resolve, 80));
      return { sent, evidence };
    } finally { window.fetch = original; }
  }, card);
  assert.ok(retryCheck.evidence);
  assert.deepEqual(retryCheck.sent, [['/api/sessions/' + id + '/revive', { expectedAttemptId: 'old-attempt' }]]);
  await evaluate(async id => {
    const { setState } = await import('/src/store.ts');
    setState(state => ({ messages: { ...state.messages, [id]: [] }, sessions: state.sessions.map(row =>
      row.id === id ? { ...row, acpRecovery: null, queued: 0 } : row) }));
  }, id);
  await interrupt('run_shell_command');
  await until('generic unknown result', () => evaluate(() =>
    document.querySelector('.tabpanel:not([hidden]) .chat-failure')?.innerText.includes('Результат действия неизвестен')));
  await evaluate(async id => {
    const { setState } = await import('/src/store.ts');
    setState(state => ({ sessions: state.sessions.map(row => row.id !== id ? row : { ...row, status: 'stopped' }) }));
  }, id);
  await until('intentional stop with unknown outcome stays actionable and neutral', () => evaluate(() => {
    const status = document.querySelector('.tabpanel:not([hidden]) .chat-failure[data-stopped]');
    return status?.innerText.includes('Итог команды не подтверждён') && !!status.querySelector('button') &&
      !!status.querySelector('details') && !status.querySelector('.lucide-circle-alert');
  }));
  await interrupt('mcp__sourcecontrol__git_create_pull_request');
  await until('PR review before resuming', () => evaluate(card => {
    const row = document.querySelector(card);
    return row?.innerText.includes('Нужно сверить PR') && row.clientHeight <= 48 &&
      !row.innerText.includes('Диагностика') && !row.innerText.includes('Продолжить работу') &&
      !document.querySelector('.tabpanel:not([hidden]) .chat-failure');
  }, card));
  await evaluate(card => document.querySelector(card + ' [aria-expanded=false]').click(), card);
  await until('PR diagnostics on demand', () => evaluate(card => {
    const row = document.querySelector(card);
    return row?.innerText.includes('git_create_pull_request') && row.innerText.includes('Сверить через агента');
  }, card));
  await evaluate(card => document.querySelector(card + ' [aria-expanded=true]').click(), card);
  const inside = await evaluate(async card => {
    const { getState } = await import('/src/store.ts');
    const button = document.querySelector(card + ' .turn-pulls .chat-review-toggle');
    if (!button?.textContent.includes('Список PR')) return false;
    button.click();
    return getState().view.screen !== 'prs';
  }, card);
  assert.ok(inside, 'expand the current turn inside the chat first');
  await until('all PRs action inside expanded list', () => evaluate(card =>
    [...document.querySelectorAll(card + ' .turn-pulls .chat-review-details:not([hidden]) button')]
      .some(b => b.textContent === 'Открыть все PR'), card));
  const screen = await evaluate(async card => {
    const { getState } = await import('/src/store.ts');
    Array.from(document.querySelectorAll(card + ' button')).find(b => b.textContent === 'Открыть все PR').click();
    return getState().view.screen;
  }, card);
  assert.equal(screen, 'prs');
  assert.equal((await server.api('GET', '/api/sessions/' + id + '/messages')).body.length, 0);
}

async function verifyOutboxOrder(server, evaluate) {
  const create = async () => (await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] })).body.id;
  const first = await create(), other = await create();
  await until('two independent chats', () => evaluate(async (id, other) => {
    const { sessions } = (await import('/src/store.ts')).getState();
    return [id, other].every(key => sessions.some(s => s.id === key));
  }, first, other));
  await evaluate(async id => (await import('/src/store.ts')).openSession(id), first);
  await until('ordered outbox chat', () => evaluate(async id =>
    !!(await import('/src/store.ts')).getState().messages[id], first));
  const result = await evaluate(async (id, other) => {
    const { deliver, retryOutgoing, dismissOutgoing, reconcileOutbox, skipUnsent, syncOutbox, getOutbox } = await import('/src/lib/outbox.ts');
    const { getState, setState } = await import('/src/store.ts');
    const read = () => getOutbox().filter(o => o.sessionId === id || o.sessionId === other);
    const tick = () => new Promise(resolve => setTimeout(resolve, 120));
    const original = window.fetch, sent = [], keys = new Map(), attempts = [], modes = {};
    let release, allow = false, skipReads = 0;
    const held = new Promise(resolve => { release = resolve; });
    const ok = key => Response.json({ receipt: { id: 'Q', state: 'queued', clientMessageId: key } });
    window.fetch = async (input, init) => {
      const url = new URL(input, location.href);
      if ([id, other].some(key => [`/api/sessions/${key}/messages`, `/api/sessions/${key}/messages/recover`].includes(url.pathname)) && init?.method === 'POST') {
        const { text, clientMessageId, deliveryMode } = JSON.parse(init.body);
        sent.push(text);
        keys.set(text, clientMessageId);
        modes[text] = deliveryMode;
        if (text === 'A') await held;
        if (text === 'D' && !allow) return Response.json({ error: 'Приём не подтверждён' }, { status: 409 });
        if (text === 'F') {
          attempts.push(init.body);
          if (attempts.length === 1) throw new TypeError('acknowledgement lost');
          if (!url.pathname.endsWith('/recover') || new Headers(init.headers).get('x-steer-admission-version') !== 'mock-runtime:2') {
            throw new Error('an automatic retry requires the same idle chat revision');
          }
        }
        if (['H', 'M', 'N'].includes(text)) return Response.json({ error: 'Нет прав' }, { status: 403 });
        if (text === 'J') return Response.json({ receipt: { clientMessageId, state: 'unknown_delivery' } });
        return ok(clientMessageId);
      }
      if (url.pathname === '/api/sessions/' + id + '/delivery/' + keys.get('M')) {
        if (++skipReads === 1) throw new TypeError('receipt connection dropped');
        // After a transient interruption the local server may be slower than
        // the short automatic receipt probes. Honour the browser timeout.
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 2400);
          init.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new TypeError('aborted before the receipt arrived'));
          }, { once: true });
        });
        return ok(keys.get('M'));
      }
      if (url.pathname === '/api/sessions/' + id + '/delivery/' + keys.get('N')) return Response.json(null);
      if (['D', 'F', 'H'].some(name => url.pathname === '/api/sessions/' + id + '/delivery/' + keys.get(name))) {
        return Response.json({ error: 'Сервер пока не принял сообщение' }, { status: 404 });
      }
      return original(input, init);
    };
    try {
      const a = deliver(id, 'A', 'steer');
      void deliver(id, 'B', 'queue');
      void deliver(id, 'C', 'steer');
      await deliver(other, 'X', 'steer');
      await tick();
      const busy = [...sent];
      const labels = Array.from(document.querySelectorAll('.tabpanel:not([hidden]) .msg-out-state')).map(n => n.innerText);
      // The WebSocket may acknowledge A before its HTTP response.
      syncOutbox([{ clientMessageId: keys.get('A') }], getState().sessions.find(s => s.id === id));
      await tick();
      release();
      await a;
      const accepted = [...sent];
      for (const o of read()) dismissOutgoing(o.id);
      await deliver(id, 'D', 'steer');
      void deliver(id, 'E', 'queue');
      const e = read().find(o => o.text === 'E');
      await retryOutgoing(e.id);
      reconcileOutbox(id);
      await tick();
      const blocked = [...sent];
      allow = true;
      for (let i = 0; i < 50 && read().find(o => o.id === keys.get('D'))?.checking; i++) await tick();
      await retryOutgoing(keys.get('D'));
      await tick();
      const retries = [...sent];
      const sameD = read().some(o => o.id === keys.get('D') && o.receipt);
      for (const o of read()) dismissOutgoing(o.id);
      setState(s => ({ sessions: s.sessions.map(row => row.id === id ? { ...row, turnCount: 2, status: 'idle', steerAdmissionVersion: 'mock-runtime:2' } : row) }));
      const f = deliver(id, 'F', 'steer');
      void deliver(id, 'G', 'steer');
      await f;
      await tick();
      const recovered = sent.slice(retries.length);
      for (const o of read()) dismissOutgoing(o.id);
      await deliver(id, 'H', 'queue');
      void deliver(id, 'I', 'steer');
      for (let i = 0; i < 50 && read().find(o => o.id === keys.get('H'))?.checking; i++) await tick();
      await skipUnsent(keys.get('H'));
      await tick();
      const removedH = !read().some(o => o.id === keys.get('H'));
      await deliver(id, 'J', 'queue');
      void deliver(id, 'K', 'queue');
      await tick();
      const kId = read().find(o => o.text === 'K').id;
      await skipUnsent(kId);
      await skipUnsent(keys.get('J'));
      await tick();
      const removedK = !read().some(o => o.id === kId);
      const unknownJ = read().find(o => o.id === keys.get('J'))?.receipt?.state;
      const retainedCards = Array.from(document.querySelectorAll('.tabpanel:not([hidden]) .msg-out-state'))
        .some(el => el.innerText.includes('Снято с отправки'));
      const last = sent.slice(retries.length + recovered.length);
      for (const o of read()) dismissOutgoing(o.id);
      // Reconstruct a tab that closed before the first receipt. Loading the
      // next message from disk must not grant an automatic send on reload.
      const saved = localStorage.getItem('harness.outbox');
      const restored = { sessionId: id, text: 'L', id: crypto.randomUUID(), localOnly: true, deliveryMode: 'queue' };
      localStorage.setItem('harness.outbox', JSON.stringify([...JSON.parse(saved || '[]'), restored]));
      let restoredPosts;
      try {
        const fresh = await import('/src/lib/outbox.ts?after-refresh');
        fresh.reconcileOutbox(id);
        await tick();
        restoredPosts = sent.filter(s => s === 'L').length;
        await fresh.retryOutgoing(restored.id);
      } finally {
        if (saved === null) localStorage.removeItem('harness.outbox');
        else localStorage.setItem('harness.outbox', saved);
      }
      await deliver(id, 'M', 'queue');
      await skipUnsent(keys.get('M'));
      const afterDrop = read().find(o => o.id === keys.get('M'));
      dismissOutgoing(keys.get('M'));
      await deliver(id, 'N', 'queue');
      await skipUnsent(keys.get('N'));
      const ambiguous = read().find(o => o.id === keys.get('N'));
      return { busy, labels, accepted, blocked, retries, sameD, recovered, sameF: new Set(attempts).size,
        skipReads, afterDrop, ambiguous, removedH, removedK, unknownJ, retainedCards, countM: sent.filter(t => t === 'M').length,
        last, modeC: modes.C, modeI: modes.I, restoredPosts, manual: sent.filter(s => s === 'L').length };
    } finally { release(); window.fetch = original; for (const o of read()) dismissOutgoing(o.id); }
  }, first, other);
  assert.deepEqual(result.busy, ['A', 'X'], 'only the first request per chat is in flight');
  assert.equal(result.labels.filter(s => s.includes('Ждёт предыдущего сообщения')).length, 2);
  assert.deepEqual(result.accepted, ['A', 'X', 'B', 'C']);
  assert.deepEqual(result.blocked, [...result.accepted, 'D']);
  assert.deepEqual(result.retries, [...result.blocked, 'D', 'E']);
  assert.equal(result.sameD, true);
  assert.deepEqual(result.recovered, ['F', 'F', 'G']);
  assert.equal(result.sameF, 1);
  assert.deepEqual(result.last, ['H', 'I', 'J']);
  assert.equal(result.removedH, true, 'explicitly withdrawn and unaccepted message is removed');
  assert.equal(result.removedK, true, 'withdrawn local-only message is removed');
  assert.equal(result.retainedCards, false, 'a withdrawal does not leave a receipt card');
  assert.equal(result.unknownJ, 'unknown_delivery', 'a delivery with an unknown outcome cannot be discarded as unsent');
  assert.equal(result.modeI, 'steer', 'the deferred message retains the requested mode');
  assert.equal(result.modeC, 'steer', 'an earlier queue submission does not change the requested mode');
  assert.equal(result.restoredPosts, 0);
  assert.equal(result.manual, 1);
  assert.equal(result.skipReads, 2, 'retry only the interrupted receipt read');
  assert.equal(result.countM, 1);
  assert.equal(result.afterDrop.receipt?.state, 'queued', 'a late receipt protects the original message');
  assert.ok(result.ambiguous?.error && result.ambiguous.text === 'N', 'an empty response cannot authorize removal');
}

// Lose the HTTP acknowledgement without starting an agent. The recovery path must not invent a second message.
async function verifyDeliveryRecovery(server, evaluate) {
  const { body: { id } } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] });
  await until('delivery fixture', () => evaluate(async id =>
    (await import('/src/store.ts')).getState().sessions.some(s => s.id === id), id));
  await evaluate(async id => (await import('/src/store.ts')).openSession(id), id);
  await until('delivery chat ready', () => evaluate(async id =>
    !!(await import('/src/store.ts')).getState().messages[id], id));
  const run = scenario => evaluate(async (id, scenario) => {
    const { deliver, dismissOutgoing, reconcileOutbox, getOutbox, wakeReceiptChecks } = await import('/src/lib/outbox.ts');
    const { setState } = await import('/src/store.ts');
    const markTurn = turnCount => setState(s => ({ sessions: s.sessions.map(row =>
      row.id === id ? { ...row, turnCount, status: 'idle', steerAdmissionVersion: 'mock-runtime:' + turnCount } : row) }));
    markTurn(2);
    const requests = [];
    const previous = 'Earlier acknowledged request';
    let earlierKey;
    const base = '/api/sessions/' + id;
    const original = window.fetch;
    let reads = 0, key, verifying = false, admitted = false, background = false;
    const versions = [];
    const ack = () => Response.json({ receipt: { id: 'local', state: 'completed', clientMessageId: key } });
    window.fetch = async (input, init) => {
      const url = new URL(input, location.href);
      if ([base + '/messages', base + '/messages/recover'].includes(url.pathname) && init?.method === 'POST') {
        if (JSON.parse(init.body).text === previous) {
          earlierKey = JSON.parse(init.body).clientMessageId;
          return Response.json({ receipt: { id: 'old', clientMessageId: earlierKey, state: 'completed' } });
        }
        requests.push(init.body);
        if (url.pathname.endsWith('/recover')) versions.push(new Headers(init.headers).get('x-steer-admission-version'));
        key = JSON.parse(init.body).clientMessageId;
        if (scenario === 'empty-send') return Response.json(null);
        if (scenario === 'incomplete-send') return Response.json({ receipt: { clientMessageId: key } });
        if (scenario === 'release-answer') return Response.json({ answered: true, questionId: 'branches', sessionId: id });
        if (scenario === 'denied') return Response.json({ error: 'Действие недоступно' }, { status: 403 });
        if (requests.length > 1 && scenario !== 'second-ack-lost') return ack();
        throw new TypeError('response lost');
      }
      if (key && url.pathname === base + '/delivery/' + key && init?.method === 'GET') {
        reads++;
        if (scenario === 'empty-send') return ack();
        if (scenario === 'invalid-status') return Response.json({ receipt: { clientMessageId: key, state: 'bad' } });
        if (scenario === 'slow-read' && admitted) return ack();
        if (scenario === 'slow-read' && background) throw new TypeError('first background receipt lost');
        if (scenario === 'slow-read') return new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new TypeError('no receipt response')), { once: true });
        });
        if (scenario === 'connection-lost') {
          if (admitted) return ack();
          setState({ conn: 'closed' });
          throw new TypeError('no receipt response');
        }
        if (scenario === 'memory-wait' && reads === 2) {
          return Response.json({ receipt: { id: 'memory', clientMessageId: key, state: 'queued' }, wait: 'admission' });
        }
        if (reads > 1) verifying ||= !!document.querySelector('.tabpanel:not([hidden]) .msg-out .msg-out-state [role=status]');
        if (scenario === 'late' && reads === 3 || scenario === 'second-ack-lost' && reads === 4) return ack();
        if (scenario === 'uncertain-check' && reads === 1) throw new TypeError('no receipt response');
        if (scenario === 'busy' && reads === 2) markTurn(3);
        if (scenario === 'missing-chat') return Response.json({ error: 'Чат не найден' }, { status: 404 });
        if (scenario === 'unknown') return Response.json({ receipt: { clientMessageId: key, state: 'unknown_delivery' } });
        // Use the real response for a message that the local server did not receive.
      }
      return original(input, init);
    };
    try {
      if (scenario === 'previous-confirmed') await deliver(id, previous, 'steer');
      const start = performance.now();
      await deliver(id, scenario === 'command' ? '/compact' : 'Продолжай с отмеченной группы', 'steer');
      const elapsed = performance.now() - start;
      const current = () => getOutbox().find(o => o.id === key);
      const first = current();
      const interactiveReads = reads;
      let neutral;
      if (scenario === 'slow-read' || scenario === 'connection-lost') {
        if (scenario === 'slow-read') {
          background = true;
          const limit = performance.now() + 4000;
          while (reads === interactiveReads && performance.now() < limit) await new Promise(resolve => setTimeout(resolve, 50));
        }
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const row = Array.from(document.querySelectorAll('.tabpanel:not([hidden]) .msg-out'))
          .find(node => node.textContent.includes('Продолжай с отмеченной группы'));
        neutral = first?.checking === 'receipt' && !first.error && current()?.checking === 'receipt' && !current()?.error && !!row &&
          row.dataset.failed === undefined && /Проверяем приём/.test(row.querySelector('[role=status]')?.textContent ?? '');
        admitted = true;
        if (scenario === 'connection-lost') setState({ conn: 'open' });
        else wakeReceiptChecks(id, key);
        const limit = performance.now() + 4000;
        while (!current()?.receipt && performance.now() < limit) await new Promise(resolve => setTimeout(resolve, 50));
      }
      let action;
      if (scenario === 'unknown' || scenario === 'busy') {
        await new Promise(resolve => setTimeout(resolve, 220));
        const control = document.querySelector('.tabpanel:not([hidden]) .msg-out .msg-actions button[aria-label^="Проверить"]');
        if (control && getComputedStyle(control.closest('.msg-actions')).opacity === '1') action = control.innerText.trim();
      }
      if (scenario === 'busy') {
        // Activating a chat after a lost response must only reconcile old deliveries.
        reconcileOutbox(id);
        const limit = performance.now() + 8000;
        while (current()?.checking && performance.now() < limit) await new Promise(resolve => setTimeout(resolve, 50));
      }
      return { posts: requests.length, identical: new Set(requests).size, reads, interactiveReads, verifying, neutral, versions,
        error: first?.error, state: current()?.receipt?.state, wait: current()?.wait, action, elapsed };
    } finally { window.fetch = original; if (key) dismissOutgoing(key); if (earlierKey) dismissOutgoing(earlierKey); }
  }, id, scenario);
  const emptySend = await run('empty-send');
  assert.equal(emptySend.reads, 1, 'a successful HTTP status without a response body still needs a receipt');
  assert.equal(emptySend.state, 'completed');
  assert.equal(emptySend.posts, 1);
  const incompleteSend = await run('incomplete-send');
  assert.ok(incompleteSend.error && incompleteSend.reads > 0, 'a receipt without a state cannot release the queue');
  assert.equal(incompleteSend.posts, 1, 'an ambiguous successful response cannot authorize an automatic resend');
  assert.equal((await run('release-answer')).reads, 0, 'answering a release question has its own confirmation');
  const slow = await run('slow-read');
  assert.equal(slow.posts, 1, 'a receipt timeout does not allow resubmission');
  assert.ok(slow.reads >= slow.interactiveReads + 2, 'one failed background check before the matching receipt');
  assert.ok(slow.neutral && slow.interactiveReads <= 2 && slow.elapsed < 6500, JSON.stringify(slow));
  assert.equal(slow.state, 'completed', 'the original ID is accepted through a subsequent GET');
  const reconnect = await run('connection-lost');
  assert.ok(reconnect.neutral && reconnect.reads > reconnect.interactiveReads, JSON.stringify(reconnect));
  assert.equal(reconnect.posts, 1);
  assert.equal(reconnect.state, 'completed');
  const memory = await run('memory-wait');
  assert.equal(memory.posts, 1, 'a receipt while waiting for memory is already accepted');
  assert.equal(memory.state, 'queued');
  assert.equal(memory.wait, 'admission');
  assert.match(incompleteSend.error, /при проверке сервер не нашёл сообщение/i);
  const invalid = await run('invalid-status');
  assert.equal(invalid.posts, 1, 'an unrecognized receipt cannot authorize a repeat');
  assert.match(invalid.error, /не удалось проверить доставку/i);
  assert.equal(invalid.state, undefined);
  const lost = await run('missing');
  assert.equal(lost.posts, 2, 'one recovery with the same id only after a confirmed missing receipt ' + JSON.stringify(lost));
  assert.equal(lost.identical, 1);
  assert.deepEqual(lost.versions, ['mock-runtime:2']);
  assert.ok(lost.reads >= 3 && lost.verifying && lost.state === 'completed');
  const previous = await run('previous-confirmed');
  assert.equal(previous.posts, 2, 'a completed receipt left in the UI is not a pending send');
  assert.equal(previous.identical, 1);
  assert.deepEqual(previous.versions, ['mock-runtime:2']);
  assert.equal(previous.state, 'completed');
  const late = await run('late');
  assert.equal(late.posts, 1);
  assert.equal(late.state, 'completed');
  const unknown = await run('unknown');
  assert.equal(unknown.posts, 1);
  assert.equal(unknown.state, 'unknown_delivery');
  assert.equal(unknown.action, 'Проверить приём', 'an uncertain delivery only offers a visible receipt check');
  const second = await run('second-ack-lost');
  assert.equal(second.posts, 2);
  assert.equal(second.identical, 1);
  assert.deepEqual(second.versions, ['mock-runtime:2']);
  assert.equal(second.state, 'completed');
  for (const scenario of ['busy', 'missing-chat', 'command', 'uncertain-check', 'denied']) {
    const outcome = await run(scenario);
    assert.equal(outcome.posts, 1, scenario);
    assert.ok(outcome.error, scenario);
    if (scenario === 'busy') assert.equal(outcome.action, 'Проверить и повторить');
  }
}

async function verifyMessagePriority(_server, evaluate) {
  const result = await evaluate(async () => {
    const { api, apiBlobUrl, resumeVisibleHistory } = await import('/src/api.ts');
    const original = window.fetch;
    const slow = [], priority = [], errors = [];
    let release, closed = false, peak = 0, pending = 0;
    const wait = new Promise(resolve => { release = resolve; });
    const pause = () => new Promise(resolve => setTimeout(resolve, 40));
    window.fetch = async (input, init) => {
      const url = new URL(input, location.href);
      if (url.pathname.startsWith('/api/priority-test/')) {
        const key = url.pathname.split('/').pop();
        slow.push(key);
        peak = Math.max(peak, ++pending);
        // Headers are already available, but a large response body is still being transferred.
        const body = async () => {
          try { await wait; if (key === 'bad') throw new TypeError('closed'); return '{}'; }
          finally { pending--; }
        };
        return { status: 200, ok: true, text: body, blob: async () => new Blob([await body()]) };
      }
      if (url.pathname.startsWith('/api/sessions/priority-test/')) {
        priority.push(init.method);
        return Response.json({ accepted: true });
      }
      return original(input, init);
    };
    const calls = [];
    try {
      for (const id of ['one', 'two', 'bad', 'four', 'five', 'six']) {
        calls.push(api('GET', '/priority-test/' + id).catch(() => { errors.push(id); }));
      }
      const ctrl = new AbortController();
      calls.push(api('GET', '/priority-test/gone', undefined, { signal: ctrl.signal }).catch(() => { errors.push('gone'); }));
      calls.push(apiBlobUrl('/priority-test/picture').then(url => URL.revokeObjectURL(url)));
      for (let i = 0; i < 100 && slow.length < 4; i++) await pause();
      let visible = false;
      calls.push(api('GET', '/priority-test/visible', undefined, { visibleHistory: () => visible }));
      const beforePromotion = slow.length;
      visible = true;
      resumeVisibleHistory();
      await pause();
      ctrl.abort();
      const user = Promise.all([
        api('POST', '/sessions/priority-test/messages', { text: 'test' }),
        api('GET', '/sessions/priority-test/delivery/test-message'),
      ]).then(() => { closed = true; });
      await pause();
      const atAdmission = { beforePromotion, started: slow.length, confirmed: closed };
      release();
      await Promise.all([...calls, user]);
      await api('GET', '/priority-test/last');
      return { peak, priority, slow, errors: errors.sort(), atAdmission, pending };
    } finally { release(); window.fetch = original; }
  });
  assert.equal(result.peak, 5, 'only the visible history may use the fifth read slot');
  assert.deepEqual(result.atAdmission, { beforePromotion: 4, started: 5, confirmed: true });
  assert.deepEqual(result.priority, ['POST', 'GET']);
  assert.deepEqual(result.slow, ['one', 'two', 'bad', 'four', 'visible', 'five', 'six', 'picture', 'last']);
  assert.deepEqual(result.errors, ['bad', 'gone']);
  assert.equal(result.pending, 0);
}

async function verifyLateReceipt(server, evaluate) {
  const { body: { id } } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] });
  await until('late delivery fixture', () => evaluate(async id =>
    (await import('/src/store.ts')).getState().sessions.some(s => s.id === id), id));
  const run = scenario => evaluate(async (id, scenario) => {
    const { deliver, dismissOutgoing, skipUnsent, getOutbox } = await import('/src/lib/outbox.ts');
    const original = window.fetch;
    const base = '/api/sessions/' + id;
    const pending = () => getOutbox().filter(o => o.sessionId === id);
    const sent = [];
    let key, extra = 0, later = false;
    const missing = () => Response.json({ error: 'Сервер пока не принял сообщение' }, { status: 404 });
    const ack = (clientMessageId, state) => Response.json({ receipt: { clientMessageId, state, id: 'fixture' } });
    window.fetch = async (input, init) => {
      const url = new URL(input, location.href);
      if (url.pathname === base + '/messages' && init.method === 'POST') {
        const { text, clientMessageId } = JSON.parse(init.body);
        sent.push(text);
        if (text === 'following') return ack(clientMessageId, 'completed');
        key = clientMessageId;
        if (scenario === 'denied') return Response.json({ error: 'Запрещено' }, { status: 403 });
        throw new TypeError('reply lost');
      }
      if (key && url.pathname === base + '/delivery/' + key && init.method === 'GET') {
        if (!later) return missing();
        extra++;
        if (scenario === 'wrong') return ack('unrelated', 'completed');
        if (scenario === 'uncertain') return ack(key, 'unknown_delivery');
        return ack(key, 'completed');
      }
      return original(input, init);
    };
    try {
      const first = deliver(id, 'original', 'queue');
      if (scenario !== 'denied') void deliver(id, 'following', 'queue');
      await first;
      const lack = !!pending().find(o => o.id === key)?.error;
      if (scenario === 'withdrawn') await skipUnsent(key);
      later = true;
      const end = performance.now() + 4300;
      while (!extra && performance.now() < end) await new Promise(resolve => setTimeout(resolve, 50));
      await new Promise(resolve => setTimeout(resolve, 150));
      const row = pending().find(o => o.id === key);
      return { lack, sent, extra, state: row?.receipt?.state, ready: !!row && !row.error, withdrawn: !row };
    } finally {
      window.fetch = original;
      for (const o of pending().reverse()) dismissOutgoing(o.id);
    }
  }, id, scenario);
  const completed = await run('completed');
  assert.ok(completed.lack, 'the first receipt budget was exhausted');
  assert.equal(completed.extra, 1, 'a late receipt must be checked without reopening the tab');
  assert.equal(completed.state, 'completed');
  assert.ok(completed.ready);
  assert.deepEqual(completed.sent, ['original', 'following']);
  const uncertain = await run('uncertain');
  assert.equal(uncertain.state, 'unknown_delivery');
  assert.deepEqual(uncertain.sent, ['original']);
  const wrong = await run('wrong');
  assert.equal(wrong.state, undefined);
  assert.deepEqual(wrong.sent, ['original']);
  const withdrawn = await run('withdrawn');
  assert.equal(withdrawn.extra, 0);
  assert.ok(withdrawn.withdrawn);
  assert.deepEqual(withdrawn.sent, ['original', 'following']);
  const denied = await run('denied');
  assert.equal(denied.extra, 0);
  assert.deepEqual(denied.sent, ['original']);
}

async function verifyParallelLateReceipts(server, evaluate) {
  const ids = await Promise.all([0, 1, 2].map(async i =>
    (await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[i] })).body.id));
  await until('parallel late receipts', () => evaluate(async ids => {
    const { getState } = await import('/src/store.ts');
    return ids.every(id => getState().sessions.some(s => s.id === id));
  }, ids));
  const result = await evaluate(async ids => {
    const { deliver, dismissOutgoing } = await import('/src/lib/outbox.ts');
    const original = window.fetch;
    const receipts = new Map();
    const seen = new Set();
    let later = false, inFlight = 0, peak = 0, posts = 0;
    window.fetch = async (input, init) => {
      const path = new URL(input, location.href).pathname;
      if (init.method === 'POST' && ids.some(id => path === '/api/sessions/' + id + '/messages')) {
        const { clientMessageId } = JSON.parse(init.body);
        receipts.set(path.slice(0, -8) + 'delivery/' + clientMessageId, clientMessageId);
        posts++;
        throw new TypeError('reply lost');
      }
      if (receipts.has(path) && init.method === 'GET') {
        if (!later) return Response.json({ error: 'Сервер пока не принял сообщение' }, { status: 404 });
        const key = receipts.get(path);
        seen.add(key);
        peak = Math.max(peak, ++inFlight);
        await new Promise(resolve => setTimeout(resolve, 180));
        inFlight--;
        return Response.json({ receipt: { id: 'checked', clientMessageId: key, state: 'completed' } });
      }
      return original(input, init);
    };
    try {
      await Promise.all(ids.map(id => deliver(id, 'probe', 'queue')));
      later = true;
      const until = performance.now() + 4500;
      while ((seen.size < ids.length || inFlight) && performance.now() < until) await new Promise(r => setTimeout(r, 50));
      return { posts, seen: seen.size, peak };
    } finally {
      window.fetch = original;
      for (const key of receipts.values()) dismissOutgoing(key);
    }
  }, ids);
  assert.deepEqual(result, { posts: 3, seen: 3, peak: 1 });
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
    const actions = badge.closest('.msg-actions');
    const bubble = actions.parentElement.querySelector('.msg-user').getBoundingClientRect();
    const buttons = [...actions.querySelectorAll('button, time')].map(node => node.getBoundingClientRect());
    return { text: badge.textContent, x: r.left + r.width / 2, y: r.top + r.height / 2,
      topGap: actions.getBoundingClientRect().top - bubble.bottom,
      rightGap: actions.getBoundingClientRect().right - bubble.right,
      verticalError: Math.max(...buttons.map(box => Math.abs(box.top + box.height / 2 - r.top - r.height / 2))) };
  }, clock, pending.id));
  assert.ok(point.topGap >= 0 && point.topGap <= 6, JSON.stringify(point));
  assert.ok(Math.abs(point.rightGap) <= 1 && point.verticalError <= 1, JSON.stringify(point));
  assert.equal(await evaluate(sel => document.querySelector(sel)?.parentElement.innerText.includes('Ждёт передачи'), clock), false);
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

async function verifySkillNotice(evaluate) {
  const result = await evaluate(async () => {
    const { getState, setState } = await import('/src/store.ts');
    const before = getState(), original = window.fetch;
    const id = 'notice-fixture';
    const tick = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const notice = () => document.querySelector('.missing-orchestration');
    const click = async label => {
      Array.from(notice()?.querySelectorAll('button') ?? []).find(b => b.textContent.trim() === label)?.click();
      await tick();
    };
    const installs = [];
    let state = 'installed';
    const meta = () => ({ skills: { 'harness-orchestration': state }, models: [], orchestrationSkillPath: '/profile/skills/harness-orchestration/SKILL.md' });
    const change = async value => {
      state = value;
      setState(s => ({ agentMeta: { ...s.agentMeta, [id]: meta() } }));
      await tick();
    };
    window.fetch = (input, init) => {
      const url = String(input);
      if (url.includes('/agents/' + id + '/info')) return Promise.resolve(Response.json(meta()));
      if (url.includes('/agents/' + id + '/skills/install')) {
        installs.push(JSON.parse(init.body));
        state = 'installed';
        return Promise.resolve(Response.json({ backupPath: '/profile/skills/harness-orchestration/SKILL.md.bak' }));
      }
      return original(input, init);
    };
    try {
      setState({ agents: [...before.agents, { id, launcher: 'gigacode', enabled: true }],
        settings: { ...before.settings, defaultAgent: id }, agentMeta: { ...before.agentMeta, [id]: meta() } });
      await tick();
      const hidden = !notice();
      await change('different');
      const different = !!notice()?.innerText.includes('Обновить навык');
      await click('Обновить навык');
      const confirm = !!notice()?.querySelector('[role=alertdialog]')?.innerText.includes('SKILL.md');
      await click('Отмена');
      const cancelled = !notice()?.querySelector('[role=alertdialog]') && installs.length === 0;
      await click('Обновить навык');
      await click('Обновить с резервной копией');
      const updated = !notice();
      await change('missing');
      const offered = !!notice()?.innerText.includes('Установить навык');
      notice()?.querySelector('button[aria-label="Скрыть до следующего запуска"]')?.click();
      await tick();
      return { hidden, different, confirm, cancelled, updated, offered, dismissed: !notice(), installs };
    } finally {
      window.fetch = original;
      setState({ agents: before.agents, settings: before.settings, agentMeta: before.agentMeta });
    }
  });
  assert.deepEqual(result, { hidden: true, different: true, confirm: true, cancelled: true, updated: true, offered: true,
    dismissed: true, installs: [{ name: 'harness-orchestration', force: true }] });
}

async function verifyMailNavigation(server, evaluate) {
  const create = async () => (await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] })).body.id;
  const id = await create(), other = await create();
  await until('mail sessions', () => evaluate(async ids => {
    const state = (await import('/src/store.ts')).getState();
    return ids.every(id => state.sessions.some(s => s.id === id));
  }, [id, other]));
  await evaluate(async id => (await import('/src/store.ts')).openSession(id), id);
  await until('mail transcript', () => evaluate(async id => !!(await import('/src/store.ts')).getState().messages[id], id));
  await evaluate(async (id, other) => {
    const { setState } = await import('/src/store.ts');
    const message = (key, to, target, body) => ({
      sessionId: id, id: key, turn: 1, at: Date.now(), kind: 'tool', text: '',
      tool: { name: 'mcp__harness__send_message', id: key, input: { to, body }, status: 'ok',
        output: JSON.stringify({ accepted: true, target, receipt: { state: 'published' } }) },
    });
    setState(s => ({ messages: { ...s.messages, [id]: [
      message('human', 'parent', 'user', 'Сообщение для человека'),
      message('peer', other, other, 'Сообщение для исполнителя'),
    ] } }));
  }, id, other);
  await until('one message and a clickable recipient', () => evaluate(() => {
    const panel = document.querySelector('.tabpanel:not([hidden])');
    return panel?.querySelector('[data-mid="human"] .msg-assistant')?.innerText.includes('Сообщение для человека') &&
      panel.querySelectorAll('.chat-mail').length === 1 && !!panel.querySelector('.chat-mail-peer');
  }));
  assert.ok(await evaluate(async other => {
    const { getState, activeTabOfView, tabKey } = await import('/src/store.ts');
    const button = document.querySelector('.tabpanel:not([hidden]) .chat-mail-peer');
    button.scrollIntoView({ block: 'center' });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const box = button.getBoundingClientRect();
    if (button.parentElement.closest('button') || document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) !== button) return false;
    button.click();
    return activeTabOfView(getState()) === tabKey({ kind: 'session', id: other });
  }, other));
}

async function verifyToolTranscript(server, evaluate, call) {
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
  await evaluate(async id => {
    const { setState } = await import('/src/store.ts')
    const row = { id: 'uncertain', sessionId: id, kind: 'tool', turn: 3, at: Date.now(), text: '',
      tool: { id: 'writer', name: 'write_file', status: 'error', output: 'Ход закончился без результата этого вызова.',
        input: { file_path: 'output/spec.yaml', content: 'fixture body is not evidence' } } }
    setState(s => ({ messages: { ...s.messages, [id]: [...s.messages[id], row] },
      sessions: s.sessions.map(chat => chat.id !== id ? chat : { ...chat, status: 'idle', turnCount: 3, phase: null }) }))
  }, chat.id)
  await until('unknown local write retains its target', () => evaluate(sel => {
    const row = document.querySelector(sel + '[data-mid=uncertain]')
    return row?.innerText.includes('Итог неизвестен') && row.innerText.includes('spec.yaml')
  }, active))
  await click('[data-mid=uncertain] .disclosure-toggle')
  await until('target path without an unverified diff', () => evaluate(sel => {
    const row = document.querySelector(sel + '[data-mid=uncertain]')
    return row?.querySelector('.step-target')?.textContent === 'output/spec.yaml' &&
      !row.innerText.includes('fixture body is not evidence') && !row.querySelector('.chat-diff')
  }, active))
  await evaluate(async id => {
    const {setState}=await import('/src/store.ts')
    const row={id:'full-table',sessionId:id,kind:'assistant',turn:4,at:Date.now(),
      text: ['## Проверка ответов','', '| Сервис | Нужна ли правка | Что подтверждено |','| --- | --- | --- |',
        '| **storage** | Да | '+ 'Длинное описание результата проверки кода. '.repeat(16) +' |',
        '| **process** | Нет | '+ 'Формат входного документа подтверждён. '.repeat(9) +' |'].join('\n') }
    setState(s=>({messages:{...s.messages,[id]:[...s.messages[id],row]}}))
  },chat.id)
  await until('long table',()=>evaluate(sel=>!!document.querySelector(sel+'[data-mid=full-table] table'),active))
  for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  const layout = await evaluate(sel=>{
    const row=document.querySelector(sel+'[data-mid=full-table]')
    row.focus({preventScroll:true})
    const heights=[...row.querySelectorAll('tbody tr:first-child td')].map(cell=>cell.clientWidth)
    const word=row.querySelector('tbody tr:first-child td strong')
    const range=document.createRange()
    range.selectNodeContents(word)
    return {outline:getComputedStyle(row).outlineStyle,widths:heights,wordLines:range.getClientRects().length,focus:document.activeElement===row&&row.matches(':focus-visible')}
  },active)
  assert.ok(layout.focus)
  assert.equal(layout.outline,'none','a transcript focus target must not paint a full rectangle '+JSON.stringify(layout))
  assert.equal(layout.wordLines,1,'short service names remain whole in long tables '+JSON.stringify(layout))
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
      // Keep overflow even with the copy/reply controls beside the answer.
      ...commands, message('report', 'assistant', Array.from({ length: 12 }, (_, i) => (i + 1) + '. Проверен компонент').join('\n')),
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
  // When the whole transcript fits, there is no scroll offset. Returning
  // to the smaller window must still show the last message at the bottom.
  for (const [windowHeight, fits] of [[1200, true], [768, false]]) {
    await call('Emulation.setDeviceMetricsOverride', { width: 1366, height: windowHeight, deviceScaleFactor: 1, mobile: false });
    await until(fits ? 'whole transcript fits' : 'returns to latest message', () => evaluate(fits => {
      const el = document.querySelector('.tabpanel:not([hidden]) .chat-scroll');
      const current = el.closest('.chat').querySelector('.msg-nav-mark[aria-current]')?.dataset.number;
      return fits ? el.scrollHeight === el.clientHeight && el.scrollTop === 0 && current === '1' :
        el.scrollTop > 0 && Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1 && current === '3';
    }, fits));
  }
  const files = '.tabpanel:not([hidden]) .chat .latest-turn-files';
  await evaluate(sel => document.querySelector(sel + ' .turn-files-head').click(), files);
  await until('changes expand directly to files', () => evaluate(sel => {
    const body = document.querySelector(sel);
    return body?.querySelector('.turn-file') && !body.querySelector('input[type=search]');
  }, files));
  await until('all twelve files available on the first page', () => evaluate(sel => document.querySelectorAll(sel + ' .turn-file').length === 12, files));
  await evaluate(sel => document.querySelector(sel + ' .turn-file .disclosure-toggle').click(), files);
  await until('expanded diff on the loaded page', () => evaluate(sel => !!document.querySelector(sel + ' .turn-file[data-open=true] .chat-diff'), files));
}


// A remote screen should not have to repaint the entire transcript on each frame of an unfolding command.
async function verifyCommandScroll(server, evaluate, call) {
  const { body: { id } } = await server.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repos[0] });
  await call('Emulation.setDeviceMetricsOverride', { width: 1200, height: 768, deviceScaleFactor: 1.25, mobile: false });
  await until('command chat exists', () => evaluate(async id =>
    (await import('/src/store.ts')).getState().sessions.some(s => s.id === id), id));
  await evaluate(async id => (await import('/src/store.ts')).openSession(id), id);
  await until('command transcript ready', () => evaluate(async id =>
    !!(await import('/src/store.ts')).getState().messages[id], id));
  const result = await evaluate(async id => {
    const store = await import('/src/store.ts');
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const find = sel => document.querySelector('.tabpanel:not([hidden]) .chat ' + sel);
    const el = find('.chat-scroll');
    const at = Date.now() - 15000;
    const message = (key, text) => ({ id: key, sessionId: id, kind: 'assistant', text, at, turn: 1 });
    const commands = Array.from({ length: 28 }, (_, i) => ({
      ...message('cmd-' + i, ''), kind: 'tool', tool: { id: 'tool-' + i, name: 'run_shell_command', status: 'ok',
        input: { command: 'node --test test-' + i }, output: 'passed\n'.repeat(i === 0 ? 70 : 2) },
    }));
    const rows = [...Array.from({ length: 25 }, (_, i) => message('m' + i, 'Строка ' + i)), ...commands];
    const publish = items => store.setState(s => ({ messages: { ...s.messages, [id]: items } }));
    const end = () => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop);
    const arrow = () => !!find('.to-bottom');
    const group = '.tool-run > .disclosure-head button';
    const original = store.getState().sessions.find(s => s.id === id);
    const show = async (session, items) => {
      store.setState(s => ({ sessions: s.sessions.map(row => row.id === id ? session : row), messages: { ...s.messages, [id]: items } }));
      await frame(); await frame();
    };
    const active = { ...original, status: 'running', turnCount: 1, phase: 'streaming', turnStartedAt: at };
    const polls = ['workspace_ops', 'workspace_ops', 'worker_inspect', 'worker_inspect', 'worker_inspect'].map((name, i) => ({
      ...message('poll-' + i, ''), kind: 'tool', tool: { id: 'internal-' + i, name: 'mcp__harness__' + name,
        input: null, status: i < 2 ? 'ok' : 'error', output: i < 2 ? '{}' : 'params must NOT have additional properties' },
    }));
    await show(original, polls);
    const hiddenPolls = !find(group) && !find('.step');
    await show(active, [commands[0]]);
    const first = find(group);
    const height = first.getBoundingClientRect().height;
    await show(active, [commands[0], ...polls, { ...commands[1], tool: { ...commands[1].tool, status: 'running', output: null } }]);
    const stable = hiddenPolls && !first.textContent.includes('ошибками') && !first.textContent.includes('интеграци') &&
      first === find(group) && first.getBoundingClientRect().height === height &&
      first.textContent.includes('Выполняет 2 команды') && first.textContent.includes('node --test test-1');
    await show(active, commands);
    const between = first === find(group) && !first.textContent.includes('Готово') &&
      first.textContent.includes('Выполняет 28 команд') && first.textContent.includes('node --test test-27');
    await show(original, rows);
    const settled = first === find(group) && first.textContent.includes('Выполнено 28 команд');
    const sample = async sel => {
      const button = find(sel);
      const positions = new Set(), sizes = new Set();
      const start = button.getBoundingClientRect().top;
      button.click();
      const deadline = performance.now() + 430;
      do {
        await frame();
        positions.add(Math.round(button.getBoundingClientRect().top));
        sizes.add(el.scrollHeight);
      } while (performance.now() < deadline);
      return { positions: positions.size, sizes: sizes.size, shift: Math.round(button.getBoundingClientRect().top - start), end: end(), arrow: arrow() };
    };
    for (let i = 0; i < 10; i++) await frame();
    el.scrollTop = el.scrollHeight;
    await frame();
    const open = await sample(group);
    const nested = await sample('.tool-steps [data-mid=cmd-0] .disclosure-toggle');
    const close = await sample(group);
    publish([...rows, message('tail', 'Окончание ответа\n\n'.repeat(12))]);
    for (let i = 0; i < 6; i++) await frame();
    const live = { end: end(), arrow: arrow() };
    el.scrollTop = el.scrollHeight - el.clientHeight - 8;
    await frame(); await frame();
    const near = { end: end(), arrow: arrow() };
    el.scrollTop -= 160;
    await frame(); await frame();
    const reading = { top: el.scrollTop, end: end(), arrow: arrow() };
    publish([...rows, message('tail', 'Окончание ответа\n\n'.repeat(22))]);
    for (let i = 0; i < 6; i++) await frame();
    const drift = Math.abs(el.scrollTop - reading.top);
    find('.to-bottom')?.click();
    for (let i = 0; i < 6; i++) await frame();
    const returned = { end: end(), arrow: arrow() };
    publish([commands[1]]);
    for (let i = 0; i < 6; i++) await frame();
    const short = await sample('.step-standalone .disclosure-toggle');
    return { stable, between, settled, open, nested, close, live, near, reading, drift, returned, short };
  }, id);
  assert.ok(result.stable && result.between && result.settled, 'one tool header across updates ' + JSON.stringify(result));
  assert.ok(result.open.sizes <= 2 && result.open.positions <= 2, 'one layout on open ' + JSON.stringify(result));
  assert.ok(result.open.arrow && result.open.end > 50);
  assert.ok(result.nested.sizes <= 2 && Math.abs(result.nested.shift) <= 1, 'nested command stays under the pointer');
  assert.ok(result.close.sizes <= 2 && result.close.end <= 1 && !result.close.arrow, 'folding restores follow ' + JSON.stringify(result));
  assert.ok(result.live.end <= 1 && !result.live.arrow, 'next answer follows');
  assert.ok(!result.near.arrow && result.reading.arrow && result.drift <= 1, 'reading stays stable ' + JSON.stringify(result));
  assert.ok(result.returned.end <= 1 && !result.returned.arrow);
  assert.ok(result.short.end <= 1 && !result.short.arrow, 'no jump button in a short transcript');
}

async function verifyPoolWait(evaluate) {
  const result = await evaluate(async () => {
    const { getState, setState } = await import('/src/store.ts');
    const before = getState().executionBudget;
    const budget = { ...before, usedSlots: 0, executionQueued: 1, waitReasons: { fixture: 'provider' } };
    const fetch = window.fetch;
    const status = () => document.querySelector('.resource-pop .resource-wait');
    const trigger = document.querySelector('.resource-trigger');
    const wait = async fn => {
      for (let i = 0; i < 180 && !fn(); i++) await new Promise(resolve => requestAnimationFrame(resolve));
      if (!fn()) throw new Error('resource monitor did not update');
    };
    const metric = bytes => ({ cpu: 0, bytes });
    let active = true, attempts = 0;
    window.fetch = async (input, init) => {
      const path = new URL(input, location.href).pathname;
      if (path === '/api/runtime/resources') return Response.json({
        agents: metric(5.1 * 2 ** 30), terminals: metric(0), harness: metric(488 * 2 ** 20),
        memoryBudgetBytes: 8 * 2 ** 30, totalBytes: 32 * 2 ** 30, freeBytes: 13.4 * 2 ** 30,
        groups: [{ project: 'demo', worktree: null, sessions: [], ...metric(5.1 * 2 ** 30) }],
        accounted: [], workers: { used: 0, limit: 4 }, checks: { used: 0, limit: 1 },
        waiting: 16, executionQueued: +active, acp: [{ provider: 'acpmock', warm: 7, loaded: 8,
          limit: active ? 8 : 9, ...(active && { occupied: 8, waiting: 1, held: { no_session_load: 7 } }) }],
      });
      if (path === '/api/runtime/reclaim-memory') {
        attempts++;
        return Response.json({ releasedConnections: 0, releasedTranscripts: 0 });
      }
      return fetch(input, init);
    };
    try {
      setState({ executionBudget: budget });
      trigger.click();
      await wait(status);
      const text = status().innerText;
      const overlap = status().scrollWidth - status().clientWidth;
      const summary = document.querySelector('.process-limits summary').innerText;
      Array.from(document.querySelectorAll('.resource-actions button')).find(b => b.innerText.includes('Освободить память')).click();
      await wait(() => document.querySelector('.resource-actions [role=status]')?.innerText.includes('Очередь сохранена'));
      // A WebSocket update can release the queue before the next OS sample.
      setState({ executionBudget: { ...budget, executionQueued: 0, waitReasons: {} } });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const stale = !!status();
      active = false;
      document.querySelector('.resource-pop [aria-label="Обновить"]').click();
      await wait(() => !status());
      return { text, summary, attempts, overlap, stale };
    } finally {
      setState({ executionBudget: before });
      window.fetch = fetch;
      if (trigger.ariaExpanded === 'true') trigger.click();
    }
  });
  assert.match(result.text, /8 из 8.*в очереди 1/);
  assert.match(result.text, /восстановить.*7/);
  assert.match(result.text, /Чатов в памяти.*9/);
  assert.match(result.summary, /0 из 4.*в очереди 1/);
  assert.equal(result.stale, false, 'a stale resource sample cannot request more connections after the chat started');
  assert.equal(result.attempts, 1);
  assert.ok(result.overlap <= 1);
}

async function verifyResourceRefresh(_server, evaluate) {
  for (const mode of ['desktop', 'network']) {
    const sample = await evaluate(async mode => {
      const { getState, setState } = await import('/src/store.ts');
      const original = window.fetch;
      const previous = getState().desktop;
      const trigger = document.querySelector('.resource-trigger');
      const panel = () => document.querySelector('.resource-pop');
      const metric = bytes => ({ bytes, cpu: 0 });
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      const until = async (probe, ms) => {
        const deadline = performance.now() + ms;
        while (!probe() && performance.now() < deadline) await wait(40);
        return !!probe();
      };
      let reads = 0, owned = 0, aborted = false, finish;
      const stalled = new Promise(resolve => { finish = resolve; });
      const current = () => panel()?.querySelector('.resource-memory')?.innerText || '';
      const reload = () => panel()?.querySelector('[aria-label="Обновить"]').click();
      window.fetch = async (input, init) => {
        if (new URL(input, location.href).pathname !== '/api/runtime/resources') return original(input, init);
        const n = ++reads;
        if (mode === 'network' && n === 2) {
          await new Promise((_, reject) => init.signal.addEventListener('abort', () => {
            aborted = true;
            reject(new TypeError('cancelled'));
          }, { once: true }));
        }
        return Response.json({
          harness: metric(0), agents: metric(n * 2 ** 30), terminals: metric(0),
          memoryUsedBytes: n * 2 ** 30, memoryBudgetBytes: 12 * 2 ** 30,
          totalBytes: 32 * 2 ** 30, freeBytes: 14 * 2 ** 30, groups: [], accounted: [],
          workers: { used: 1, limit: 4 }, checks: { used: 0, limit: 1 }, waiting: 0, executionQueued: 0, acp: [],
        });
      };
      if (mode === 'desktop') setState({ desktop: { ...previous, resourceMetrics: async () => {
        if (++owned === 2) await stalled;
        return metric(100 * 2 ** 20);
      } } });
      try {
        trigger.click();
        if (!await until(() => reads === 1 && current(), 1800)) throw new Error('resource panel unavailable');
        const prior = current();
        reload();
        if (mode === 'desktop') {
          const fresh = await until(() => current() && current() !== prior, 1700);
          // A started request is not a rendered sample. Release the old IPC only after the new reading is visible.
          const second = current();
          const resumed = await until(() => reads >= 3 && current() && current() !== second && current() !== prior, 4750);
          const beforeLate = current();
          finish();
          await wait(100);
          return { fresh, resumed, latestKept: current() === beforeLate };
        }
        const warning = await until(() => panel()?.innerText.includes('Данные не обновились'), 14500);
        const resumed = await until(() => reads >= 3 && current() && current() !== prior, 4700);
        return { warning, resumed, aborted, cleared: !panel()?.innerText.includes('Данные не обновились') };
      } finally {
        if (trigger.ariaExpanded === 'true') trigger.click();
        finish();
        window.fetch = original;
        setState({ desktop: previous });
      }
    }, mode);
    if (mode === 'desktop') assert.deepEqual(sample, { fresh: true, resumed: true, latestKept: true });
    else assert.deepEqual(sample, { warning: true, resumed: true, aborted: true, cleared: true });
  }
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
