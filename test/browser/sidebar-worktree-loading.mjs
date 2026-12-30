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
        createdAt: now, lastActivityAt: now, updatedAt: now },
      { id: 'mainchat', kind: 'chat', agent: 'mock', title: 'Проверка расчётов',
        status: 'idle', preview: '', cwd: '/synthetic/slow', workspaceId: 'slow',
        worktreePath: '/synthetic/slow', worktreeKind: 'main',
        createdAt: now, lastActivityAt: now, updatedAt: now },
      { id: 'moving', kind: 'chat', agent: 'mock', title: 'Moving chat',
        status: 'idle', preview: '', cwd: '/synthetic/checkouts/detached', workspaceId: 'slow',
        worktreePath: '/synthetic/checkouts/detached', worktreeKind: 'linked',
        createdAt: now, lastActivityAt: now, updatedAt: now }] })
  setSbPrefs({ showCli: false })
  window.fixture = { getState, setState, activeTabOfView, setSbPrefs }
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
                { path: '/synthetic/slow', branch: 'trunk', main: true, head: origin },
                { path: '/synthetic/checkouts/detached', branch: null, main: false, detached: true, head,
                  meta: { createdBy: 'user', createdFrom: { ref: '', commit: origin } } },
                { path: '/synthetic/checkouts/external', branch: 'external', main: false, head, comparisonBase: 'trunk' },
                { path: '/synthetic/checkouts/local', branch: 'topic/' + 'long-branch-name-'.repeat(10), main: false,
                  head, comparisonBase: 'develop', dirty: 3, meta: { createdBy: 'user', createdFrom: { ref: 'refs/heads/trunk', commit: origin }, label: 'Длинный ярлык ' + 'дерева '.repeat(24) } },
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
  await call('Emulation.setDeviceMetricsOverride', { width: 900, height: 900, deviceScaleFactor: 1, mobile: false })
  await call('Page.navigate', { url })
  await waitFor(() => counts.has('fastfalse') && counts.has('slowfalse') && failEmpty, 'three pending Git requests')
  const chat = 'document.querySelector("#project-children-fast [data-session-id=existing]")'
  const moving = 'document.querySelector("#project-children-slow [data-session-id=moving]")'
  const tree = 'document.querySelector("#project-children-fast .tree-wt-target")'
  assert.ok(await evaluate(`!!${chat}`), 'the delivered chat must render while Git is blocked')
  assert.equal(await evaluate(`!!${moving} && !${moving}.closest('.sb-spaces')`), true)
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
    const name = row.querySelector('.label')
    const subtitle = row.querySelector('.wt-origin')
    return [document.activeElement === row, name.textContent.startsWith('Длинное '), subtitle.textContent,
      subtitle.offsetTop > name.offsetTop, subtitle.clientWidth > 0,
      subtitle.getBoundingClientRect().right <= row.getBoundingClientRect().right]
  })()`), [true, true, 'feature', true, true, true])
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
  const currentGroup = 'document.querySelector("#project-children-slow .sb-spaces [role=group]")'
  const currentTrigger = `${currentGroup}.previousElementSibling`
  await waitFor(() => evaluate(`!!${currentGroup}`), 'linked child under confirmed parent')
  assert.equal(await evaluate(`${currentTrigger}.getAttribute('aria-label')`), 'Ответвления от trunk (1)')
  assert.equal(await evaluate(`${currentGroup}.getAttribute('aria-label')`), 'Ответвления от trunk (1)')
  assert.equal(await evaluate(`${moving}.closest('.sb-spaces')`), null)
  assert.equal(await evaluate('document.querySelectorAll("[data-session-id=moving]").length'), 1)
  assert.equal(await evaluate('fixture.activeTabOfView(fixture.getState())'), 's:existing')
  assert.equal(await evaluate(`${currentGroup}.closest('.wt').querySelector('.tree-wt .label').textContent.trim()`), 'trunk')
  const outside = 'document.querySelector("#project-children-slow .tree-wt[data-tip^=external]")'
  assert.equal(await evaluate(`${outside}.closest('.sb-spaces')`), null)
  await evaluate(`${currentTrigger}.click()`)
  assert.equal(await evaluate(`${currentTrigger}.getAttribute('aria-expanded')`), 'false')
  assert.equal(await evaluate(`!!${moving} && !!document.querySelector('[data-session-id=mainchat]')`), true)
  await evaluate('fixture.setSbPrefs({ showCli: false })')
  await waitFor(() => evaluate(`!${outside}`), 'external checkout filtered')
  await evaluate('fixture.setSbPrefs({ showCli: true })')
  await waitFor(() => evaluate(`!!${outside}`), 'external checkout restored')
  assert.equal(await evaluate(`${currentTrigger}.getAttribute('aria-expanded')`), 'false')
  await evaluate(`${currentTrigger}.click()`)
  const chatToggle = 'document.querySelector("#project-children-slow .tree-wt .caret")'
  await evaluate(`${chatToggle}.click()`)
  assert.equal(await evaluate(`!!${currentGroup}.querySelector('.tree-wt') && !document.querySelector('[data-session-id=mainchat]')`), true)
  await evaluate(`${chatToggle}.click()`)
  const longRow = `${currentGroup}.querySelector('[data-tip^="topic/"]').closest('.tree-wt')`
  assert.deepEqual(await evaluate(`(() => {
    const row = ${longRow}
    const title = row.querySelector('.label')
    const subtitle = row.querySelector('.wt-origin')
    const actions = row.querySelector('.actions')
    const action = actions.querySelector('button')
    action.focus()
    const hit = action.getBoundingClientRect()
    return [title.offsetWidth > 0 && title.scrollWidth > title.clientWidth,
      subtitle.textContent.startsWith('topic/'), subtitle.scrollWidth > subtitle.clientWidth,
      title.getBoundingClientRect().right <= actions.getBoundingClientRect().left,
      actions.getBoundingClientRect().right <= row.getBoundingClientRect().right,
      document.activeElement === action, action.contains(document.elementFromPoint(hit.x + hit.width / 2, hit.y + hit.height / 2))]
  })()`), [true, true, true, true, true, true, true])
  const slowDetails = await evaluate('[...document.querySelectorAll("#project-children-slow .tree-wt-target")].map(el => el.dataset.tip)')
  assert.ok(slowDetails.some(tip => tip.includes('HEAD отсоединён') && tip.includes('Создано от ' + origin)))
  assert.ok(slowDetails.some(tip => tip.includes('Внешнее дерево') && tip.includes('База сравнения · trunk')))
  if (process.env.HARNESS_TEST_SIDEBAR_SCREENSHOT) {
    const file = process.env.HARNESS_TEST_SIDEBAR_SCREENSHOT
    const clip = await evaluate(`(() => {
      const { x, y, width, height } = document.querySelector('.sidebar').getBoundingClientRect()
      return { x, y, width, height, scale: 1 }
    })()`)
    const { data } = await call('Page.captureScreenshot', { clip })
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, Buffer.from(data, 'base64'))
  }
  await evaluate('document.querySelector(\'[aria-label="Свернуть вложения проекта «slow»"]\').click()')
  await waitFor(() => evaluate(`${currentTrigger}.getAttribute("aria-expanded") === "false" && !${moving}`), 'collapse children for one project')
  assert.equal(await evaluate(`!!${chat}`), true, 'another project keeps its chat')
  await evaluate('document.querySelector(\'[aria-label="Свернуть все проекты"]\').click()')
  await waitFor(() => evaluate('[...document.querySelectorAll(".sb-project-list .tree-children")].every(node => node.hidden)'), 'collapse all projects')
  assert.equal(await evaluate('fixture.activeTabOfView(fixture.getState())'), 's:existing')
  assert.equal(await evaluate('document.getElementById("sidebar-projects").hidden'), false)
  await evaluate(`(() => {
    document.querySelector('.sidebar').style.width = '414px'
    fixture.setSbPrefs({ showTime: true })
    const base = fixture.getState().sessions[0]
    const sessions = [0, 35, 180].map((minutes, i) => ({...base, id: 'pin' + i, pinnedAt: Date.now() - i,
      title: 'Проверка длинного имени проекта '.repeat(3), lastActivityAt: Date.now() - minutes * 60000,
      createdAt: Date.now() - 86400000, parentId: i === 2 ? 'pin0' : null }))
    fixture.setState({ sessions })
  })()`)
  const times = '[...document.querySelectorAll("#sidebar-pins .sess-time")]'
  await waitFor(() => evaluate(`${times}.length === 3 && ${times}.every((t, _, all) => t.offsetWidth && t.offsetWidth === all[0].offsetWidth)`),
    'the three different time labels to align')
  const geometry = `(() => ${times}.map(el => {
    const row = el.closest('.tree-sess'), box = el.getBoundingClientRect()
    const text = document.createRange()
    text.selectNodeContents(el)
    return { gap: row.getBoundingClientRect().right - box.right, width: box.width, text: text.getBoundingClientRect().width,
      titleEnd: row.querySelector('.label').getBoundingClientRect().right - row.getBoundingClientRect().left }
  }))()`
  const before = await evaluate(geometry)
  assert.ok(before.every(t => t.gap <= 8 && t.gap >= 0), JSON.stringify(before))
  const widest = Math.max(...before.map(t => t.text))
  assert.ok(before.every(t => Math.abs(t.width - widest) < 1), JSON.stringify(before))
  assert.equal(await evaluate('document.querySelectorAll("#sidebar-pins .sess-parent").length'), 1)
  const probe = 'document.querySelector("#sidebar-pins .tree-sess")'
  assert.deepEqual(await evaluate(`(() => {
    const row = ${probe}, action = row.querySelector('.actions button')
    action.focus()
    return [getComputedStyle(row.querySelector('.sess-time')).visibility,
      getComputedStyle(row.querySelector('.actions')).opacity,
      row.querySelector('.label').getBoundingClientRect().right <= action.getBoundingClientRect().left]
  })()`), ['hidden', '1', true])
  assert.deepEqual((await evaluate(geometry)).map(t => t.titleEnd), before.map(t => t.titleEnd))
  await evaluate('fixture.setState({ sessions: fixture.getState().sessions.map(s => ({ ...s, lastActivityAt: Date.now() - 7200000 })) })')
  await waitFor(async () => (await evaluate(geometry)).every(t => t.width < widest && Math.abs(t.width - t.text) < 1), 'the time column to shrink with the labels')
  await evaluate('fixture.setSbPrefs({ showTime: false })')
  await waitFor(() => evaluate(`${times}.length === 0`), 'hide time without hiding the menu')
  assert.ok(await evaluate(`!!${probe}.querySelector('.actions button')`))
  // Пустая папка открывается без создания чата. Скрытие папок не меняет адрес общего обзора.
  await evaluate(`fixture.setState({ workspaces: [
    { id: 'root', name: 'Общая папка', kind: 'root', path: '/synthetic' },
    { id: 'plain', name: 'Договоры', kind: 'folder', path: '/synthetic/contracts' },
    ...fixture.getState().workspaces,
  ] })`)
  const plain = 'document.querySelector("#sidebar-projects .project-target")'
  await waitFor(() => evaluate(`${plain}?.innerText === "Договоры"`), 'пустая папка')
  await evaluate(`${plain}.click()`)
  assert.deepEqual(await evaluate('fixture.getState().view'), { kind: 'wt', cwd: '/synthetic/contracts', overview: true })
  await evaluate('fixture.setSbPrefs({ folders: false })')
  await waitFor(() => evaluate('!document.querySelector(".tree-group[data-root]")'), 'скрытая общая папка')
  await evaluate('document.querySelector(".sb-shared").click()')
  assert.deepEqual(await evaluate('fixture.getState().view'), { kind: 'wt', cwd: '/synthetic', overview: true })
  await evaluate('fixture.setSbPrefs({ folders: true })')
  await evaluate('document.querySelector(".sb-search input").focus()')
  await call('Input.insertText', { text: 'Договоры' })
  await waitFor(() => evaluate(`!!${plain}?.dataset.match`), 'поиск папки без чатов')
  assert.ok(await evaluate('!!document.querySelector(".tree-group[data-root] .sb-section-toggle")'))
  assert.ok(await evaluate('!!document.querySelector("#sidebar-pins .tree-sess")'))
  assert.equal(await evaluate(`${plain}.querySelector('mark')?.textContent`), 'Договоры')
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
  assert.equal(await evaluate('fixture.getState().view.cwd'), '/synthetic/contracts')
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  assert.equal(await evaluate('document.querySelector(".sb-search input").value'), '')
  await evaluate('fixture.setSbPrefs({ projectNames: { fast: "Платежи", slow: "Платежи" } })')
  await evaluate('document.querySelector(".sb-params").click()')
  const projectFilter = '[...document.querySelectorAll(".sbp-row")].find(row => row.textContent.includes("Видимые проекты"))'
  await waitFor(() => evaluate(`!!${projectFilter}`), 'фильтр проектов')
  await evaluate(`${projectFilter}.click()`)
  await waitFor(() => evaluate('document.activeElement.matches(".sbp-sub input[type=search]")'), 'фокус поиска в фильтре')
  assert.deepEqual(await evaluate(`[...document.querySelectorAll(".sbp-project button")].map(b => b.ariaLabel)
    .filter(label => label.startsWith("Только Платежи"))`), ['Только Платежи · fast', 'Только Платежи · slow'])
  await evaluate('document.querySelector(".sbp-back").click()')
  assert.equal(await evaluate(`document.activeElement === ${projectFilter}`), true)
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
