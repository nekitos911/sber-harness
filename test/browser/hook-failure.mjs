// Run with node test/browser/hook-failure.mjs. Set HARNESS_HOOK_SHOTS to save cropped screenshots.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { CODE_ROOT } from '../../server/config.js';
import { startTestServer } from '../helpers.js';

delete process.env.CONSOLE_MCP_SETTINGS;
delete process.env.CONSOLE_MCP_SECRETS;
delete process.env.HARNESS_MCP_SECRETS;
process.env.HARNESS_USER_SETTINGS = path.join(os.tmpdir(), 'harness-hook-unconfigured.json');
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-hook-browser-'));
const chromePath = process.env.HARNESS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const app = await startTestServer({
  user: { setupDone: true },
  agents: {
    mock: { firstEventTimeoutMs: 60000 },
    acpmock: { launcher: 'mock', transport: 'acp', command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')] },
  },
}, { dev: true });
const chrome = spawn(chromePath, [
  '--headless=new', '--disable-background-networking', '--disable-component-update', '--disable-sync',
  '--disable-extensions', '--no-default-browser-check', '--no-first-run', '--remote-debugging-port=0',
  '--user-data-dir=' + profile, 'about:blank',
], { stdio: 'ignore', windowsHide: true });
let chromeError;
chrome.on('error', (error) => { chromeError = error; });

async function until(label, probe) {
  for (let tryNumber = 0; tryNumber < 100; tryNumber++) {
    if (chromeError) throw chromeError;
    const value = await probe().catch(() => null);
    if (value) return value;
    await pause(100);
  }
  throw new Error('Timed out: ' + label);
}

let socket;
try {
  const marker = await until('isolated Chromium', () => fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8'));
  const [port] = marker.trim().split(/\r?\n/);
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  socket = new WebSocket(tabs.find((tab) => tab.type === 'page').webSocketDebuggerUrl);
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
    const timeout = setTimeout(() => { listeners.delete(id); reject(new Error(method + ' timed out')); }, 5000);
    listeners.set(id, (reply) => {
      clearTimeout(timeout);
      listeners.delete(id);
      if (reply.error) reject(new Error(reply.error.message));
      else resolve(reply.result);
    });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const reply = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value;
  };
  const key = async (name, virtualKey, { text, modifiers = 0, code = name } = {}) => {
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code, windowsVirtualKeyCode: virtualKey, modifiers, ...(text !== undefined ? { text } : {}) });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: virtualKey, modifiers });
  };
  const enter = (modifiers = 0) => key('Enter', 13, { text: '\r', modifiers });
  const width = (pixels) => call('Emulation.setDeviceMetricsOverride', { width: pixels, height: 900, deviceScaleFactor: 1, mobile: false });

  const open = async (id) => {
    await until('chat state', () => evaluate('import("/src/store.ts").then((s) => s.getState().sessions.some((x) => x.id === ' + JSON.stringify(id) + '))'));
    await evaluate('import("/src/store.ts").then((s) => { s.setState({ sidebar: false, panel: false }); s.openSession(' + JSON.stringify(id) + '); })');
  };
  const cwd = path.join(app.dataDir, 'hook-fixture');
  await fs.mkdir(cwd);
  const chat = (await app.api('POST', '/api/sessions', { kind: 'chat', cwd, agent: 'acpmock', prompt: '#hooktimeout', title: 'Проверка хука' })).body;
  await until('real ACP timeout', async () => {
    const { body } = await app.api('GET', '/api/sessions/' + chat.id + '/messages');
    return body.find((m) => m.kind === 'error' && m.text.includes('hook-execution-response'));
  });
  const extra = (await app.api('POST', '/api/sessions', { kind: 'chat', cwd, agent: 'mock', title: 'Диагностика' })).body;
  await width(1440);
  await call('Page.navigate', { url: app.srv.url });
  await open(chat.id);
  const dock = '.tabpanel:not([hidden]) .chat-bottom .chat-failure';
  const warning = '.tabpanel:not([hidden]) .hook-card[data-hook-kind=warning]';
  await until('fatal dock and nonfatal retry notice', () => evaluate('!!document.querySelector("' + dock + ' .hook-heading") && !!document.querySelector("' + warning + ' [role=note]")'));
  assert.equal(await evaluate('document.querySelectorAll(".tabpanel:not([hidden]) [data-hook-kind=error]").length'), 0);
  assert.match(await evaluate('document.querySelector("' + warning + '").textContent'), /Харнесс повторит ход/u);
  const setTheme = async (theme) => {
    await evaluate('import("/src/store.ts").then((store)=>store.setState({theme:' + JSON.stringify(theme) + '}))');
    await until(theme + ' theme', () => evaluate('document.documentElement.dataset.theme === ' + JSON.stringify(theme)));
  };
  const screenshot = async (selector, name) => {
    if (!process.env.HARNESS_HOOK_SHOTS) return;
    const dir = path.resolve(process.env.HARNESS_HOOK_SHOTS);
    await fs.mkdir(dir, { recursive: true });
    const node = 'document.querySelector(' + JSON.stringify(selector) + ')';
    await evaluate(node + '.scrollIntoView({block:"center", behavior:"instant"})');
    await until('visible screenshot target', () => evaluate('(() => { const el = ' + node + '; const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + 12, r.y + r.height / 2)); })()'));
    await evaluate('Promise.all(' + node + '.getAnimations({subtree:true}).filter(a => a.effect.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})))');
    const clip = await evaluate('(() => { const r = ' + node + '.getBoundingClientRect(); return { x: Math.max(0, Math.floor(r.x) - 5), y: Math.max(0, Math.floor(r.y) - 5), width: Math.min(innerWidth, Math.ceil(r.right) + 5) - Math.max(0, Math.floor(r.x) - 5), height: Math.ceil(r.height) + 10, scale: 1 } })()');
    const data = await call('Page.captureScreenshot', { format: 'png', clip });
    await fs.writeFile(path.join(dir, name + '.png'), Buffer.from(data.data, 'base64'));
  };

  const details = dock + ' .error-details';
  assert.equal(await evaluate('document.querySelector("' + details + '").open'), false);
  await evaluate('document.querySelector("' + details + ' summary").focus()');
  await enter();
  assert.equal(await evaluate('document.querySelector("' + details + '").open'), true);
  assert.match(await evaluate('document.querySelector("' + details + ' pre").textContent'), /Событие: hook-execution-response/u);
  await enter();
  assert.equal(await evaluate('document.querySelector("' + details + '").open'), false);
  await width(330);
  await setTheme('light');
  await open(extra.id);
  await until('structured chat loaded', () => evaluate('import("/src/store.ts").then((s) => !!s.getState().messages[' + JSON.stringify(extra.id) + '])'));
  const envelope = JSON.stringify({ jsonrpc: '2.0', id: 17, error: {
    code: -32603, message: 'Internal error', data: { details: 'Request timed out waiting for hook-execution-response', hookEvent: 'SessionStart', token: 'private-test-token' },
  } });
  const actualNotice = (await app.api('GET', '/api/sessions/' + chat.id + '/messages')).body
    .find((message) => message.kind === 'system' && message.text.includes('hook-execution-response'));
  await evaluate('import("/src/store.ts").then((s) => s.setState((st) => ({ messages: {...st.messages, [' + JSON.stringify(extra.id) + ']: ' +
    JSON.stringify([{ ...actualNotice, sessionId: extra.id }]) + '} })))');
  await until('retry card without failed-session dock', () => evaluate('!!document.querySelector("' + warning + '")'));
  await screenshot(warning, 'hook-retry-light-330');

  const input = [
    { id: 'm_structured', kind: 'error', text: envelope },
    { id: 'm_warning', kind: 'system', text: '⚠ ' + JSON.stringify({ message: 'Канал связи изменён. Работа продолжается.', token: 'private-test-token' }) },
    { id: 'm_notice', kind: 'error', text: JSON.stringify({ error: { message: 'Недостаточно места в контексте модели.', code: 'contextWindowExceeded' } }) },
    { id: 'm_generic', kind: 'error', text: '{ invalid json' },
    { id: 'm_user', kind: 'user', from: 'user', text: envelope },
    { id: 'm_compress', kind: 'user', from: 'user', turn: 2, text: '/compress' },
    { id: 'm_compress_error', kind: 'error', turn: 2, text: 'Нет вывода за 5 с — ход остановлен.\n\nstderr:\n' +
      JSON.stringify({ code: 504, message: 'Upstream timeout', token: 'private-test-token' }) },
  ].map((m) => ({ at: Date.now() - 1000, sessionId: extra.id, from: null, tool: null, turn: 1, ...m }));
  await evaluate('import("/src/store.ts").then((s) => s.setState((st) => ({ sessions: st.sessions.map(session => session.id === ' + JSON.stringify(extra.id) +
    ' ? {...session, launcherId:"gigacode"} : session), messages: {...st.messages, [' + JSON.stringify(extra.id) + ']: ' + JSON.stringify(input) + '} })))');
  const card = '.tabpanel:not([hidden]) .hook-card[data-hook-kind=error]';
  await until('structured hook diagnostic', () => evaluate('document.querySelectorAll("' + card + '").length === 1'));
  assert.match(await evaluate('document.querySelector("[data-mid=m_generic]").textContent'), /invalid json/u);
  assert.equal(await evaluate('!!document.querySelector("[data-mid=m_generic] details")'), false);
  for (const [mid, role] of [['m_warning', 'note'], ['m_notice', 'alert']]) {
    const notice = '[data-mid=' + mid + ']';
    const node = 'document.querySelector("' + notice + '")';
    assert.ok(await evaluate(node + '.querySelector("[role=' + role + '] svg") !== null'));
    assert.equal(await evaluate(node + '.querySelector("details")?.open'), false);
    assert.match(await evaluate(node + '.querySelector("summary").textContent'), /GigaCode/);
    await evaluate(node + '.querySelector("summary").focus()');
    await enter();
    assert.equal(await evaluate(node + '.querySelector("details").open'), true);
    assert.doesNotMatch(await evaluate(node + '.textContent'), /private-test-token/);
    assert.equal(await evaluate(node + '.scrollWidth <= ' + node + '.clientWidth + 1'), true);
    await screenshot(notice, mid + '-light-330');
    await enter();
  }
  const compress = '[data-mid=m_compress_error]';
  assert.equal(await evaluate('document.querySelectorAll("' + compress + '").length'), 1);
  assert.equal(await evaluate('document.querySelector("' + compress + ' details").open'), false);
  const compressDetails = await evaluate('document.querySelector("' + compress + ' pre").textContent');
  assert.match(compressDetails, /Upstream timeout/u);
  assert.doesNotMatch(compressDetails, /private-test-token/u);
  const [, safeJson] = compressDetails.split('stderr:');
  assert.equal(JSON.parse(safeJson).code, 504);
  assert.equal(await evaluate('document.querySelector("' + card + '").textContent.includes("private-test-token")'), false);
  assert.match(await evaluate('document.querySelector("' + card + ' .hook-source").textContent'), /SessionStart/u);
  await evaluate('document.querySelector("' + card + ' summary").focus()');
  await enter();
  const pre = await evaluate('document.querySelector("' + card + ' pre").textContent');
  assert.equal(JSON.parse(pre).data.hookEvent, 'SessionStart');
  await evaluate('Object.defineProperty(navigator, "clipboard", { configurable:true, value:{ writeText: async (text) => { window.copied = text; } } })');
  await key('Tab', 9);
  assert.equal(await evaluate('document.activeElement.tagName'), 'PRE');
  await key('Tab', 9);
  assert.match(await evaluate('document.activeElement.textContent'), /Копировать подробности/u);
  await enter();
  assert.equal(await evaluate('window.copied'), pre);
  for (const pixels of [330, 1440]) {
    await width(pixels);
    for (const theme of ['light', 'dark']) {
      await setTheme(theme);
      const fits = await evaluate('(() => { const c = document.querySelector("' + card + '"); const p = c.querySelector("pre"); return c.getBoundingClientRect().right <= innerWidth && p.scrollWidth <= p.clientWidth + 1 && getComputedStyle(p).whiteSpace === "pre-wrap"; })()');
      assert.ok(fits, 'wrapped diagnostics at ' + pixels + 'px / ' + theme);
    }
  }
  await screenshot(card, 'hook-structured-dark-wide');
  for (const mid of ['m_notice', 'm_warning']) {
    const notice = '[data-mid=' + mid + ']';
    await screenshot(notice, mid + '-closed-dark');
    await evaluate('document.querySelector("' + notice + ' summary").click()');
    await screenshot(notice, mid + '-open-dark');
  }

  const docked = { ...input[0], id: 'm_docked_generic', text: 'Ошибка выполнения\n\nstderr:\nExit Code: 23\nSet-Cookie: id=private-cookie; second=private-value' };
  const id = JSON.stringify(extra.id);
  await evaluate('import("/src/store.ts").then((s) => s.setState((st) => ({ sessions: st.sessions.map((session) => session.id === ' + id +
    ' ? {...session, status:"error"} : session), messages: {...st.messages, [' + id + ']: ' + JSON.stringify([docked]) + '} })))');
  await until('ordinary error docked once with diagnostics', () => evaluate('!!document.querySelector("' + dock + ' .error-details") && !document.querySelector("[data-mid=m_docked_generic]")'));
  const dockedDetails = await evaluate('document.querySelector("' + dock + ' .error-details pre").textContent');
  assert.match(dockedDetails, /Exit Code: 23/u);
  assert.doesNotMatch(dockedDetails, /private-cookie|private-value/u);
  console.log('Hook retry, fatal dock, structured JSON, compress diagnostics, safe copy, keyboard, themes and 330/wide layout passed.');
} finally {
  socket?.close();
  chrome.kill();
  await app.close();
  if (path.dirname(profile) === os.tmpdir() && path.basename(profile).startsWith('harness-hook-browser-')) {
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
}
