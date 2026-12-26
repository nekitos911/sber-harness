// node --test test/browser/recovery.mjs — real controls, isolated Chromium profile, no harness runtime.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const temp = await mkdtemp(join(tmpdir(), 'recovery-browser-'));
const profile = join(temp, 'profile');
const styles = 'tokens base layout views board chat ui chat-failure motion design-review feedback'.split(' ');
const html = `<!doctype html><html lang="ru"><meta charset="utf-8"><title>Восстановление чатов</title>
  ${styles.map(name => `<link rel="stylesheet" href="/src/styles/${name}.css">`).join('')}
  <main id="root"></main><script type="module">
  import { createElement as element } from 'react'
  import { createRoot } from 'react-dom/client'
  import { getState, setState, useStore, wtKey } from '/src/store.ts'
  import { InboxView } from '/src/views/InboxView.tsx'
  import { HistoryView } from '/src/views/HistoryView.tsx'
  import { RecoveryDialog } from '/src/components/RecoveryDialog.tsx'
  import { ChatFailure } from '/src/components/chat/ChatFailure.tsx'
  const root = createRoot(document.getElementById('root'))
  const cwd = 'D:/sample'
  const tab = { kind: 'history', id: 'record', title: 'История проекта', cwd, agent: 'mock' }
  const chat = { kind: 'chat', id: 'a', title: 'Проверка очереди', cwd, status: 'error' }
  const notice = { kind: 'escalation', sessionId: 'a', id: 'n', at: Date.now(), text: 'Агент не запустился', actions: ['retry', 'open'] }
  function Inbox() {
    const dialog = useStore(s => s.dialog)
    return [element(InboxView, { key: 'inbox' }), dialog && element(RecoveryDialog, { key: 'dialog' })]
  }
  window.mount = (screen, { rows, ...options } = {}) => {
    const session = { ...chat, ...options }
    const recovery = rows ? { sessions: rows.map(row => ({ ...chat, at: Date.now(), role: 'worker', reason: 'crash', ...row })), message: 'Продолжай' } : null
    setState({ loaded: true, conn: 'open', recovery, features: ['recovery'], dialog: null, view: { kind: 'screen', screen: 'inbox' },
      notifications: screen === 'retry' ? [notice] : [], sessions: [session], history: { [wtKey(cwd)]: [tab] } })
    root.render(screen === 'history' ? element(HistoryView, { tab, owner: cwd }) :
      screen === 'chat' ? element(ChatFailure, { session, reviveOn: true, onRecoveryStart() {} }) : element(Inbox))
  }
  window.state = getState
  window.calls = []
  window.fetch = async (url, opts) => {
    const body = opts.body && JSON.parse(opts.body)
    calls.push([opts.method, url, body])
    if (url === '/api/recovery') return Response.json(window.latest ?? getState().recovery)
    if (url.endsWith('/dismiss')) {
      const current = getState().recovery
      window.latest = { ...current, sessions: current.sessions.filter(s => !body.sessionIds.includes(s.id)) }
      return Response.json({ dismissed: body.sessionIds })
    }
    if (url.endsWith('/read')) return Response.json({})
    return new Promise((resolve, reject) => {
      window.reply = (data, status = 200) => {
        window.reply = null
        if (data === null) reject(new TypeError('offline'))
        else resolve(Response.json(data, { status }))
      }
    })
  }
  window.el = selector => document.querySelector(selector)
  window.button = label => [...document.querySelectorAll('button,[role=menuitem]')].find(b => b.textContent.trim() === label || b.getAttribute('aria-label') === label)
  window.draft = 'harness.draft.recovery:message'
  </script></html>`;

async function wait(probe) {
  for (let i = 0; i < 200; i++) {
    if (await probe()) return;
    await pause(50);
  }
  throw new Error('Timed out: ' + probe);
}

