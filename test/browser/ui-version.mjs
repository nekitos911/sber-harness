// Uses only local HTML, a synthetic store and a temporary Chromium profile.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { rolldown } from 'rolldown';

const root = fileURLToPath(new URL('../..', import.meta.url));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-ui-version-'));
const entry = '\0ui-version-fixture';
const fixture = `
  import React from 'react'
  import { createRoot } from 'react-dom/client'
  import { flushSync } from 'react-dom'
  import { StatusBar } from './web/src/components/StatusBar'
  import { getOutbox } from './web/src/lib/outbox'
  import { setState } from './web/src/store'
  import { connect } from './web/src/ws'

  window.fetch = async () => Response.json({
    tasks: { server: null, found: false }, pr: { server: null, found: false },
  })
  const width = Number(document.querySelector('meta[name=fixture-width]').content)
  const check = (condition, label) => { if (!condition) throw new Error(label) }
  const button = text => Array.from(document.querySelectorAll('button')).find(b => b.textContent === text)
  const report = result => parent.postMessage({ width, result }, '*')
  const server = version => ({ build: null, builtAt: null, version })
  const update = patch => flushSync(() => setState(patch))
  // The srcdoc fixture has no host. Construct a valid URL for the fake socket only.
  const NativeUrl = window.URL
  window.URL = class extends NativeUrl {
    constructor(url, base) {
      super(typeof url === 'string' && url.startsWith('ws:///') ? url.replace('ws:///', 'ws://localhost/') : url, base)
    }
  }
  let socket
  window.WebSocket = class { constructor() { socket = this } }
  const publish = version => flushSync(() => {
    socket.onmessage({ data: JSON.stringify({ t: 'ui.available', version }) })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  const notice = () => document.querySelector('.sb-ui-versions')

  function checkTokenCounters(root) {
    const activity = {
      agents: { count: 70090, chars: 2484365315 },
      tools: { count: 28525, chars: 2431644595 },
      files: { count: 45640, chars: 817219245 },
    }
    const period = { input: 72874137820, output: 10853327840, partial: true, activity }
    update({ loaded: true, conn: 'open', version: server('0.1.59'),
      sessions: [{ id: 'scale', kind: 'chat', status: 'idle', cwd: '/fixture', tokensIn: 5961950755,
        tokensOut: 356710015, tokenActivity: activity, tokenMeter: { since: 1, tokensIn: 5961950755, tokensOut: 356710015, tokenActivity: activity } }],
      tokenResetHistory: [{ at: 1, all: period, day: period, week: period, month: period }],
    })
    flushSync(() => root.render(React.createElement(StatusBar)))
    flushSync(() => document.querySelector('.token-trigger').click())
    const panel = document.querySelector('.token-pop:popover-open')
    check(panel, 'usage dialog')
    const history = panel.querySelector('.token-history')
    flushSync(() => { history.open = true; history.dispatchEvent(new Event('toggle')) })
    panel.querySelectorAll('.token-activity').forEach(section => { section.open = true })
    check(panel.querySelectorAll('table').length >= 3, 'all-time categories, history and saved categories')
    check(panel.scrollWidth <= panel.clientWidth + 1, 'usage fits narrow window')
    for (const cell of panel.querySelectorAll('td')) {
      const range = document.createRange()
      range.selectNodeContents(cell)
      const lines = [...range.getClientRects()].filter(r => r.width > 0).map(r => Math.round(r.top))
      check(new Set(lines).size === 1, 'split counter ' + cell.textContent)
    }
    report('passed')
  }

  async function exercise() {
    connect()
    const root = createRoot(document.querySelector('.app'))
    if (width === 320) return checkTokenCounters(root)
    update({ loaded: true, conn: 'open', version: server('0.1.59') })
    flushSync(() => root.render(React.createElement(StatusBar)))
    check(!notice() && document.querySelector('.sb-version').textContent === 'v0.1.59', 'matching layout')
    update({ version: server('0.1.58') })
    check(notice()?.textContent.includes('Интерфейс 0.1.59 · Сервер 0.1.58'), 'version difference')
    check(notice()?.textContent.includes('Активные задачи продолжаются'), 'active tasks')
    publish('0.1.60')
    const updateVersion = () => document.querySelector('.sb-ui-versions button[aria-label="Обновить до 0.1.60"]')
    const offer = updateVersion()
    check(offer?.textContent === 'v0.1.59' && offer.querySelector('svg') && !document.querySelector('.statusbar > .sb-version'), 'one version control')
    check(offer && offer.getBoundingClientRect().right <= width, 'offer fits')
    const bar = document.querySelector('.statusbar')
    const setup = document.querySelector('.sb-setup').getBoundingClientRect()
    check(Math.abs(offer.getBoundingClientRect().top - setup.top) < 3 && bar.scrollWidth <= width, 'update stays in the same row')
    const service = bar.querySelector('[data-health]')
    for (const tone of ['warning', 'ready', 'error']) {
      service.dataset.health = tone
      check((getComputedStyle(service, '::after').content !== 'none') === (tone === 'error'), 'alarm dots only for errors')
    }
    check(notice().scrollWidth <= width, 'notice fits')
    flushSync(() => offer.click())
    check(document.querySelector('.sb-ui-update:popover-open') && button('Обновить это окно'), 'explicit confirmation')

    update({ dirty: { file: true } })
    flushSync(() => button('Обновить это окно').click())
    check(!button('Обновить это окно') && document.body.textContent.includes('Можно открыть новое окно'), 'dirty after opening')
    check(!!button('Открыть обновлённое окно') && !!button('Проверить снова'), 'dirty update offers a safe new window and retry')
    update({ dirty: {} })
    flushSync(() => button('Проверить снова').click())
    check(!!button('Обновить это окно'), 'recheck restores reload')
    flushSync(() => button('Позже').click())
    getOutbox().push({ id: 'local', sessionId: 'draft', localOnly: true })
    flushSync(() => offer.click())
    await new Promise(resolve => setTimeout(resolve, 100))
    const pop = document.querySelector('.sb-ui-update:popover-open')
    check(pop && pop.textContent.includes('только в этом окне') && !pop.textContent.includes('квитанц'), 'automatic delivery check')
    check(!button('Обновить это окно') && getOutbox().length === 1, 'check keeps outbox and blocks reload')
    check(pop.scrollWidth <= pop.clientWidth + 1, 'update fits')
    flushSync(() => button('Позже').click())
    getOutbox().pop()
    update({ dirty: {} })
    document.querySelector('textarea').value = 'Черновик'
    flushSync(() => offer.click())
    check(!button('Обновить это окно') && document.body.textContent.includes('проверьте черновики'), 'visible draft')
    flushSync(() => button('Позже').click())
    document.querySelector('textarea').value = ''

    document.querySelector('textarea').setAttribute('data-unsent-input', 'true')
    flushSync(() => offer.click())
    check(!button('Обновить это окно'), 'upload or unsaved reply prevents a reload')
    flushSync(() => button('Позже').click())
    document.querySelector('textarea').removeAttribute('data-unsent-input')

    const name = document.createElement('input')
    name.value = 'Сохранённое название'
    name.dataset.savedChatTitle = name.value
    document.body.append(name)
    flushSync(() => offer.click())
    check(!!button('Обновить это окно'), 'saved chat name is not a draft')
    flushSync(() => button('Позже').click())
    name.value = ''
    flushSync(() => offer.click())
    check(!button('Обновить это окно'), 'a cleared chat name still being edited prevents a reload')
    flushSync(() => button('Позже').click())
    name.remove()

    update({ conn: 'closed', connectionAttempt: 1 })
    check(updateVersion() === offer, 'offer retained while disconnected')
    flushSync(() => offer.click())
    check(!button('Обновить это окно') && document.body.textContent.includes('восстановления связи'), 'offline')
    update({ conn: 'open', connectionAttempt: 0, version: server('0.1.59') })
    connect()
    update({ conn: 'open' })
    publish('0.1.59')
    check(!notice() && !document.querySelector('.sb-ui-update:popover-open'), 'reconnect clears stale offer')
    publish('0.1.60')
    flushSync(() => updateVersion().click())
    frameElement.dataset.confirmed = 'yes'
    button('Обновить это окно').click()
  }
  try {
    check(innerWidth === width, 'viewport ' + innerWidth)
    if (frameElement.dataset.confirmed === 'yes') report('passed')
    else exercise().catch(error => report(error.message))
  } catch (error) {
    report(error.message)
  }
`;

