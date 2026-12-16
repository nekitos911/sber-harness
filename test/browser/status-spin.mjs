// Run with node test/browser/status-spin.mjs and an isolated Chromium executable.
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
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'status-spin-'))
const web = fileURLToPath(new URL('../../web', import.meta.url))
const fixture = `
  import React from 'react'
  import { createRoot } from 'react-dom/client'
  import { StatusIcon } from '/src/components/bits.tsx'
  import '/src/store.ts'
  import '/src/styles/tokens.css'
  import '/src/styles/base.css'
  import '/src/styles/layout.css'
  import '/src/styles/motion.css'
  const root = createRoot(document.querySelector('#root'))
  window.renderRows = (ids, hidden = false) => root.render(ids.map(id =>
    <div key={id} id={id} className="tree-row" style={{ display: hidden && id === 'second' ? 'none' : undefined }}>
      <StatusIcon session={{ status: 'running', kind: 'chat' }} tip="Fixture tooltip" />
      {id}
    </div>
  ))
  window.renderRows(['first'])
`

async function waitFor(probe) {
  for (let attempt = 0; attempt < 160; attempt++) {
    const result = await probe()
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('Timed out waiting for the fixture or Chromium')
}

let vite, chrome, socket
try {
  vite = await createServer({
    configFile: false, root: web, cacheDir: path.join(root, 'vite'),
    server: { host: '127.0.0.1', port: 0, hmr: false },
    esbuild: { jsx: 'automatic' },
    plugins: [{
      name: 'status-spin-fixture',
      resolveId(id) { if (id === '/fixture.tsx') return '/fixture.tsx' },
      load(id) { if (id === '/fixture.tsx') return fixture },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url !== '/') return next()
          res.setHeader('content-type', 'text/html; charset=utf-8')
          res.end('<div id="root"></div><script type="module" src="/fixture.tsx"></script>')
        })
      },
    }],
  })
  await vite.listen()
  chrome = spawn(process.env.HARNESS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-background-networking', '--disable-sync', '--disable-extensions',
    '--disable-component-update', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--user-data-dir=' + path.join(root, 'profile'),
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true })
  await once(chrome, 'spawn')
  const port = await waitFor(async () => Number((await fs.readFile(path.join(root, 'profile', 'DevToolsActivePort'), 'utf8').catch(() => '')).split(/\r?\n/)[0]))
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
  socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl)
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
    const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }

  await call('Page.navigate', { url: 'http://127.0.0.1:' + vite.httpServer.address().port })
  await waitFor(() => evaluate('document.querySelector("#first .st")?.getAnimations()[0]?.playState === "running"'))
  assert.equal(await evaluate('visualViewport.scale'), 1)
  await evaluate(`window.spinStyle = (icon, pseudo) => {
    const style = getComputedStyle(icon, pseudo)
    const matrix = new DOMMatrixReadOnly(style.transform === 'none' ? undefined : style.transform)
    return { angle: Math.atan2(matrix.b, matrix.a) * 180 / Math.PI, duration: style.animationDuration,
      easing: style.animationTimingFunction }
  }
  window.sample = () => [...document.querySelectorAll('.tree-row .st')].map(icon => ({
    ...spinStyle(icon), animations: icon.getAnimations().length
  }))`)
  const phaseChecks = []
  async function aligned(label, count) {
    const samples = await evaluate('new Promise(resolve => requestAnimationFrame(() => resolve(sample())))')
    assert.equal(samples.length, count)
    const differences = samples.slice(1).map(({ angle }) => Math.abs((angle - samples[0].angle + 540) % 360 - 180))
    console.log(label, JSON.stringify({ samples, differences }))
    phaseChecks.push({ label, differences })
    return samples
  }
  const rows = ['first', 'second', 'third']
  async function render(ids, hidden = false) {
    await evaluate(`renderRows(${JSON.stringify(ids)}, ${hidden})`)
    await waitFor(() => evaluate(`sample().length === ${ids.length} && sample().filter(icon => icon.animations === 1).length === ${ids.length - Number(hidden)}`))
    await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  }
  await new Promise(resolve => setTimeout(resolve, 223))
  await render(rows.slice(0, 2))
  const firstPair = await aligned('staggered mount', 2)
  await new Promise(resolve => setTimeout(resolve, 197))
  await render(rows)
  const expanded = await aligned('row added', 3)
  assert.notEqual(expanded[0].angle, firstPair[0].angle)
  await render(rows, true)
  assert.equal((await evaluate('sample()'))[1].animations, 0)
  await new Promise(resolve => setTimeout(resolve, 153))
  await render(rows)
  await aligned('display restored', 3)
  await render(['first', 'third'])
  await new Promise(resolve => setTimeout(resolve, 173))
  await render(rows)
  await aligned('row remounted', 3)
  assert.equal(await evaluate('document.querySelector("#second .st").dataset.tip'), 'Fixture tooltip')
  assert.ok(await evaluate('document.querySelector("#second [role=img][aria-label][data-s=running]") !== null'))

  await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await waitFor(() => evaluate('document.documentElement.dataset.motion === "economy"'))
  await render(rows.slice(0, 2))
  await new Promise(resolve => setTimeout(resolve, 167))
  await render(rows)
  for (const { duration, easing } of await aligned('reduced motion', 3)) {
    assert.equal(duration, '1.6s')
    assert.equal(easing, 'steps(16)')
  }
  await evaluate('document.documentElement.dataset.motion = "off"')
  assert.ok((await evaluate('sample()')).every(icon => icon.animations === 0 && icon.angle === 0))
  for (const { label, differences } of phaseChecks) {
    assert.ok(differences.every(difference => difference < 0.1), label)
  }

  await evaluate(`document.documentElement.dataset.motion = 'smooth'
    window.animationReads = 0
    const getAnimations = Element.prototype.getAnimations
    Element.prototype.getAnimations = function (...args) {
      window.animationReads++
      return getAnimations.apply(this, args)
    }`)
  await render(rows)
  await evaluate(`document.body.insertAdjacentHTML('beforeend',
    '<span class="run-ring"></span><span class="nav-dot" data-k="run"></span><span class="spinner"></span>')`)
  await waitFor(() => evaluate('document.querySelector(".spinner").getAnimations()[0]?.startTime > 0'))
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const [sidebar, worktree, nav] = await evaluate(`[
    spinStyle(document.querySelector('#first .st')).angle,
    spinStyle(document.querySelector('.run-ring')).angle,
    spinStyle(document.querySelector('.nav-dot'), '::before').angle,
  ]`)
  assert.equal(worktree, sidebar)
  assert.equal(nav, sidebar)
  const reads = await evaluate('animationReads')
  await call('Performance.enable')
  const layoutCount = async () => (await call('Performance.getMetrics')).metrics.find(metric => metric.name === 'LayoutCount').value
  const layouts = await layoutCount()
  await new Promise(resolve => setTimeout(resolve, 220))
  assert.equal(await evaluate('animationReads'), reads)
  assert.equal(await layoutCount(), layouts)
  assert.notEqual(await evaluate('spinStyle(document.querySelector("#first .st")).angle'), sidebar)
  console.log('Worktree and navigation align with chat rows. No animation reads or layouts during steady rotation.')

  if (process.env.HARNESS_TEST_SPIN_SCREENSHOT) {
    const { data } = await call('Page.captureScreenshot', { clip: { x: 0, y: 0, width: 220, height: 110, scale: 1 } })
    await fs.writeFile(process.env.HARNESS_TEST_SPIN_SCREENSHOT, Buffer.from(data, 'base64'))
  }
} finally {
  socket?.close()
  if (chrome?.pid && chrome.exitCode === null) {
    const exited = once(chrome, 'exit')
    chrome.kill()
    await exited
  }
  await vite?.close()
  await fs.rm(root, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 })
}
