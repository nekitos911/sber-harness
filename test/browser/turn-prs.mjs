import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const temp = await mkdtemp(join(tmpdir(), 'turn-prs-browser-'));
const profile = join(temp, 'profile');
const head = 'topic/' + 'a'.repeat(220);
const base = 'release/' + 'b'.repeat(220);
const title = 'Review ' + 'c'.repeat(300);
const url = 'https://code.example/sc/demo/sample/pulls/4';
const confirmed = { attempt: 1, index: 4, title, state: 'open', project: 'demo', repository: 'sample', head, base, url };
const unknown = { ...confirmed, attempt: 2, state: 'unknown', index: null, title: null, head: 'topic/uncertain', url: null };
const calls = [];
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <div id="root"></div><script type="module" src="/src/turn-pr-test.jsx"></script>`;
const page = `
  import React from 'react'
  import { createRoot } from 'react-dom/client'
  import { getState } from './store'
  import { ChatFailure } from './components/chat/ChatFailure'
  import { StatusIcon } from './components/bits'
  import { TurnPulls } from './components/chat/TurnPulls'
  import './styles/tokens.css'
  import './styles/base.css'
  import './styles/chat.css'
  import './styles/ui.css'
  import './styles/chat-failure.css'
  const mode = new URLSearchParams(location.search).get('mode')
  const session = { id: mode, kind: 'chat', status: mode === 'success' ? 'idle' : 'error', turnCount: 3 }
  if (mode !== 'success') session.interrupted = { at: 1, reason: 'unknown_result', lastActivity: 'git_create_pull_request' }
  window.screenName = () => getState().view.screen
  createRoot(document.getElementById('root')).render(<main className="chat"><div className="chat-bottom"><div className="chat-col">
    <StatusIcon session={session} />
    {mode === 'success' ? <TurnPulls session={session} /> :
      <ChatFailure session={session} summary="" reviveOn={false} reset={() => {}} onRecoveryStart={() => {}} />}
  </div></div></main>)
