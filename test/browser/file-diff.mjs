// node test/browser/file-diff.mjs [--baseline]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from '../helpers.js';

const baseline = process.argv.includes('--baseline');
const root = tmpDir('harness-file-diff-');
const cwd = makeRepo(path.join(root, 'fixture'));
const profile = path.join(root, 'chrome');
const file = 'target.txt';
const target = (change) => Array.from({ length: 7200 }, (_, i) =>
  `row ${i} ${i % 24 < 12 ? change : 'same'} ${'constant suffix '.repeat(7)}\n`).join('');
const bulk = (change) => Array.from({ length: 120 }, (_, i) => `row ${i} ${change} ${'bulk '.repeat(18)}\n`).join('');
const write = (name, value) => fs.writeFile(path.join(cwd, name), value);
// All revisions have the same size. Avoid truncating a Windows fixture while Git is reading it.
const reviseTarget = async version => {
  const dst = path.join(cwd, file);
  const contents = target(version);
  assert.equal((await fs.stat(dst)).size, Buffer.byteLength(contents));
  await fs.writeFile(dst, contents, { flag: 'r+' });
};
let app;
let chrome;
let socket;
try {
  await write(file, target('old'));
  const paths = Array.from({ length: 150 }, (_, i) => `changed-${i}.txt`);
  await Promise.all(paths.map((name) => write(name, bulk('old'))));
  gitIn(cwd, 'add', '-A');
  gitIn(cwd, 'commit', '-qm', 'fixture baseline');
  await write(file, target('v01'));
  await Promise.all(paths.map((name) => write(name, bulk('new'))));
  await Promise.all(Array.from({ length: 25 }, (_, i) => write(`untracked-${i}.txt`, bulk('new'))));
  app = await startTestServer({
    user: { setupDone: true },
    mcpServers: { sourcecontrol: {
      enabled: true, transport: 'stdio', command: process.execPath,
      args: ['scripts/mock-mcp.js', '--fixtures', 'test/fixtures', '--server', 'sourcecontrol'],
    } },
    integrations: { pr: { enabled: true, refreshSec: 0 } },
  }, { dev: true });
  gitIn(cwd, 'remote', 'add', 'origin', path.join(root, 'PROJ', 'fixture.git'));
  assert.equal((await app.api('POST', '/api/workspaces', { path: cwd })).status, 200);

  const request = async (targetPath) => {
    const query = new URLSearchParams({ cwd, ...(targetPath ? { path: targetPath } : {}) });
    const start = performance.now();
    const response = await fetch(app.srv.url + '/api/git/diff?' + query, {
      headers: { 'x-harness-token': app.srv.token },
    });
    const body = await response.text();
    assert.equal(response.status, 200, body.slice(0, 300));
    return { ms: Math.round(performance.now() - start), bytes: Buffer.byteLength(body) };
  };
  console.log('HTTP', JSON.stringify({ scoped: await request(file), full: await request() }));

  chrome = spawn(process.env.HARNESS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-background-networking', '--disable-component-update', '--disable-extensions',
    '--no-first-run', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let chromeError;
  chrome.on('error', (e) => { chromeError = e; });
  const port = await waitFor(async () => {
    if (chromeError) throw chromeError;
    return fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').then((s) => s.trim().split(/\r?\n/)[0], () => null);
  }, { what: 'isolated Chromium', timeout: 15000 });
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  socket = new WebSocket(tabs.find((tab) => tab.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let seq = 0;
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    const received = ({ data }) => {
      const reply = JSON.parse(data);
      if (reply.id !== id) return;
      clearTimeout(timer);
      socket.removeEventListener('message', received);
      if (reply.error) reject(new Error(reply.error.message));
      else resolve(reply.result);
    };
    const timer = setTimeout(() => {
      socket.removeEventListener('message', received);
      reject(new Error(method + ' timed out'));
    }, 10000);
    socket.addEventListener('message', received);
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  await call('Page.navigate', { url: app.srv.url });
  await waitFor(() => evaluate('!!document.querySelector("nav")').catch(() => false), { what: 'application loaded', timeout: 30000 });
  await evaluate(`Promise.all([import('/src/store.ts'), import('/src/lib/git.ts')]).then(([store, git]) => {
    window.fixture = { store, git, tab: { kind: 'diff', cwd: ${JSON.stringify(cwd)}, path: ${JSON.stringify(file)} } };
  })`);
  await waitFor(() => evaluate('window.fixture.store.getState().loaded'), { what: 'workspace loaded' });
  await evaluate('fixture.store.setState({ panel: false }); fixture.store.openWorktreeOverview(fixture.tab.cwd)');
  await waitFor(() => evaluate('!!fixture.store.getState().git[fixture.store.wtKey(fixture.tab.cwd)]?.status'), { what: 'initial status' });
  // A progressive preview still owes one stats request. Measure only requests made by the viewer.
  if (!baseline) await waitFor(() => evaluate('!!fixture.store.getState().git[fixture.store.wtKey(fixture.tab.cwd)]?.status?.totals'),
    { what: 'initial line counts' });
  // Inline deletions have a separate .view-lines zone before the new text.
  const visible = baseline ? '.tabpanel:not([hidden]) .diff-table [data-k="add"]'
    : '.tabpanel:not([hidden]) .comparison-monaco[data-changes] .modified:has(.view-line)';
  if (!baseline) assert.equal(await evaluate("performance.getEntriesByType('resource').some(e => /monaco-editor|compareEditor/.test(e.name))"), false);
  const snapshot = () => evaluate(`performance.getEntriesByType('resource').map(e => {
    const u = new URL(e.name);
    const path = u.searchParams.get('path');
    return { route: u.pathname + (path ? '?path=' + path : ''), ms: Math.round(e.duration), bytes: e.decodedBodySize };
  }).filter(e => /^\\/api\\/git\\/(status|diff|pr-status)/.test(e.route))`);
  const open = async () => {
    await evaluate(`(() => {
      performance.clearResourceTimings();
      const start = performance.now();
      window.firstRows = null;
      const observer = new MutationObserver(() => {
        if (!document.querySelector(${JSON.stringify(visible)})) return;
        observer.disconnect();
        requestAnimationFrame(() => { window.firstRows = performance.now() - start; });
      });
      observer.observe(document.querySelector('main') ?? document.body,
        { childList: true, subtree: true, attributes: true, attributeFilter: ['data-changes'] });
      fixture.store.openTab(fixture.tab);
    })()`);
    const value = await waitFor(() => evaluate('window.firstRows'), { what: 'first diff rows', timeout: 30000 });
    await pause(1200); // capture follow-on requests after the first paint
    return { firstRowsMs: Math.round(value), requests: await snapshot() };
  };
  const cold = await open();
  await evaluate('fixture.store.closeTab(fixture.tab.cwd, fixture.store.tabKey(fixture.tab))');
  await pause(1200);
  const warm = await open();
  console.log('viewer', JSON.stringify({ cold, warm }));
  const cpu = await evaluate(`Promise.all([import('/src/api.ts'), import('/src/lib/diff.ts')]).then(async ([net, diff]) => {
    const { cwd, path } = fixture.tab;
    const { diff: patch } = await net.api('GET', '/git/diff' + net.qs({ cwd, path }));
    const timings = [];
    for (let i = 0; i < 9; i++) {
      const before = performance.now();
      const [parsed] = diff.parseDiff(patch);
      const parsedAt = performance.now();
      diff.emphasis(parsed.lines, ${baseline ? 'parsed.lines.length' : '400'});
      timings.push([parsedAt - before, performance.now() - parsedAt]);
    }
    return ['parseMs', 'emphasisMs'].map((name, i) => [name, timings.map(t => t[i]).sort((a, b) => a - b)[4]]);
  })`);
  console.log('viewer CPU median', JSON.stringify(Object.fromEntries(cpu)));
  if (!baseline) {
    for (const sample of [cold, warm]) {
      assert.deepEqual(sample.requests.map(({ route }) => route), ['/api/git/diff?path=target.txt']);
    }
    await reviseTarget('v02');
    await evaluate('fixture.git.refreshGit(fixture.tab.cwd)');
    await waitFor(() => evaluate(`document.querySelector(${JSON.stringify(visible)})?.textContent.includes('v02')`), { what: 'fresh scoped diff' });
    await reviseTarget('v03');
    await evaluate('fixture.store.openWorktreeOverview(fixture.tab.cwd)');
    await waitFor(() => evaluate('!!document.querySelector(".wt-home")'), { what: 'diff deactivated' });
    await evaluate('fixture.store.openTab(fixture.tab)');
    await waitFor(() => evaluate(`document.querySelector(${JSON.stringify(visible)})?.textContent.includes('v03')`), { what: 'fresh diff on reopen' });
    await reviseTarget('v04');
    await evaluate(`Array.from(document.querySelectorAll('.tabpanel:not([hidden]) .git-diff-view button'))
      .find(button => button.dataset.tip === 'Обновить изменения').click()`);
    await waitFor(() => evaluate(`document.querySelector(${JSON.stringify(visible)})?.textContent.includes('v04')`), { what: 'fresh diff on manual refresh' });
    console.log('Passed: scoped requests and revalidation after Git refresh, reopen and manual refresh');

    await call('Emulation.setDeviceMetricsOverride', { width: 1300, height: 760, deviceScaleFactor: 1, mobile: false });
    const button = label => evaluate(`document.querySelector('.file-comparison button[aria-label="${label}"]').click()`);
    const comparison = () => evaluate(`(() => {
      const root = document.querySelector('.tabpanel:not([hidden]) .file-comparison');
      if (!root) return null;
      const rail = root.querySelector('.diffOverview')?.getBoundingClientRect();
      const body = root.querySelector('.comparison-body');
      return { area: root.clientHeight - body.clientHeight, count: Number(root.querySelector('.comparison-monaco').dataset.changes),
        panes: root.querySelector('.monaco-diff-editor.side-by-side') ? 2 : 1,
        rail: rail && { x: rail.right - 4, y: rail.bottom - 4 },
        top: Number(root.querySelector('.modified .line-numbers')?.textContent), overflow: root.scrollWidth - root.clientWidth };
    })()`);
    await waitFor(async () => (await comparison())?.count === 300, { what: 'all changes in the full file' });
    const first = await comparison();
    assert.ok(first.area <= 40 && !first.overflow, 'a single compact bar leaves the comparison at full height');
    await button('Следующее изменение');
    await waitFor(async () => (await comparison())?.top > first.top, { what: 'next change' });
    await button('Сравнивать рядом');
    await waitFor(async () => (await comparison())?.panes === 2, { what: 'side by side comparison' });
    const { rail } = await comparison();
    assert.ok(rail);
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...rail, button: 'left', clickCount: 1 });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...rail, button: 'left', clickCount: 1 });
    await waitFor(async () => (await comparison())?.top > 6900, { what: 'last marker in a large comparison' });
    const last = await comparison();
    await button('Открыть вкладку файла');
    await waitFor(() => evaluate("!!document.querySelector('.tabpanel:not([hidden]) button[aria-label=\"Вернуться к сравнению\"]')"), { what: 'source file tab' });
    await evaluate("document.querySelector('.tabpanel:not([hidden]) button[aria-label=\"Вернуться к сравнению\"]').click()");
    await waitFor(async () => (await comparison())?.top > last.top - 100, { what: 'return to the same part of the diff' });
    console.log('Passed: full-height comparison, navigation and source tab round trip');

    // The minimum desktop window at 125% zoom leaves a viewport of 720 × 480 CSS pixels.
    await call('Emulation.setDeviceMetricsOverride', { width: 720, height: 480, deviceScaleFactor: 1.25, mobile: false });
    await evaluate("fixture.store.openDialog({ kind: 'pr', cwd: fixture.tab.cwd, base: 'main' })");
    await waitFor(() => evaluate("document.querySelector('.pr-source')?.textContent.includes('develop')"), { what: 'PR source' });
    await evaluate("document.querySelector('.pr-branches button').click()");
    await waitFor(() => evaluate("!!document.querySelector('.branch-ref-menu [role=option]')"), { what: 'target branches' });
    await waitFor(() => evaluate(`(() => {
      const rect = s => document.querySelector(s).getBoundingClientRect();
      const field = rect('.pr-branches button'), menu = rect('.branch-ref-menu');
      return rect('.dialog-actions').bottom <= rect('dialog[open]').bottom &&
        Math.abs(menu.left - field.left) < 2 && Math.abs(menu.width - field.width) < 2 && menu.bottom <= innerHeight;
    })()`), { what: 'PR actions fit without scrolling and menu aligns with target' });
    assert.ok(await evaluate(`![...document.querySelectorAll('.branch-ref-menu [role=option]')].some(o => o.textContent === 'develop')`));
  }
} finally {
  socket?.close();
  chrome?.kill();
  if (app) await app.close();
  rmrf(root);
}
