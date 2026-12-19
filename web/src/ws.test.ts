import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { StreamBatch } from './lib/streamBatch.ts'
import * as pages from './lib/transcriptPages.ts'

// Use the real GET limiter and stream reducer with a controllable response body.
const source = ['api', 'ws'].map(name => stripTypeScriptTypes(readFileSync(new URL('./' + name + '.ts', import.meta.url), 'utf8'))
  .replace(/^import .*$/gm, '').replace(/^export \{.*$/gm, '').replace(/^export /gm, '')).join('\n')

function fixture() {
  const state = { conn: 'open', authExpired: false, messages: {}, transcripts: {}, sessions: [{ id: 'large' }, { id: 'other' }] }
  const calls: { path: string; method: string; signal: AbortSignal; reply: (r: Response) => void; fail: () => void }[] = []
  const delays: (() => void)[] = []
  let visible = 'large'
  const client = runInNewContext(source + '\nstreamId = "socket-a"; ({loadMessages, apply, start() { connect(); return socket }})', {
    ...pages, StreamBatch, Blob, AbortSignal, AbortController, URLSearchParams, URL,
    WebSocket: class { static OPEN = 1; readyState = 1; send() {} },
    location: { protocol: 'http:', host: 'fixture.invalid' }, window: { clearTimeout() {}, setTimeout() {} },
    batch: fn => fn(), wakeReceiptChecks() {},
    document: { querySelector() {}, addEventListener() {} }, setTimeout: (fn: () => void) => delays.push(fn), clearTimeout,
    createWorktreeLoader: () => ({}), closeSessionTab() {}, saveDraft() {},
    activeTabOfView: () => 's:' + visible, getState: () => state,
    setState: patch => Object.assign(state, typeof patch === 'function' ? patch(state) : patch),
    upsert: (rows, msg) => [...rows.filter(m => m.id !== msg.id), msg],
    without: (rows, id) => rows.filter(m => m.id !== id),
    fetch: (path, opts) => new Promise((reply, fail) => calls.push({ path, ...opts, reply, fail })),
  })
  const frame = (id: string, seq: number) => client.apply({ t: 'msg', sessionId: 'large', seq, msg: { id, kind: 'assistant' } })
  return { ...client, calls, state, frame, delays, show(id: string) { visible = id } }
}

const page = (id: string, cursor: number) => Response.json({
  items: [{ id, kind: 'assistant' }], first: null, refs: [], offset: 0, before: null, after: null, cursor,
})

test('a slow first page can be replaced without losing live frames or applying its late reply', async () => {
  const f = fixture()
  const slow = f.loadMessages('large')
  f.show('other')
  const other = f.loadMessages('other')
  f.calls[1].reply(page('quick', 1))
  await other
  f.show('large')
  assert.equal(f.loadMessages('large'), slow)
  f.frame('already covered', 2)
  f.frame('before retry', 4)
  const current = f.loadMessages('large', { restart: true })
  assert.notEqual(current, slow)
  assert.ok(f.calls[0].signal.aborted)
  assert.equal(f.calls[2].path, f.calls[0].path)
  assert.match(f.calls[2].path, /stream=socket-a/)
  f.frame('after retry', 5)
  f.calls[2].reply(page('snapshot', 3))
  await current
  f.calls[0].reply(page('obsolete', 8))
  await slow
  f.frame('obsolete', 3)
  assert.deepEqual(Array.from(f.state.messages.large, m => m.id), ['snapshot', 'before retry', 'after retry'])
  assert.equal(f.state.messages.other[0].id, 'quick')
  assert.deepEqual(f.calls.map(c => c.method), ['GET', 'GET', 'GET'])
})

test('a deleted chat cannot retry or expire authentication through a late response', async () => {
  const f = fixture()
  const pending = f.loadMessages('large')
  f.apply({ t: 'session.del', id: 'large' })
  assert.ok(f.calls[0].signal.aborted)
  f.calls[0].reply(new Response('', { status: 401 }))
  await pending
  assert.equal(f.state.authExpired, false)
  assert.equal(f.state.messages.large, undefined)
  assert.equal(f.calls.length, 1)
})

const nextTick = () => new Promise(resolve => setImmediate(resolve))

test('a replaced attempt cannot resume its scheduled retry or remove the replacement', async () => {
  const f = fixture()
  const first = f.loadMessages('large')
  f.calls[0].fail()
  await nextTick()
  const next = f.loadMessages('large', { restart: true })
  f.delays.shift()!()
  await first
  assert.equal(f.loadMessages('large'), next)
  assert.equal(f.calls.length, 2)
  f.calls[1].reply(page('current', 4))
  await next
  assert.equal(f.state.messages.large[0].id, 'current')
})

test('reconnection discards old socket frames even when their sequence is greater', async () => {
  const f = fixture()
  const socket = f.start()
  socket.onopen()
  const old = f.loadMessages('large')
  f.frame('previous stream', 101)
  socket.onclose()
  assert.ok(f.calls[1].signal.aborted)
  f.calls[0].reply(Response.json({}))
  const next = f.start()
  next.onopen()
  next.onmessage({ data: JSON.stringify({ t: 'streams.ready', id: 'socket-b' }) })
  const fresh = f.loadMessages('large')
  assert.match(f.calls[3].path, /stream=socket-b/)
  f.frame('current stream', 2)
  f.calls[3].reply(page('current snapshot', 1))
  await fresh
  f.calls[1].reply(page('previous snapshot', 100))
  await old
  assert.deepEqual(Array.from(f.state.messages.large, m => m.id), ['current snapshot', 'current stream'])
  next.onclose()
  f.calls[2].reply(Response.json({}))
})

test('a replaced read releases the visible slot above four background reads without replaying a send', async () => {
  const f = fixture()
  const background = ['a', 'b', 'c', 'd'].map(f.loadMessages)
  const cold = f.loadMessages('large')
  assert.equal(f.calls.length, 5)
  f.calls[4].signal.addEventListener('abort', f.calls[4].fail)
  const retry = f.loadMessages('large', { restart: true })
  await nextTick()
  assert.equal(f.calls.length, 6)
  f.calls[5].reply(page('recovered', 12))
  await Promise.all([cold, retry])
  assert.equal(f.state.messages.large[0].id, 'recovered')
  assert.equal(f.delays.length, 0)
  for (const call of f.calls.slice(0, 4)) call.reply(page('cached', 11))
  await Promise.all(background)
  assert.ok(f.calls.every(c => c.method === 'GET'))
})

test('a transport loss still retries just once and a failed refresh retains the cached tail', async () => {
  const f = fixture()
  const initial = f.loadMessages('large')
  f.calls[0].reply(page('saved', 5))
  await initial
  const refresh = f.loadMessages('large')
  f.calls[1].fail()
  await nextTick()
  f.frame('live', 6)
  assert.equal(f.delays.length, 1)
  f.delays.shift()!()
  await nextTick()
  f.calls[2].fail()
  await assert.rejects(refresh, { responseLost: true })
  assert.equal(f.calls.length, 3)
  assert.equal(f.delays.length, 0)
  assert.deepEqual(Array.from(f.state.messages.large, m => m.id), ['saved', 'live'])
})
