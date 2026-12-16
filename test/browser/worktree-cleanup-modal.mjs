import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

process.env.HARNESS_TEST_NO_REAL_CLI = '1'
process.env.GIT_ALLOW_PROTOCOL = 'file'
process.env.npm_config_offline = 'true'
const repo = fileURLToPath(new URL('../..', import.meta.url))
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cleanup-modal-'))
const proof = process.env.HARNESS_TEST_SCREENSHOTS
const baseline = process.argv.includes('--baseline')
const folder = '/synthetic/checkouts/under-a-long-parent-directory/inside-another-directory/'
const fixture = `
  import React from 'react'
  import { createRoot } from 'react-dom/client'
  import { CleanupDialog } from '/src/components/WorktreeMenu.tsx'
  import { setState } from '/src/store.ts'
  import '/src/styles/tokens.css'
  import '/src/styles/base.css'
  import '/src/styles/layout.css'
  import '/src/styles/ui.css'
  import '/src/styles/design-review.css'
  import '/src/styles/feedback.css'
  const project = (id, name) => ({ id, name, path: '/synthetic/' + id, isGit: true })
  const projects = [project('one', 'Учебный проект'), project('two', 'Второй проект')]
  const folder = ${JSON.stringify(folder)}
  const generatedLabel = 'plan-abcdef-step'
  const tree = (name, branch, props = {}) => ({ path: folder + name, branch, head: 'a', main: false, ...props })
  const one = [
    tree('checkout', 'feature/alpha', { generatedLabel, meta: { label: generatedLabel }, running: 1 }),
    tree('checkout-2', 'feature/beta', { generatedLabel, meta: { label: generatedLabel }, running: 0 }),
    tree('review', 'feature/review', { meta: { label: 'Моё название' } }),
    tree('detached', null, { generatedLabel, meta: { label: generatedLabel }, dirty: null, ahead: null }),
    ...Array.from({ length: 3 }, (_, i) => tree('other-' + i, 'feature/other-' + i)),
  ]
  const options = new URLSearchParams(location.search)
  document.documentElement.dataset.theme = options.get('theme') || 'dark'
  setState({ workspaces: projects, conn: 'open', worktrees: { one: [{ ...one[1], dirty: 2, ahead: 3 }] } })
  window.requests = []
  window.fetch = async (url, opts) => {
    const body = opts.body ? JSON.parse(opts.body) : undefined
    requests.push({ url, body })
    let response
    if (url === '/api/workspaces/one/worktrees') response = options.has('limit')
      ? [...one, ...Array.from({ length: 151 }, (_, i) => tree('extra-' + i, 'feature/extra-' + i))]
      : one
    else if (url === '/api/workspaces/two/worktrees') response = [tree('second', 'feature/second')]
    else if (url === '/api/worktrees/cleanup/preview') response = {
      id: 'preview', operation: body.operation, rows: body.rows.map(row => {
        const source = one.find(w => w.path === row.path)
        return { ...row, project: projects[0].name, label: source.meta.label, branch: source.branch,
          reasons: source === one[1] && body.operation === 'remove' ? ['Есть незакоммиченные изменения'] : [] }
      }),
    }
    else throw new Error('Unexpected request: ' + url)
    return new Response(JSON.stringify(response))
  }
  createRoot(document.querySelector('#root')).render(React.createElement(CleanupDialog, { workspaceId: options.has('all') ? undefined : 'one' }))
`

async function waitFor(test, label) {
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    const result = await test()
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error('Timed out: ' + label)
}

