// Run with node test/browser/sidebar-worktree-loading.mjs and an isolated Chromium executable.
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
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sidebar-worktree-'))
const repo = fileURLToPath(new URL('../..', import.meta.url))
let vite, chrome, socket
let failEmpty
let releaseSlow, releaseFast
const slow = new Promise(resolve => { releaseSlow = resolve })
const fast = new Promise(resolve => { releaseFast = resolve })
const counts = new Map()
const origin = 'a'.repeat(40)
const head = 'b'.repeat(40)
const fixture = `
  import React from 'react'
  import { createRoot } from 'react-dom/client'
  import { Sidebar } from '/src/components/Sidebar.tsx'
  import { setSbPrefs } from '/src/components/WorkspaceParams.tsx'
  import { getState, setState, activeTabOfView } from '/src/store.ts'
  import '/src/styles/tokens.css'
  import '/src/styles/base.css'
  import '/src/styles/layout.css'
  const ws = (id) => ({ id, name: id, path: '/synthetic/' + id, isGit: true, kind: 'repo' })
  for (const id of ['fast', 'slow', 'empty']) localStorage.setItem('harness.draft.sb:open:' + id, 'true')
  const now = Date.now()
  setState({ workspaces: ['fast', 'slow', 'empty'].map(ws), loaded: true,
    sessions: [{ id: 'existing', kind: 'chat', agent: 'mock', title: 'Delivered chat',
      status: 'idle', preview: '', cwd: '/synthetic/checkouts/feature/subfolder', workspaceId: 'fast',
      worktreePath: '/synthetic/checkouts/feature', worktreeKind: 'linked',
      createdAt: now, lastActivityAt: now, updatedAt: now },
      { id: 'cli', kind: 'chat', agent: 'mock', title: 'Imported chat', origin: 'cli',
        status: 'idle', preview: '', cwd: '/synthetic/checkouts/feature', workspaceId: 'fast',
        worktreePath: '/synthetic/checkouts/feature', worktreeKind: 'linked',
        createdAt: now, lastActivityAt: now, updatedAt: now }] })
  setSbPrefs({ showCli: false })
  window.fixture = { getState, activeTabOfView, setSbPrefs }
  createRoot(document.querySelector('#root')).render(React.createElement(Sidebar))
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

try {
  vite = await createServer({
    configFile: false, root: path.join(repo, 'web'), cacheDir: path.join(root, 'vite'),
    server: { host: '127.0.0.1', port: 0, hmr: false },
    esbuild: { jsx: 'automatic' },
    plugins: [{
      name: 'sidebar-fixture',
      resolveId(id) { if (id === '/fixture.tsx') return '/fixture.tsx' },
      load(id) { if (id === '/fixture.tsx') return fixture },
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (req.url === '/') {
            res.setHeader('content-type', 'text/html; charset=utf-8')
            return res.end('<div id="root"></div><script type="module" src="/fixture.tsx"></script>')
          }
          if (!req.url.startsWith('/api/')) return next()
          const match = /^\/api\/workspaces\/(\w+)\/worktrees(\?enrich=1)?$/.exec(req.url)
          let body = []
          if (match) {
            const [, id, enrich] = match
            counts.set(id + !!enrich, (counts.get(id + !!enrich) ?? 0) + 1)
            if (id === 'slow') {
              await slow
              body = [
                { path: '/synthetic/checkouts/detached', branch: null, main: false, detached: true, head,
                  meta: { createdFrom: { ref: '', commit: origin } } },
                { path: '/synthetic/checkouts/external', branch: 'external', main: false, head, comparisonBase: 'trunk' },
              ]
            }
            if (id === 'fast') {
              await fast
              body = [{ path: '/synthetic/checkouts/feature', branch: 'feature', main: false, head, comparisonBase: 'trunk',
                meta: { createdFrom: { ref: 'HEAD', commit: origin }, label: 'Длинное ' + 'имя '.repeat(24) },
                ...(enrich && { dirty: 2 }) }]
            }
            if (id === 'empty' && counts.get('emptyfalse') === 1) {
              res.writeHead(200, { 'content-type': 'application/json', 'content-length': 100 })
              res.write('[')
              await new Promise(resolve => { failEmpty = resolve })
              res.destroy()
              return
            }
          }
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify(body))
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
  await call('Page.navigate', { url })
  await waitFor(() => counts.has('fastfalse') && counts.has('slowfalse') && failEmpty, 'three pending Git requests')
  const chat = 'document.querySelector("#project-children-fast [data-session-id=existing]")'
  const tree = 'document.querySelector("#project-children-fast .tree-wt-target")'
  assert.ok(await evaluate(`!!${chat}`), 'the delivered chat must render while Git is blocked')
  assert.match(await evaluate(`${tree}.getAttribute('aria-description')`), /Ожидаются сведения Git/)
  assert.equal(await evaluate('document.querySelectorAll("#project-children-fast .tree-wt .actions button").length'), 0)
  assert.ok(await evaluate('!!document.querySelector("#project-children-empty .tree-skel")'))
  assert.equal(await evaluate('document.querySelectorAll("[data-session-id=cli]").length'), 0)
  await evaluate('fixture.setSbPrefs({ group: "status" })')
  await waitFor(() => evaluate('!!document.querySelector(".tree-flat [role=group] [data-session-id=existing]")'), 'grouped provisional chat')
  await evaluate('fixture.setSbPrefs({ group: "project" })')
  await waitFor(() => evaluate(`!!${chat}`), 'project provisional chat')
  await evaluate(`window.earlyChat = ${chat}; earlyChat.querySelector('.label').click()`)
  assert.equal(await evaluate('fixture.activeTabOfView(fixture.getState())'), 's:existing')
  assert.equal(await evaluate('fixture.getState().view.cwd'), '/synthetic/checkouts/feature')
  releaseFast()
  await waitFor(() => evaluate('fixture.getState().worktrees.fast?.[0]?.dirty === 2'), 'fast project enriched while slow is blocked')
  assert.equal(await evaluate(`${chat} === earlyChat`), true, 'the chat DOM node survives Git arrival')
  assert.equal(await evaluate('document.querySelectorAll("#project-children-fast [data-session-id=existing]").length'), 1)
  await evaluate('document.querySelector(".sidebar").style.width = "240px"')
  assert.equal(await evaluate('document.querySelector(".sidebar").getBoundingClientRect().width'), 240)
  assert.deepEqual(await evaluate(`(() => {
    const row = ${tree}
    row.focus()
    const badge = row.querySelector('.wt-origin')
    return [document.activeElement === row, badge.textContent, badge.clientWidth >= badge.scrollWidth,
      badge.getBoundingClientRect().right <= row.getBoundingClientRect().right]
  })()`), [true, 'От aaaaaaa', true, true])
  const details = await evaluate(`${tree}.dataset.tip`)
  assert.equal(await evaluate(`${tree}.getAttribute('aria-description')`), details)
  assert.ok(details.includes('Создано от ' + origin))
  assert.ok(details.includes('Текущий HEAD · ' + head))
  assert.ok(details.includes('База сравнения · trunk'))
  assert.equal(counts.get('fastfalse'), 1)
  assert.equal(counts.get('fasttrue'), 1)
  failEmpty()
  const retry = 'document.querySelector("#project-children-empty button")'
  await waitFor(() => evaluate(`!!${retry}`), 'retry after connection loss')
  await evaluate(`${retry}.click()`)
  await waitFor(() => evaluate('fixture.getState().worktrees.empty?.length === 0'), 'successful empty Git list')
  assert.equal(counts.get('emptyfalse'), 2)
  assert.equal(counts.has('emptytrue'), false)
  await evaluate('fixture.setSbPrefs({ showCli: true })')
  releaseSlow()
  await waitFor(() => evaluate('document.querySelectorAll("#project-children-slow .sb-disclosure-trigger").length === 2'), 'slow project grouped')
  const groups = await evaluate('[...document.querySelectorAll("#project-children-slow .sb-disclosure-trigger .label")].map(el => el.textContent)')
  assert.ok(groups.includes('От коммита aaaaaaa (1)'))
  assert.ok(groups.includes('Сравнение с trunk (1)'))
  const slowDetails = await evaluate('[...document.querySelectorAll("#project-children-slow .tree-wt-target")].map(el => el.dataset.tip)')
  assert.ok(slowDetails.some(tip => tip.includes('HEAD отсоединён') && tip.includes('Создано от ' + origin)))
  assert.ok(slowDetails.some(tip => tip.includes('Внешнее дерево') && tip.includes('База сравнения · trunk')))
  console.log('Sidebar cold start, independent enrichment and retry passed')
} finally {
  releaseFast()
  releaseSlow()
  failEmpty?.()
  socket?.close()
  if (chrome && chrome.exitCode === null && chrome.pid) {
    const exited = once(chrome, 'exit')
    chrome.kill()
    await exited
  }
  await vite?.close()
  await fs.rm(root, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 })
}
