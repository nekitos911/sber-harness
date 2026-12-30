// node test/browser/floating.mjs — only the two components, no runtime or user profile.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

process.env.HARNESS_TEST_NO_REAL_CLI = '1'
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'floating-'))
const result = Promise.withResolvers()
let vite, chrome, timer
try {
  vite = await createServer({
    root: fileURLToPath(new URL('../../web', import.meta.url)), cacheDir: path.join(temp, 'vite'),
    configFile: false, envDir: false, server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client', 'lucide-react'] },
    plugins: [{
      name: 'floating-test',
      resolveId(id) { if (id === '/fixture.tsx') return id },
      load(id) { if (id === '/fixture.tsx') return fs.readFile(new URL('./floating.fixture.tsx', import.meta.url), 'utf8') },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === '/result' && req.method === 'POST') {
            let body = ''
            req.on('data', chunk => { body += chunk })
            req.on('end', () => { res.end(); result.resolve(body) })
          } else if (req.url === '/') {
            res.setHeader('content-type', 'text/html; charset=utf-8')
            res.end('<!doctype html><div id="root"></div><script type="module" src="/fixture.tsx"></script>')
          } else next()
        })
      },
    }],
  })
  await vite.listen()
  chrome = spawn(process.env.HARNESS_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--disable-background-networking', '--disable-sync', '--disable-extensions',
    '--disable-component-update', '--no-first-run', '--no-default-browser-check', '--window-size=1100,800',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--user-data-dir=' + path.join(temp, 'profile'),
    'http://127.0.0.1:' + vite.httpServer.address().port,
  ], { stdio: 'ignore', windowsHide: true })
  chrome.on('error', result.reject)
  chrome.on('exit', code => result.reject(new Error('Chrome exited: ' + code)))
  timer = setTimeout(() => result.reject(new Error('Floating fixture timed out')), 20000)
  assert.equal(await result.promise, 'ok')
  console.log('Floating geometry passed')
} finally {
  clearTimeout(timer)
  if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const exited = once(chrome, 'exit')
    chrome.kill()
    await exited
  }
  await vite?.close()
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 5 })
}
