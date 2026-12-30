// node test/browser/composer-history.mjs (HARNESS_TEST_CHROME may point to a Chromium executable).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { rmrf, startTestServer, tmpDir, waitFor, waitPidGone } from '../helpers.js';

const root = tmpDir('composer-history-');
const profile = path.join(root, 'profile');
const cwd = path.join(root, 'project');
let chrome, socket, app;
try {
  delete process.env.CONSOLE_MCP_SETTINGS;
  delete process.env.CONSOLE_MCP_SECRETS;
  delete process.env.HARNESS_MCP_SECRETS;
  process.env.HARNESS_USER_SETTINGS = path.join(root, 'no-settings.json');
  await fs.mkdir(cwd);
  await fs.writeFile(path.join(cwd, 'limit-check.txt'), 'fixture');
  app = await startTestServer({
    user: { setupDone: true }, workspaces: { root: cwd, repos: [] },
    agents: { gigacode: { enabled: false }, mock: { userHooks: false, history: { dirs: [] } } },
    integrations: { pr: { enabled: false }, tasks: { enabled: false } },
  }, { dev: true });
  const create = async title => {
    const { status, body } = await app.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, title });
    assert.equal(status, 200);
    return body.id;
  };
  const first = await create('First');
  const second = await create('Second');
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
  await evaluate(async () => {
    window.store = await import('/src/store.ts');
    window.field = () => document.querySelector('.tabpanel:not([hidden]) textarea.composer-input');
  });
  const open = async id => {
    await evaluate(id => window.store.openSession(id), id);
    await waitFor(() => evaluate(id => {
      const el = window.field();
      if (!el?.closest('.chat') || !decodeURIComponent(el.closest('.tabpanel').id).includes('s:' + id)) return false;
      el.focus();
      return document.activeElement === el;
    }, id), { what: 'chat ' + id });
  };
  const key = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) {
      await call('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers });
    }
  };
  const undo = () => key('я', 'KeyZ', 90, 2);
  const redo = () => key('Я', 'KeyZ', 90, 10);
  const insert = text => call('Input.insertText', { text });
  const select = (a, b = a) => evaluate((a, b) => window.field().setSelectionRange(a, b, 'backward'), a, b);
  const state = () => evaluate(() => {
    const el = window.field();
    return { text: el.value, start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection,
      files: el.closest('.composer').querySelectorAll('.draft-file').length,
      pastes: el.closest('.composer').querySelectorAll('.pasted-text-att').length };
  });
  const expectText = async (text, start = text.length, end = start) => {
    const s = await state();
    assert.deepEqual([s.text, s.start, s.end], [text, start, end]);
  };
  const suggestion = async () => {
    await insert('Проверь @lim');
    await waitFor(() => evaluate(() => document.querySelector('.suggest .option')?.textContent.includes('limit-check.txt')),
      { what: 'file completion' });
    await key('Tab', 'Tab', 9);
    await expectText('Проверь @limit-check.txt ');
    await undo();
    await expectText('Проверь @lim');
    await redo();
    await expectText('Проверь @limit-check.txt ');
  };

  // Local File objects and a synthetic paste event leave the system clipboard untouched.
  const attach = async image => {
    await evaluate(image => {
      const file = window.field().closest('.composer').querySelector('input[type=file]');
      const dt = new DataTransfer();
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      dt.items.add(image ? new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], 'pixel.png', { type: 'image/png' })
        : new File(['report'], 'report.txt', { type: 'text/plain' }));
      file.files = dt.files;
      file.dispatchEvent(new Event('change', { bubbles: true }));
    }, image);
    await waitFor(async () => (await state()).files === (image ? 2 : 1), { what: 'attached file' });
  };
  await evaluate(() => window.field().focus());
  const before = (await app.api('GET', '/api/state')).body.sessions.length;
  assert.equal(await evaluate(() => !!window.field().closest('.handoff-box').querySelector('.composer-bar button[aria-label="Приложить файл"]')), true);
  await insert('Окно А');
  const primary = socket;
  const { targetId } = await call('Target.createTarget', { url: app.srv.url, background: true });
  try {
    const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    socket = new WebSocket(tabs.find(tab => tab.id === targetId).webSocketDebuggerUrl);
    await once(socket, 'open');
    await waitFor(() => evaluate(() => document.querySelector('.handoff textarea')?.value === 'Окно А').catch(() => false),
      { what: 'second Home tab' });
    await evaluate(() => { const el = document.querySelector('.handoff textarea'); el.focus(); el.select(); });
    await insert('Окно Б');
    assert.equal(await evaluate(() => document.querySelector('.handoff textarea').value), 'Окно Б');
  } finally {
    if (socket !== primary) socket.close();
    socket = primary;
    await call('Target.closeTarget', { targetId });
  }
  await expectText('Окно А');
  await attach(false);
  assert.match((await state()).text, /^Окно А /);
  await undo();
  await expectText('Окно А');
  await undo();
  await expectText('');
  await attach(false);
  await attach(true);
  const pasteDocument = (text = 'line of a long document\n'.repeat(45)) => evaluate(text => {
    const data = new DataTransfer();
    data.setData('text/plain', text);
    window.field().dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
  await pasteDocument();
  await waitFor(async () => (await state()).pastes === 1);
  assert.equal((await app.api('GET', '/api/state')).body.sessions.length, before, 'a picker never starts a chat');
  await undo();
  await undo();
  await undo();
  await expectText('');
  await redo();
  assert.equal((await state()).files, 1);
  await undo();
  await evaluate(() => window.field().focus());
  await suggestion();
  await select(0, (await state()).text.length);
  await pasteDocument();
  const marker = (await state()).text;
  await select(0, 4);
  await insert('замена');
  await expectText('замена');
  assert.equal((await state()).pastes, 0);
  await undo();
  await expectText(marker, 0, 4);
  await select(marker.length);
  await insert(' ' + marker);
  await expectText(marker + ' ' + marker);
  await evaluate(() => document.querySelector('.handoff .pasted-text-att .att-x').click());
  assert.equal((await state()).pastes, 0, 'remove all occurrences of the same paste');
  await select(0, (await state()).text.length);
  await insert(marker);
  assert.equal((await state()).pastes, 0, 'typing a removed label must not restore its contents');
  await undo();
  await pasteDocument('[Файл №1] ' + marker);
  assert.equal((await state()).pastes, 0, 'pasting old labels must not restore their contents');
  assert.match((await state()).text, /«Файл №1» «Вставленный текст №\d+»/);
  await undo();
  await undo();
  assert.equal((await state()).pastes, 1);
  await evaluate(() => {
    const request = window.fetch;
    window.clipboardGitCalls = [];
    window.fetch = (...args) => {
      const url = new URL(args[0]?.url ?? args[0], location.href);
      if (url.pathname === '/api/git/status' && /attachments[\\/]clipboard/.test(url.searchParams.get('cwd'))) window.clipboardGitCalls.push(url.pathname);
      return request(...args);
    };
    document.querySelector('.handoff .pasted-text-chip').click();
  });
  await evaluate(() => [...document.querySelectorAll('[role=menuitem]')].find(el => el.textContent.trim() === 'Открыть во вкладке').click());
  await waitFor(() => evaluate(() => document.querySelector('.cm-content[contenteditable=false]')?.textContent.includes('line of a long document')),
    { what: 'read-only preview of an unsent Home paste' });
  assert.equal((await app.api('GET', '/api/state')).body.sessions.length, before, 'preview never starts a chat');
  assert.deepEqual(await evaluate(() => window.clipboardGitCalls), [], 'an attachment preview has no Git repository');
  assert.equal(await evaluate(() => !!document.querySelector('#workspace-panel, [aria-label="Панель файлов и изменений"]')), false);
  await open(first);
  await evaluate(() => document.querySelector('.tabpanel:not([hidden]) .chat-starters .handoff-example').click());
  const starter = await state();
  assert.ok(starter.text);
  await undo();
  await expectText('');
  await redo();
  assert.deepEqual(await state(), starter);
  await undo();
  await suggestion();
  await open(second);
  for (const ch of 'abc') await insert(ch);
  await key('z', 'KeyZ', 90, 2);
  await expectText('');
  await key('н', 'KeyY', 89, 2);
  await expectText('abc');
  await select(1, 3);
  await insert('д');
  await insert('а');
  await expectText('aда');
  await undo();
  await expectText('abc', 1, 3);
  assert.equal((await state()).direction, 'backward');
  await redo();
  await expectText('aда');
  await undo();
  await insert('!');
  await redo();
  await expectText('a!');
  await open(first);
  await undo();
  await expectText('Проверь @lim');
  await redo();
  await expectText('Проверь @limit-check.txt ');

  const plain = () => evaluate(id => window.store.getState().drafts[id], first);
  await attach(false);
  const withFile = await state();
  const nativeHistory = inputType => evaluate(type => window.field().dispatchEvent(
    new InputEvent('beforeinput', { inputType: type, bubbles: true, cancelable: true })), inputType);
  assert.equal(await nativeHistory('historyUndo'), false);
  await expectText('Проверь @limit-check.txt ');
  assert.equal(await nativeHistory('historyRedo'), false);
  assert.deepEqual(await state(), withFile);
  await attach(true);
  const withBoth = await state();
  assert.match(await plain(), /\[Файл №2\].*\[Изображение №1\]/);
  await undo();
  assert.deepEqual(await state(), withFile);
  await undo();
  await expectText('Проверь @limit-check.txt ');
  await redo();
  await redo();
  assert.deepEqual(await state(), withBoth);
  await evaluate(() => window.field().closest('.composer').querySelector('.att-x').click());
  assert.equal((await state()).files, 1);
  await undo();
  assert.deepEqual(await state(), withBoth);
  const imageEnd = withBoth.text.lastIndexOf(']') + 1;
  await select(imageEnd);
  await key('Backspace', 'Backspace', 8);
  assert.match(await plain(), /\[Файл №1\]/);
  assert.equal((await state()).files, 1);
  await undo();
  await expectText(withBoth.text, imageEnd);
  assert.equal((await state()).files, 2);
  await select(0, withBoth.text.length);
  await insert('замена');
  assert.equal((await state()).files, 0);
  await undo();
  await expectText(withBoth.text, 0, withBoth.text.length);
  assert.equal((await state()).files, 2);
  await select(withBoth.text.length);
  await evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', 'б'.repeat(4100));
    window.field().dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  const pasted = await state();
  assert.equal(pasted.pastes, 1);
  assert.ok(pasted.text.endsWith('[Вставленный текст №1]'));
  await undo();
  assert.deepEqual(await state(), withBoth);
  await redo();
  assert.deepEqual(await state(), pasted);
  await key('Backspace', 'Backspace', 8);
  assert.deepEqual(await state(), withBoth);
  await undo();
  assert.deepEqual(await state(), pasted);
  await key('Enter', 'Enter', 13);
  await waitFor(async () => (await state()).text === '', { what: 'submitted draft' });
  await undo();
  await redo();
  await expectText('');
  assert.equal((await state()).files + (await state()).pastes, 0);
  const submitted = await waitFor(async () => {
    const response = await app.api('GET', '/api/sessions/' + first + '/messages');
    return response.body.find(m => m.kind === 'user');
  }, { what: 'delivered message' });
  assert.match(submitted.displayText, /\[Файл №2\].*\[Изображение №1\].*\[\[harness-paste:.*\]\]\s+Вложения:\s+1\. .*pixel\.png\s+2\. .*report\.txt/);
  assert.equal(submitted.text, submitted.displayText.replace(/\[\[harness-paste:.*\]\]/, 'б'.repeat(4100)));
  // Simulate a platform applying its own undo without a cancellable beforeinput.
  await evaluate(() => {
    const el = window.field();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, 'old message');
    el.dispatchEvent(new InputEvent('input', { inputType: 'historyUndo', bubbles: true }));
  });
  await expectText('');
  await insert('новое');
  await undo();
  await undo();
  await expectText('');

  await open(second);
  await expectText('a!');
  const compose = text => call('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
  await compose('に');
  await compose('日本');
  assert.equal(await evaluate(() => window.field().dispatchEvent(new KeyboardEvent('keydown', {
    code: 'KeyZ', key: 'z', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true,
  }))), true);
  await insert('日本');
  await expectText('a!日本');
  await undo();
  await expectText('a!');
  await redo();
  await expectText('a!日本');
  // The command palette can update the store after focus has left the composer.
  await select(1, 3);
  await evaluate(id => {
    window.field().blur();
    window.store.setDraft(id, 'a!日本\n@docs/readme.md ');
    window.field().focus();
  }, second);
  await undo();
  await expectText('a!日本', 1, 3);
  await redo();
  const beforeUpload = await state();
  assert.equal(beforeUpload.text, 'a!日本\n@docs/readme.md ');
  assert.equal(await evaluate(() => {
    const file = window.field().closest('.composer').querySelector('input[type=file]');
    const dt = new DataTransfer();
    for (const name of ['a.txt', 'b.txt']) dt.items.add(new File(['hello'], name, { type: 'text/plain' }));
    file.files = dt.files;
    file.dispatchEvent(new Event('change', { bubbles: true }));
    const other = document.body.appendChild(document.createElement('input'));
    other.id = 'other-editor';
    other.focus();
    return other.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true, cancelable: true }));
  }), true, 'shortcuts outside the composer are untouched');
  await waitFor(async () => (await state()).files === 2, { what: 'multi-file upload' });
  assert.equal(await evaluate(() => document.activeElement.id), 'other-editor');
  await evaluate(() => { document.getElementById('other-editor').remove(); window.field().focus(); });
  await undo();
  assert.deepEqual(await state(), beforeUpload, 'one upload is one edit');
  await redo();
  assert.equal((await state()).files, 2);
  // A suggested reply must not resemble a draft the user already typed.
  const offer = await create('Suggestion');
  await waitFor(() => evaluate(id => window.store.getState().sessions.some(s => s.id === id), offer),
    { what: 'new suggestion session' });
  await open(offer);
  const promptHeight = () => evaluate(() => window.field().closest('.composer-field').offsetHeight);
  const height = await promptHeight();
  const proposed = 'Продолжить проверку оставшихся сервисов ' + 'и проверить результат '.repeat(5) + 'по очереди';
  await evaluate((id, text) => {
    window.store.setState(s => ({ sessions: s.sessions.map(row => row.id !== id ? row :
      { ...row, transport: 'acp', status: 'idle', warm: true, turnCount: 1, model: 'example',
        promptSuggestion: { turn: 1, promptId: 'test-offer', text, model: 'example' } }) }));
  }, offer, proposed);
  const ghost = () => evaluate(() => window.field().closest('.composer').querySelector('.composer-ghost')?.innerText);
  await waitFor(ghost, { what: 'visible CLI suggestion' });
  assert.equal(await promptHeight(), height, 'a long suggestion must not push the conversation up');
  assert.deepEqual(await evaluate(() => {
    const hint = window.field().closest('.composer').querySelector('.composer-ghost');
    const tab = hint.querySelector('kbd');
    const box = hint.getBoundingClientRect();
    const key = tab.getBoundingClientRect();
    return [hint.firstElementChild.textContent, tab.textContent, key.right <= box.right + 1 && key.bottom <= box.bottom + 1];
  }), [proposed, 'Tab', true]);
  await expectText('');
  await open(second);
  assert.equal((await state()).files, 2);
  await open(offer);
  await expectText('');
  await key('Tab', 'Tab', 9);
  await expectText(proposed);
  assert.ok(!await ghost());
  await open(second);
  assert.equal((await state()).files, 2);
  // Another tab can write a draft or send while this tab has a delete
  // confirmation open. Its outbox must never be adopted or orphaned here.
  const protectedChat = await create('Deletion checks');
  await waitFor(() => evaluate(id => window.store.getState().sessions.some(s => s.id === id), protectedChat));
  assert.deepEqual(await evaluate(async id => {
    const { deletionPreview, deleteSession } = await import('/src/lib/sessionActions.tsx');
    const { getOutbox } = await import('/src/lib/outbox.ts');
    const chat = window.store.getState().sessions.find(s => s.id === id);
    const version = () => deletionPreview(chat);
    const refused = async preview => {
      try { await deleteSession(chat, preview, false); return false; }
      catch { return true; }
    };
    const setDraft = value => {
      const prefs = JSON.parse(localStorage.getItem('harness.ui.v2') || '{}');
      (prefs.drafts ??= {})[id] = value;
      localStorage.setItem('harness.ui.v2', JSON.stringify(prefs));
    };
    const key = 'harness.outbox.entry.other-window';
    setDraft('first');
    const first = await version();
    setDraft('edited');
    const staleDraft = await refused(first);
    const second = await version();
    localStorage.setItem(key, JSON.stringify({ id: 'other-window', sessionId: id, text: 'still sending' }));
    try {
      return [staleDraft, await refused(second), (await version()).sending,
        !getOutbox().some(o => o.id === 'other-window'), !!localStorage.getItem(key)];
    } finally { localStorage.removeItem(key); setDraft(''); }
  }, protectedChat), [true, true, true, true, true]);
  assert.ok((await app.api('GET', '/api/state')).body.sessions.some(s => s.id === protectedChat));
  console.log('Composer history passed: Home, chats, typing, replacements, file references, large paste, send, IME and focus.');
} finally {
  socket?.close();
  if (chrome?.pid) {
    chrome.kill();
    await waitPidGone(chrome.pid);
  }
  await app?.close();
  rmrf(root);
}