`;

let server, chrome, socket;
try {
  const root = fileURLToPath(new URL('../../web/', import.meta.url));
  const moduleId = root.replaceAll('\\', '/').replace(/\/$/, '') + '/src/turn-pr-test.jsx';
  server = await createServer({
    root, configFile: false, cacheDir: join(temp, 'vite'),
    optimizeDeps: { include: ['react', 'react/jsx-runtime', 'react-dom/client', 'lucide-react'] },
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    plugins: [{
      name: 'turn-pr-mock',
      resolveId: id => id === '/src/turn-pr-test.jsx' ? moduleId : null,
      load: id => id === moduleId ? page : null,
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          const route = new URL(req.url, 'http://127.0.0.1');
          if (route.pathname === '/turn-pr-test') {
            res.setHeader('content-type', 'text/html');
            res.end(await vite.transformIndexHtml(route.pathname, html));
          } else if (route.pathname.startsWith('/api/')) {
            calls.push([req.method, route.pathname, route.search]);
            const id = /^\/api\/sessions\/(success|partial|old)\/turn-prs$/.exec(route.pathname)?.[1];
            res.setHeader('content-type', 'application/json');
            if (!id || id === 'old' || req.method !== 'GET' || route.search !== '?turn=3') {
              res.statusCode = 404;
              res.end('{}');
            } else {
              res.end(JSON.stringify({ sessionId: id, turn: 3, items: id === 'success' ? [confirmed] : [confirmed, unknown] }));
            }
          } else next();
        });
      },
    }],
  });
  await server.listen();
  const address = 'http://127.0.0.1:' + server.httpServer.address().port;
  assert.equal((await fetch(address + '/turn-pr-test')).status, 200);
  const fixture = await fetch(address + '/src/turn-pr-test.jsx');
  assert.equal(fixture.status, 200, await fixture.text());
  chrome = spawn(process.env.HARNESS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-background-networking', '--disable-sync', '--disable-extensions', '--disable-component-update',
    '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  await once(chrome, 'spawn');
  const wait = async fn => {
    for (let attempt = 0; attempt < 160; attempt++) {
      const value = await fn();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Timed out: ' + fn);
  };
  const port = await wait(async () => Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split(/\r?\n/)[0]));
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  socket = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
  await once(socket, 'open');
  let sequence = 0;
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => reject(new Error(method + ' timed out')), 10000);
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
    const response = await call('Runtime.evaluate', { expression, returnByValue: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    return response.result.value;
  };
  await call('Runtime.enable');
  await call('Page.bringToFront');
  socket.addEventListener('message', ({ data }) => {
    const event = JSON.parse(data);
    if (event.method === 'Runtime.exceptionThrown') {
      const { exception, text } = event.params.exceptionDetails;
      console.error(exception?.description ?? text);
    }
  });

  for (const width of [320, 1280]) {
    await call('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const mode of ['partial', 'success', 'old']) {
      const before = calls.length;
      const navigation = await call('Page.navigate', { url: address + '/turn-pr-test?mode=' + mode });
      assert.equal(navigation.errorText, undefined);
      await wait(() => evaluate(() => !!document.querySelector('.turn-pulls button'))).catch(async error => {
        const info = await evaluate(() => ({ url: location.href, text: document.body?.innerText,
          scripts: [...document.scripts].map(script => script.src),
          resources: performance.getEntriesByType('resource').map(entry => [entry.name, entry.responseStatus]) }));
        throw new Error(JSON.stringify({ mode, info, calls }), { cause: error });
      });
      assert.equal(await evaluate(() => document.querySelector('.turn-pulls button').getAttribute('aria-expanded')), 'false');
      if (mode !== 'success') assert.equal(await evaluate(() =>
        document.querySelector('.chat-col > .st').getAttribute('aria-label')), 'Нужно сверить PR');
      await evaluate(() => document.querySelector('.turn-pulls button').focus());
      await call('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32 });
      await call('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
      const expected = mode === 'old' ? 'недоступен в этой версии' : title;
      await wait(() => evaluate(text => document.querySelector('.turn-pulls').innerText.includes(text), expected)).catch(async error => {
        const info = await evaluate(() => ({ text: document.querySelector('.turn-pulls').innerText,
          focused: document.activeElement?.textContent,
          expanded: document.querySelector('.turn-pulls button').getAttribute('aria-expanded') }));
        throw new Error(JSON.stringify({ mode, info, calls }), { cause: error });
      });
      const view = await evaluate(() => {
        const panel = document.querySelector('.turn-pulls');
        const toggle = panel.querySelector('button');
        const details = document.getElementById(toggle.getAttribute('aria-controls'));
        return { expanded: toggle.getAttribute('aria-expanded'), visible: !details.hidden, text: details.innerText,
          fits: panel.scrollWidth <= panel.clientWidth && details.scrollWidth <= details.clientWidth &&
            document.documentElement.scrollWidth <= innerWidth,
          links: [...details.querySelectorAll('a')].map(a => [a.href, a.getAttribute('aria-label')]) };
      });
      assert.equal(view.expanded, 'true');
      assert.ok(view.visible && view.fits, `layout ${width} ${mode}`);
      assert.equal(view.text.includes('Требует сверки'), mode === 'partial');
      if (mode !== 'old') {
        assert.ok(view.text.includes(head) && view.text.includes(base));
        assert.deepEqual(view.links, [[url, 'Открыть PR #4 в новой вкладке']]);
      } else assert.deepEqual(view.links, []);
      assert.equal(await evaluate(() => {
        document.querySelector('.turn-pulls button').click();
        document.querySelector('.turn-pulls button').click();
        [...document.querySelectorAll('.turn-pulls button')].find(button => button.textContent === 'Открыть все PR').click();
        return window.screenName();
      }), 'prs');
      assert.deepEqual(calls.slice(before), [['GET', '/api/sessions/' + mode + '/turn-prs', '?turn=3']]);
    }
  }
  console.log('Turn PRs: 320 and 1280 px, keyboard disclosure, long refs, partial success, general screen, 0.1.58 fallback');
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