let vite, chrome, socket
try {
  vite = await createServer({
    configFile: false, root: path.join(repo, 'web'), cacheDir: path.join(root, 'vite'),
    server: { host: '127.0.0.1', port: 0, hmr: false }, esbuild: { jsx: 'automatic' },
    plugins: [{
      name: 'cleanup-modal-fixture',
      resolveId(id) { if (id === '/fixture.tsx') return '/fixture.tsx' },
      load(id) { if (id === '/fixture.tsx') return fixture },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (new URL(req.url, 'http://127.0.0.1').pathname !== '/') return next()
          res.setHeader('content-type', 'text/html; charset=utf-8')
          res.end('<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/fixture.tsx"></script>')
        })
      },
    }],
  })
  await vite.listen()
  const url = 'http://127.0.0.1:' + vite.httpServer.address().port
  chrome = spawn(process.env.HARNESS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-background-networking', '--disable-sync', '--disable-extensions',
    '--disable-component-update', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--user-data-dir=' + path.join(root, 'profile'),
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true })
  await once(chrome, 'spawn')
  const port = await waitFor(async () => Number((await fs.readFile(path.join(root, 'profile', 'DevToolsActivePort'), 'utf8').catch(() => '')).split(/\r?\n/)[0]), 'Chromium')
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
  socket = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl)
  await once(socket, 'open')
  let seq = 0
  function call(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++seq
      function receive(event) {
        const reply = JSON.parse(event.data)
        if (reply.id !== id) return
        socket.removeEventListener('message', receive)
        if (reply.error) reject(new Error(reply.error.message))
        else resolve(reply.result)
      }
      socket.addEventListener('message', receive)
      socket.send(JSON.stringify({ id, method, params }))
    })
  }
  async function evaluate(expression) {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
  async function screenshot(name) {
    if (!proof) return
    await call('Runtime.evaluate', {
      expression: 'Promise.all(document.getAnimations().filter(a => a.effect.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})))',
      awaitPromise: true,
    })
    await fs.mkdir(proof, { recursive: true })
    const { data } = await call('Page.captureScreenshot', { format: 'png' })
    await fs.writeFile(path.join(proof, name + '.png'), Buffer.from(data, 'base64'))
  }
  async function load(width, theme, suffix = '') {
    await call('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: false })
    await call('Page.navigate', { url: url + '/?theme=' + theme + suffix })
    await waitFor(() => evaluate('document.querySelectorAll(".cleanup-entry").length >= 7'), 'inventory')
    await evaluate('window.entries = () => [...document.querySelectorAll(".cleanup-entry")]')
  }
  async function press(key, code, windowsVirtualKeyCode) {
    const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode, text })
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode })
  }
  const labels = 'entries().slice(0, 2).map(row => row.querySelector(".checkbox-label").textContent)'
  const paths = 'entries().slice(0, 2).map(row => row.querySelector(".cleanup-identity > .mono").textContent)'
  for (const width of [320, 390, 1100]) {
    for (const theme of ['dark', 'light']) {
      await load(width, theme)
      assert.equal(await evaluate('entries().length'), 7)
      if (baseline) {
        assert.deepEqual(await evaluate(labels), ['plan-abcdef-step', 'plan-abcdef-step'])
        assert.deepEqual(await evaluate(paths), [folder + 'checkout', folder + 'checkout-2'])
        assert.match(await evaluate('document.querySelector(".cleanup-project > summary").textContent'), /Учебный проект/)
        await evaluate('entries()[1].querySelector("input").click()')
        await waitFor(() => evaluate('entries()[1].querySelector("input").checked'), 'baseline selection')
        await screenshot(`before-${width}-${theme}`)
        continue
      }
      assert.deepEqual(await evaluate('entries().slice(0, 2).map(row => row.querySelector("strong").textContent)'), ['feature/alpha', 'feature/beta'])
      assert.equal(await evaluate('document.querySelectorAll(".cleanup-project").length'), 0)
      assert.ok(await evaluate('entries()[2].querySelector(".checkbox-label").textContent.includes("Моё название")'))
      assert.equal(await evaluate('entries()[3].querySelector(".cleanup-facts")'), null)
      assert.match(await evaluate('entries()[0].querySelector(".cleanup-facts").textContent'), /В работе/)
      assert.match(await evaluate('entries()[1].querySelector(".cleanup-facts").getAttribute("aria-label")'), /Изменено файлов: 2.*Коммитов вне базы: 3/)
      assert.ok(await evaluate('document.querySelector("dialog").scrollHeight <= document.querySelector("dialog").clientHeight + 1'), 'only the list may scroll')
      await evaluate('document.querySelector(".cleanup-search input").focus()')
      assert.deepEqual(await evaluate(`(() => {
        const field = document.activeElement
        const style = getComputedStyle(field)
        const container = getComputedStyle(field.parentElement)
        return [style.borderTopWidth, style.outlineStyle, container.borderTopWidth]
      })()`), ['0px', 'none', '1px'])
      await screenshot(`search-${width}-${theme}`)
      const summary = 'entries()[1].querySelector("summary")'
      assert.equal(await evaluate(`${summary}.textContent`), 'checkout-2')
      assert.ok(await evaluate('!document.querySelector(".cleanup-body").innerText.includes("/synthetic/")'))
      assert.ok(await evaluate('document.querySelector(".cleanup-body").scrollWidth === document.querySelector(".cleanup-body").clientWidth'))
      await evaluate('entries()[1].querySelector("input").focus()')
      await press(' ', 'Space', 32)
      assert.deepEqual(await evaluate('entries().slice(0, 2).map(row => row.querySelector("input").checked)'), [false, true])
      await screenshot(`after-${width}-${theme}`)
      await press('Tab', 'Tab', 9)
      assert.ok(await evaluate(`document.activeElement === ${summary}`))
      await press('Enter', 'Enter', 13)
      assert.ok(await evaluate(`${summary}.parentElement.open`))
      assert.ok(await evaluate(`entries()[1].innerText.includes(${JSON.stringify(folder + 'checkout-2')})`))
      assert.ok(await evaluate('document.querySelector(".cleanup-body").scrollWidth === document.querySelector(".cleanup-body").clientWidth'))
      await screenshot(`details-${width}-${theme}`)
      // Real mouse input toggles the same disclosure without changing selection.
      const { x, y } = await evaluate(`(() => { const r = ${summary}.getBoundingClientRect(); return { x: r.x + 8, y: r.y + r.height / 2 } })()`)
      for (const type of ['mousePressed', 'mouseReleased']) await call('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
      assert.equal(await evaluate(`${summary}.parentElement.open`), false)
      assert.ok(await evaluate('entries()[1].querySelector("input").checked'))
      await evaluate('document.querySelector("button[type=submit]").click()')
      await waitFor(() => evaluate('!!document.querySelector(".cleanup-verdict")'), 'preview')
      assert.equal(await evaluate('document.activeElement.tagName'), 'H3')
      assert.equal(await evaluate('entries().length'), 1)
      assert.equal(await evaluate('entries()[0].querySelector("strong").textContent'), 'feature/beta')
      assert.match(await evaluate('entries()[0].querySelector(".cleanup-verdict").textContent'), /Есть незакоммиченные изменения/)
      assert.ok(await evaluate('document.querySelector("button[type=submit]").disabled'))
      assert.deepEqual(await evaluate('requests.slice(1)'), [{
        url: '/api/worktrees/cleanup/preview', body: { operation: 'remove', rows: [{ workspaceId: 'one', path: folder + 'checkout-2' }] },
      }])
      await screenshot(`preview-${width}-${theme}`)
      await evaluate('[...document.querySelectorAll(".cleanup-stage button")].find(b => b.textContent === "Проверить скрытие остальных").click()')
      await waitFor(() => evaluate('document.querySelector(".cleanup-verdict")?.textContent === "Можно скрыть"'), 'hide preview')
      assert.equal(await evaluate('document.querySelector("button[type=submit]").textContent'), 'Скрыть (1)')
      assert.deepEqual(await evaluate('requests.slice(2)'), [{
        url: '/api/worktrees/cleanup/preview', body: { operation: 'sleep', rows: [{ workspaceId: 'one', path: folder + 'checkout-2' }] },
      }])
    }
  }
  if (!baseline) {
    await load(1100, 'dark', '&all')
    assert.deepEqual(await evaluate('[...document.querySelectorAll(".cleanup-project > summary")].map(x => x.textContent.trim())'), ['Учебный проект 7', 'Второй проект 1'])
    await evaluate(`(() => {
      const input = document.querySelector('.cleanup-tools input')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'checkout-2')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await waitFor(() => evaluate('entries().length === 1'), 'path filter')
    assert.equal(await evaluate('entries()[0].querySelector("strong").textContent'), 'feature/beta')
    await evaluate('document.querySelector(".cleanup-search input").focus()')
    await screenshot('typed-search')

    await load(1100, 'dark', '&limit')
    await evaluate('document.querySelector(".cleanup-toolbar input").click()')
    assert.equal(await evaluate('entries().filter(row => row.querySelector("input").checked).length'), 150)
    assert.equal(await evaluate('entries().filter(row => row.querySelector("input").disabled).length'), 8)
  }
  console.log(baseline ? 'Reproduced duplicate labels and absolute paths' : 'Cleanup modal checks passed')
} finally {
  socket?.close()
  if (chrome?.exitCode === null) {
    const exited = once(chrome, 'exit')
    chrome.kill()
    await exited
  }
  await vite?.close()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
