// Run after npm run build -- --mode verification. HARNESS_TEST_CHROME selects the executable.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from '../test/helpers.js';
import { historyFixture, isolated, measure, p95 } from './perf-server.mjs';

const root = tmpDir('harness-ui-perf-');
process.env.HARNESS_USER_SETTINGS = path.join(root, 'absent-settings.json');
const profile = path.join(root, 'profile');
const repos = [];
let chrome, socket, app;
try {
  for (let i = 0; i < 10; i++) {
    const repo = makeRepo(path.join(root, 'projects', 'p' + i));
    const linked = path.join(root, 'linked-' + i);
    gitIn(repo, 'worktree', 'add', '-q', '-b', 'linked', linked);
    repos.push(repo, linked);
  }
  const cwd = repos[0];
  const history = historyFixture(root, repos);
  const argv = path.join(root, 'mock.jsonl');
  process.env.MOCK_AGENT_ARGV_FILE = argv;
  app = await startTestServer({ ...isolated, agents: { ...isolated.agents, mock: { history, maxStarting:8, firstEventTimeoutMs:300000 } },
    sessions:{autoArchiveDays:0}, orchestration: { maxActiveWorkers:8, maxWorkersPerTask:8 }, integrations: { pr: { enabled: false } }, shell: { command: process.execPath, args: ['-e',
      "process.stdin.on('data',()=>{for(let i=0;i<100;i++) console.log('synthetic-terminal-line-'+i)})"] },
    workspaces: { root: path.dirname(cwd), repos: repos.filter((_,i) => i % 2 === 0) } });
  const api = async (method, route, body, headers) => {
    const r = await app.api(method, route, body, headers);
    assert.ok(r.status < 300, route + ' ' + JSON.stringify(r.body));
    return r.body;
  };
  const long = await api('POST', '/api/history/mock/record-0-0/continue', { cwd });
  assert.equal((await api('GET', '/api/sessions/' + long.id + '/messages')).length, 10000);
  const ids = [long.id];
  for (let i = 0; i < 23; i++) ids.push((await api('POST','/api/sessions', { kind:'chat', agent:'mock', cwd, title:'Bench ' + i })).id);
  const term = await api('POST','/api/sessions',{ kind:'terminal', cwd });
  ids.push(term.id);
  for (let i = 0; i < 5; i++) {
    const worker = await api('POST','/api/agent/worker_start', { spec:'#silent 240000 worker ' + i, approvalMode:'plan', worktree:'current', title:'Synthetic ' + i },
      { 'x-harness-session':ids[1] });
    ids.push(worker.id || worker.sessionId);
  }
  assert.ok(ids.length === 30 && ids.every(Boolean));
  await waitFor(async () => (await api('GET','/api/state')).sessions.filter(s => ids.slice(-5).includes(s.id) && s.pid).length === 5,
    { timeout:90000, what:'five running mock workers' });
  chrome = spawn(process.env.HARNESS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new','--disable-background-networking','--disable-extensions','--disable-sync','--no-first-run',
    '--disable-component-update','--remote-debugging-port=0','--window-size=1440,900','--user-data-dir=' + profile,'about:blank'
  ], { stdio:'ignore', windowsHide:true });
  let chromeError;
  chrome.on('error', e => { chromeError = e; });
  const marker = await waitFor(async () => {
    if (chromeError) throw chromeError;
    return fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8').catch(() => null);
  });
  const targets = await (await fetch('http://127.0.0.1:' + marker.split(/\r?\n/)[0] + '/json/list')).json();
  socket = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  const listeners = new Map(), ws = { received:0, sent:0, bytesIn:0, bytesOut:0, terminalBytes:0 };
  let sequence = 0;
  socket.onmessage = ({ data }) => {
    const m = JSON.parse(data); listeners.get(m.id)?.(m);
    if (!m.method?.startsWith('Network.webSocketFrame') || !m.params.response) return;
    const inbound = m.method.endsWith('Received'), payload = m.params.response.payloadData;
    ws[inbound ? 'received':'sent']++;
    ws[inbound ? 'bytesIn':'bytesOut'] += Buffer.byteLength(payload);
    if (inbound && payload.includes('synthetic-terminal-line-')) ws.terminalBytes += Buffer.byteLength(payload);
  };
  await new Promise((resolve,reject) => { socket.onopen = resolve; socket.onerror = reject; });
  function call(method, params = {}) {
    return new Promise((resolve,reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { listeners.delete(id); reject(Error(method + ' timeout')); }, 30000);
      listeners.set(id, m => { clearTimeout(timer); listeners.delete(id); if (m.error) reject(Error(m.error.message)); else resolve(m.result); });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression) {
    const res = await call('Runtime.evaluate',{ expression, awaitPromise:true, returnByValue:true });
    if (res.exceptionDetails) throw Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  }
  const nav = { view:{kind:'wt',cwd}, wt:{ bench:{ cwd, tabs:ids.map(id => ({kind:'session',id})),active:'s:'+long.id } },
    sidebar:false,panel:false };
  const setup = () => {
    window.counts = { commits:0, componentRenders:0 };
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber:true, inject:() => 1,
      onCommitFiberRoot(_, root) {
        window.counts.commits++;
        // React function component fibers with PerformedWork in the committed tree.
        function visit(f) {
          if (f.tag === 0 && (f.flags & 1)) window.counts.componentRenders++;
          if (f.child !== f.alternate?.child) for (let c = f.child; c; c = c.sibling) visit(c);
        }
        visit(root.current);
      }, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {},
    };
    window.WebSocket = class extends WebSocket { constructor(...args) { super(...args); window.appSocket=this; } };
  };
  await call('Page.enable');
  await call('Network.enable');
  await call('Performance.enable');
  const slowdown = Number(process.env.HARNESS_TEST_CPU_RATE || 1);
  if (Number.isFinite(slowdown) && slowdown > 1 && slowdown <= 20) {
    await call('Emulation.setCPUThrottlingRate', { rate: slowdown });
    await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    console.log('cpuSlowdown', slowdown);
  }
  await call('Page.addScriptToEvaluateOnNewDocument', { source: '(' + setup + ')()' });
  console.log('chrome', (await call('Browser.getVersion')).product);
  const selector = '.tabpanel:not([hidden]) .composer-input';
  // Set both persisted locations on the benchmark origin before the app starts.
  await call('Page.navigate', { url:app.srv.url+'/api/health' });
  await waitFor(() => evaluate('location.pathname === "/api/health"').catch(() => false));
  await evaluate('localStorage.setItem("harness.ui.v2",'+JSON.stringify(JSON.stringify(nav))+');sessionStorage.setItem("harness.ui.navigation",'+JSON.stringify(JSON.stringify(nav))+')');
  const openSamples = [];
  for (let i=0;i<5;i++) {
    const t = performance.now();
    await call('Page.navigate',{url:app.srv.url});
    await waitFor(async () => evaluate('document.querySelectorAll(".tab-select").length===30 && document.body.innerText.includes("Synthetic message 9999")').catch(() => false),{interval:20,timeout:30000,what:'long transcript visible'});
    openSamples.push(performance.now()-t);
  }
  console.log('navigationMs', { first:openSamples[0], reloadP95:p95(openSamples.slice(1)) });
  // Switching away releases a long page, while its first visible message stays the reading position on return.
  const readingPosition = () => {
    const scroller = document.querySelector('.tabpanel:not([hidden]) .chat-scroll');
    const top = scroller.getBoundingClientRect().top;
    const row = [...scroller.querySelectorAll('[data-mid]')].find(el => el.getBoundingClientRect().bottom > top);
    return row && { id: row.dataset.mid, offset: Math.round(row.getBoundingClientRect().top - top) };
  };
  const position = () => evaluate('(' + readingPosition + ')()');
  await evaluate('document.querySelector(".tabpanel:not([hidden]) .chat-scroll").scrollTop = 1600');
  await pause(250);
  const anchor = await position();
  assert.ok(anchor?.id);
  await evaluate('document.querySelectorAll(".tab-select")[1].click()');
  await waitFor(() => evaluate('document.querySelectorAll(".tabpanel[hidden] .msg-wrap").length === 0'), { what:'hidden long transcript released' });
  await evaluate('document.querySelectorAll(".tab-select")[0].click()');
  await waitFor(async () => {
    const current = await position();
    return current?.id === anchor.id && Math.abs(current.offset - anchor.offset) <= 2;
  }, { what:'same transcript row and offset after returning' });
  // Visit every tab, then return to the editable coordinator chat.
  const switches = [];
  for (let i=0;i<=31;i++) switches.push(await evaluate('(async()=>{const t=performance.now();document.querySelectorAll(".tab-select")['+(i%30)+'].click();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));return performance.now()-t})()'));
  console.log('tabSwitchP95Ms',p95(switches));
  await waitFor(() => evaluate('!!document.querySelector(".term-host canvas,.term-host .xterm")'));
  await evaluate('document.querySelector('+JSON.stringify(selector)+').focus()');
  const idleStart = await evaluate('({...counts})');
  await pause(5000);
  const idleEnd = await evaluate('({...counts})');
  console.log('idle5s',{ commits:idleEnd.commits-idleStart.commits, componentRenders:idleEnd.componentRenders-idleStart.componentRenders });
  const before = { ...ws };
  const input = [];
  const metrics = async () => (await call('Performance.getMetrics')).metrics.find(m=>m.name==='TaskDuration').value;
  const cpu = await metrics(), trace = path.join(root,'git.trace');
  process.env.GIT_TRACE2_EVENT = trace;
  const pressure = await measure(20, async () => {
    const git = Promise.all(Array.from({ length: 8 }, () => api('GET','/api/git/status?cwd='+encodeURIComponent(cwd))));
    await evaluate('appSocket.send('+JSON.stringify(JSON.stringify({t:'term.in',id:term.id,data:'burst\r'}))+')');
    const t = performance.now();
    await call('Input.insertText',{text:'x'});
    await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
    input.push(performance.now()-t);
    await git;
  });
  await waitFor(()=>Promise.resolve(ws.terminalBytes>before.terminalBytes));
  assert.equal(await evaluate('document.querySelector('+JSON.stringify(selector)+').value'), 'x'.repeat(20));
  const counts = await evaluate('({...counts})');
  assert.ok(counts.commits>0 && counts.componentRenders>0);
  const gitStarts=(await fs.readFile(trace,'utf8')).trim().split('\n').map(JSON.parse).filter(e=>e.event==='start').length;
  console.log('composerAndGit',{...pressure,inputP95Ms:p95(input), gitStarts, rendererTaskMs:Math.round(((await metrics())-cpu)*1000),
    commits:counts.commits-idleEnd.commits, componentRenders:counts.componentRenders-idleEnd.componentRenders,
    ws:Object.fromEntries(Object.keys(ws).map(k=>[k,ws[k]-before[k]])), mockProcesses:(await fs.readFile(argv,'utf8')).trim().split('\n').length });
} finally {
  delete process.env.GIT_TRACE2_EVENT;
  delete process.env.MOCK_AGENT_ARGV_FILE;
  socket?.close();
  chrome?.kill();
  if (app) await app.close();
  rmrf(root);
}