let server, chrome, socket;
try {
  server = await createServer({
    root: fileURLToPath(new URL('../../web/', import.meta.url)), cacheDir: join(temp, 'vite'), configFile: false,
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    plugins: [{ name: 'recovery-fixture', configureServer(vite) {
      vite.middlewares.use('/fixture', async (_req, res) => {
        res.setHeader('content-type', 'text/html');
        res.end(await vite.transformIndexHtml('/fixture', html));
      });
    } }],
  });
  await server.listen();
  const url = 'http://127.0.0.1:' + server.httpServer.address().port + '/fixture';
  chrome = spawn(process.env.HARNESS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-background-networking', '--disable-sync', '--disable-extensions', '--disable-component-update',
    '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  await once(chrome, 'spawn');
  const marker = join(profile, 'DevToolsActivePort');
  await wait(() => readFile(marker, 'utf8').catch(() => null));
  const port = (await readFile(marker, 'utf8')).split(/\r?\n/)[0];
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  socket = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
  await once(socket, 'open');
  let sequence = 0;
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => reject(new Error(method + ' timed out')), 12000);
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
  const evaluate = async fn => {
    const result = await call('Runtime.evaluate', { expression: '(' + fn + ')()', returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const until = fn => wait(() => evaluate(fn)).catch(error => { throw new Error('Timed out: ' + fn, { cause: error }); });
  const shot = async name => {
    assert.ok(await evaluate(() => [...document.querySelectorAll('html,dialog,.inbox-row-body,.history-banner,.field-error')].every(
      el => el.scrollWidth <= el.clientWidth + 1)), name + ' fits');
    if (!process.env.HARNESS_RECOVERY_SHOT_PREFIX) return;
    await pause(180);
    const png = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(process.env.HARNESS_RECOVERY_SHOT_PREFIX + '-' + name + '.png', Buffer.from(png.data, 'base64'));
  };
  const errors = [];
  socket.addEventListener('message', ({ data }) => {
    const event = JSON.parse(data);
    if (event.method === 'Runtime.exceptionThrown') errors.push(event.params.exceptionDetails.exception?.description);
  });
  await call('Runtime.enable');
  const start = async (fn, width = 900) => {
    await call('Emulation.setDeviceMetricsOverride', { width, height: 620, deviceScaleFactor: 1, mobile: false });
    await call('Page.navigate', { url });
    await until(() => typeof window.mount === 'function');
    await evaluate(fn);
  };
  const openRecovery = async () => {
    await until(() => !!el('.inbox-recovery'));
    await evaluate(() => el('.inbox-recovery').click());
    await until(() => !!el('dialog[open]'));
  };
  const submit = async () => {
    await evaluate(() => el('[type=submit]').click());
    await until(() => !!window.reply);
  };
  const retry = async () => {
    await until(() => !!el('.inbox-row-toggle'));
    await evaluate(() => el('.inbox-row-toggle').click());
    await until(() => !!button('Повторить'));
    await evaluate(() => { const b = button('Повторить'); b.click(); b.click(); });
    await until(() => !!window.reply);
  };
  await test('dismissing the selected row never reselects an excluded chat', async () => {
    await start(() => mount('recovery', { rows: [{}, { id: 'b', title: 'Сверка изменений', reason: 'unknown_result' }] }), 420);
    await openRecovery();
    await evaluate(() => {
      el('.recovery-row:last-child input').click();
      el('.recovery-row button[aria-haspopup]').click();
    });
    await until(() => !!button('Скрыть уведомление'));
    await evaluate(() => button('Скрыть уведомление').click());
    await until(() => !!el('.recovery-row:only-child'));
    await until(() => getComputedStyle(el('.recovery-choose .checkbox-box svg')).opacity === '0');
    await shot('selection');
    assert.equal(await evaluate(() => !!el('dialog input:is(:checked,:indeterminate)')), false);
    assert.deepEqual(await evaluate(() => [el('.recovery-row input')?.checked, el('[type=submit]').disabled]), [false, true]);
    await evaluate(() => el('.recovery-row input').focus());
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32 });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    assert.equal(await evaluate(() => el('[type=submit]').disabled), false);
    await submit();
    assert.deepEqual(await evaluate(() => calls.at(-1)[2]), { sessionIds: ['b'] });
    await evaluate(() => reply({ resumed: ['b'] }));
  });

  await test('queue-only and child-only recovery preserve the unused instruction', async () => {
    await start(() => {
      localStorage.setItem(draft, JSON.stringify('Позже'));
      mount('recovery', { interrupted: { queued: true }, rows: [{}, { id: 'b', interrupted: false }] });
    });
    await openRecovery();
    assert.equal(await evaluate(() => !!el('textarea')), false);
    await submit();
    await evaluate(() => reply({ resumed: ['a', 'b'] }));
    await until(() => !el('dialog'));
    assert.deepEqual(await evaluate(() => [calls.at(-1)[2], JSON.parse(localStorage.getItem(draft))]), [{ sessionIds: ['a', 'b'] }, 'Позже']);
  });

  await test('an unknown result neither sends nor clears a hidden draft', async () => {
    await start(() => {
      localStorage.setItem(draft, JSON.stringify('Проверь правки'));
      mount('recovery', { rows: [{ reason: 'unknown_result' }] });
    });
    await openRecovery();
    assert.equal(await evaluate(() => !!el('textarea')), false);
    await submit();
    await evaluate(() => reply({ resumed: ['a'] }));
    await until(() => !el('dialog'));
    assert.deepEqual(await evaluate(() => [calls.at(-1)[2], JSON.parse(localStorage.getItem(draft))]), [{ sessionIds: ['a'] }, 'Проверь правки']);
  });

  await test('a partial batch keeps the draft until the remaining ordinary chat accepts it', async () => {
    await start(() => {
      document.documentElement.dataset.theme = 'light';
      localStorage.removeItem(draft);
      mount('recovery', { rows: [{}, { id: 'b', title: 'Сверка изменений', reason: 'unknown_result' }] });
    });
    await openRecovery();
    await evaluate(() => { el('.recovery-instruction summary').click(); el('textarea').select(); });
    await call('Input.insertText', { text: 'Проверь правки' });
    await submit();
    assert.deepEqual(await evaluate(() => calls.at(-1)[2]), { sessionIds: ['a', 'b'], message: 'Проверь правки' });
    await evaluate(() => reply({ resumed: ['b'] }));
    await until(() => !!el('.recovery-row:only-child'));
    assert.equal(await evaluate(() => JSON.parse(localStorage.getItem(draft))), 'Проверь правки');
    await shot('partial');
    await submit();
    assert.deepEqual(await evaluate(() => calls.at(-1)[2]), { sessionIds: ['a'], message: 'Проверь правки' });
    await evaluate(() => reply({ resumed: ['a'] }));
    await until(() => !el('dialog'));
    assert.equal(await evaluate(() => localStorage.getItem(draft)), null);
  });

  await test('an interrupted request and a newer draft in another window survive', async () => {
    await start(() => {
      localStorage.setItem(draft, JSON.stringify('Первый'));
      mount('recovery', { rows: [{}] });
    });
    await openRecovery();
    await submit();
    await evaluate(() => reply(null));
    await until(() => !!el('dialog .field-error'));
    assert.equal(await evaluate(() => JSON.parse(localStorage.getItem(draft))), 'Первый');
    await submit();
    await evaluate(() => { localStorage.setItem(draft, JSON.stringify('Новый')); reply({ resumed: ['a'] }); });
    await until(() => !el('dialog'));
    assert.equal(await evaluate(() => JSON.parse(localStorage.getItem(draft))), 'Новый');
  });

  await test('new runtimes receive the selected interruption revision in the resume request', async () => {
    await start(() => mount('recovery', { rows: [{ revision: 'v1', reason: 'unknown_result' }] }));
    await openRecovery();
    await submit();
    assert.deepEqual(await evaluate(() => calls.at(-1)[2]), { sessionIds: ['a'], expectedRevisions: ['v1'] });
    await evaluate(() => reply({ resumed: ['a'] }));
    await until(() => !el('dialog'));
  });

  await test('a changed interruption of the same session requires a fresh selection', async () => {
    await start(() => mount('recovery', { rows: [{}] }));
    await openRecovery();
    await evaluate(() => {
      const { recovery } = state();
      window.latest = { ...recovery, sessions: [{ ...recovery.sessions[0], at: 2 }] };
      el('[type=submit]').click();
    });
    await until(() => !el('dialog'));
    assert.deepEqual(await evaluate(() => calls.map(c => c[0])), ['GET']);
  });

  await test('retry is single-flight, refusal keeps the escalation unread', async () => {
    await start(() => mount('retry', { startRetryAt: 123 }));
    await retry();
    assert.deepEqual(await evaluate(() => calls), [['POST', '/api/sessions/a/revive', { expectedRetryAt: 123 }]]);
    assert.equal(await evaluate(() => button('Повторить').disabled), true);
    await evaluate(() => reply({ error: 'Состояние очереди изменилось.' }, 409));
    await until(() => !!el('.inbox-row-body [role=alert]'));
    await shot('refused');
    assert.equal(await evaluate(() => !!state().notifications[0].read || button('Повторить').disabled), false);
    await evaluate(() => button('Повторить').click());
    await evaluate(() => button('Результаты').click());
    await until(() => !el('.inbox-row-toggle'));
    await evaluate(() => button('Все').click());
    await retry();
    assert.equal(await evaluate(() => calls.length), 2);
    await evaluate(() => reply({ queued: true }));
    await until(() => !el('.inbox-row-toggle'));
    assert.equal(await evaluate(() => calls.at(-1)[1]), '/api/notifications/n/read');
  });

  await test('a lost retry response opens the refreshed chat without resending or marking read', async () => {
    await start(() => mount('retry', { revive: { due: 10 } }));
    await retry();
    await evaluate(() => reply(null));
    await until(() => !!window.reply);
    await evaluate(() => reply({ sessions: [{ ...state().sessions[0], status: 'running' }] }));
    await until(() => state().view.kind === 'wt');
    assert.deepEqual(await evaluate(() => calls), [['POST', '/api/sessions/a/revive', { expectedRetryAt: 10 }], ['GET', '/api/state', null]]);
    assert.deepEqual(await evaluate(() => [state().sessions[0].status, !!state().notifications[0].read, Object.values(state().wt)[0].active]),
      ['running', false, 's:a']);
  });

  await test('an immediate start settles only after the state confirms it', async () => {
    await start(() => mount('retry'));
    await retry();
    await evaluate(() => reply({ queued: false }));
    await until(() => !!window.reply);
    assert.equal(await evaluate(() => !!state().notifications[0].read), false);
    await evaluate(() => reply({ sessions: [{ ...state().sessions[0], status: 'running' }] }));
    await until(() => !!state().notifications[0].read);
    assert.deepEqual(await evaluate(() => calls.map(c => c[1])), ['/api/sessions/a/revive', '/api/state', '/api/notifications/n/read']);
  });

  await test('stale attempt IDs do not settle an escalation, both entry points send the expected ID', async () => {
    await start(() => mount('retry', { acpRecovery: { turn: 1, reason: 'unknown_delivery', state: 'exhausted', attemptId: 'old' } }));
    await retry();
    await evaluate(() => reply({ queued: false, attemptId: 'other' }));
    await until(() => !!window.reply);
    await evaluate(() => reply({ sessions: state().sessions }));
    await until(() => !!el('.inbox-row-body [role=alert]'));
    assert.equal(await evaluate(() => !!state().notifications[0].read), false);
    await evaluate(() => mount('chat', { acpRecovery: state().sessions[0].acpRecovery }));
    await until(() => !!button('Повторить сверку'));
    await evaluate(() => button('Повторить сверку').click());
    await until(() => !!window.reply);
    assert.deepEqual(await evaluate(() => calls.filter(c => c[0] === 'POST').map(c => c[2])), [{ expectedAttemptId: 'old' }, { expectedAttemptId: 'old' }]);
    await evaluate(() => reply({ queued: true }));
  });

  await test('history can retry the first and next page without importing', async () => {
    await start(() => mount('history'), 480);
    await until(() => !!window.reply);
    await evaluate(() => reply(null));
    await until(() => !!el('[role=alert]'));
    await shot('first-page');
    await evaluate(() => button('Повторить загрузку').focus());
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await until(() => !!window.reply);
    await evaluate(() => reply({ items: [{ id: 'm', kind: 'assistant', text: 'Предыдущая страница', at: 1 }], total: 81 }));
    await until(() => !!button('Следующие сообщения'));
    await evaluate(() => button('Следующие сообщения').click());
    await until(() => !!window.reply);
    await evaluate(() => reply({ error: 'Сервер недоступен.' }, 503));
    await until(() => !!el('[role=alert]'));
    assert.match(await evaluate(() => document.body.innerText), /Предыдущая страница/);
    await shot('next-page');
    await evaluate(() => button('Следующие сообщения').click());
    await until(() => !!window.reply);
    await evaluate(() => reply(null));
    await until(() => !!button('Повторить загрузку'));
    await evaluate(() => button('Повторить загрузку').click());
    await until(() => !!window.reply);
    await evaluate(() => reply(Array.from({ length: 81 }, (_, i) =>
      ({ id: 'm' + i, kind: 'assistant', text: i === 80 ? 'Последняя страница' : 'Первая', at: i }))));
    await until(() => document.body.innerText.includes('Последняя страница'));
    assert.deepEqual(await evaluate(() => calls.map(([method, path]) => [method, new URL(path, location.href).searchParams.get('offset')])),
      [['GET', '0'], ['GET', '0'], ['GET', '80'], ['GET', '80'], ['GET', '80']]);
  });
  await test('no uncaught browser errors', () => assert.deepEqual(errors, []));
} finally {
  socket?.close();
  if (chrome?.exitCode === null) {
    const exited = once(chrome, 'exit');
    chrome.kill();
    await exited;
  }
  await server?.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