let bundle;
try {
  bundle = await rolldown({
    cwd: root, input: entry,
    moduleTypes: { '.svg': 'dataurl' },
    checks: { moduleLevelDirective: false },
    transform: { jsx: 'react-jsx', define: { 'process.env.NODE_ENV': JSON.stringify('production') } },
    plugins: [{
      name: 'local-fixture',
      resolveId(source, importer) {
        if (source === entry) return entry;
        if (importer === entry) return this.resolve(source, path.join(root, 'fixture.ts'));
      },
      load(id) {
        if (id === entry) return fixture;
        if (id.endsWith('.css')) return { code: '', moduleType: 'js' };
      },
    }],
  });
  const { output } = await bundle.generate({ format: 'iife', codeSplitting: false });
  const styles = await Promise.all(['tokens', 'base', 'layout', 'ui', 'design-review'].map(name =>
    fs.readFile(path.join(root, 'web/src/styles', name + '.css'), 'utf8')));
  styles.push(await fs.readFile(path.join(root, 'web/src/components/token-usage.css'), 'utf8'));
  const widths = [320, 390, 1280];
  const frames = widths.map(width => {
    const html = `<!doctype html><meta charset="utf-8"><meta name="fixture-width" content="${width}">
      <meta name="harness-ui-version" content="0.1.59"><style>${styles.join('\n')}</style>
      <textarea style="position:absolute"></textarea><main class="app"></main>
      <script>${output.find(item => item.type === 'chunk').code.replace(/<\/script/gi, '<\\/script')}</script>`;
    return `<iframe width="${width}" height="500" style="border:0" srcdoc="${html.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></iframe>`;
  });
  const page = path.join(temp, 'index.html');
  await fs.writeFile(page, `<!doctype html><meta charset="utf-8"><body>
    <script>addEventListener('message', ({ data }) => {
      const result = document.createElement('output');
      result.id = 'result-' + data.width;
      result.textContent = data.result;
      document.body.append(result);
    })</script>${frames.join('')}`);
  const chrome = process.env.HARNESS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  const { stdout } = await promisify(execFile)(chrome, [
    '--headless=new', '--disable-background-networking', '--disable-sync', '--disable-extensions',
    '--disable-component-update', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--window-size=1400,600', '--virtual-time-budget=3000',
    `--user-data-dir=${path.join(temp, 'profile')}`, '--dump-dom', pathToFileURL(page).href,
  ], { maxBuffer: 8 * 1024 * 1024, timeout: 25_000 });
  for (const width of widths) {
    const result = new RegExp(`<output id="result-${width}">([^<]+)</output>`).exec(stdout)?.[1];
    assert.equal(result, 'passed', `DOM fixture at ${width}px`);
    console.log(`DOM fixture at ${width}px passed`);
  }
} finally {
  await bundle?.close();
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
