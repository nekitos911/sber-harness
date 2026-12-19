import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const source = stripTypeScriptTypes(readFileSync(new URL('./outbox.ts', import.meta.url), 'utf8'))
  .replace(/^import (\{[^}]+\}) from ('[^']+')/gm, 'const $1 = require($2)')
  .replace(/^export /gm, '')

const receipt = (id: string) => ({ receipt: { id: 'fixture', clientMessageId: id, state: 'queued' } })
type Submission = { text: string; clientMessageId: string; deliveryMode: string; force?: boolean; cut?: boolean; intent?: string }

function browser() {
  const values = new Map<string, string>()
  const tabs = new Set<EventTarget>()
  const lateTimers: (() => void)[] = []
  let denied = false
  function tab(api: (method: string, route: string, body: Submission, opts?: { steerAdmissionVersion?: string }) => Promise<unknown>, version?: string) {
    const window = new EventTarget()
    tabs.add(window)
    const update = (key: string, newValue: string | null) => {
      if (denied) throw new DOMException('Storage full', 'QuotaExceededError')
      if (newValue === null) values.delete(key)
      else values.set(key, newValue)
      for (const other of tabs) {
        if (other !== window) queueMicrotask(() => other.dispatchEvent(Object.assign(new Event('storage'), { key, newValue })))
      }
    }
    const localStorage = {
      get length() { return values.size },
      key: (i: number) => [...values.keys()][i] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => update(key, value),
      removeItem: (key: string) => update(key, null),
    }
    const state = { conn: 'open', authExpired: false, features: ['routed-delivery'],
      sessions: [{ id: 'chat', kind: 'chat', status: 'idle', turnCount: 1, steerAdmissionVersion: version }] }
    const listeners = new Set<() => void>()
    const mod = {}
    runInNewContext(source + '\nObject.assign(exports, { useOutbox, deliver, dismissOutgoing, reconcileOutbox, cancelOutgoing, wakeReceiptChecks, syncOutbox, verifyReloadReceipts, reloadReceiptChat })', {
      exports: mod, window, localStorage, crypto, CustomEvent, performance, queueMicrotask,
      setTimeout: (callback: () => void, delay: number) => {
        if (delay >= 2000) lateTimers.push(callback)
        else queueMicrotask(callback)
      },
      require: (name: string) => ({
        react: { useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot() },
        '../api': { api, ApiError, errorText: (e: Error) => e.message },
        '../store': { getState: () => state, sessionContinuityId: (_sessions: unknown, id: string) => id,
          subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) } },
      })[name],
    })
    const outbox = mod as typeof import('./outbox.ts')
    return { ...outbox, read: () => Array.from(outbox.useOutbox('chat')), online: () => window.dispatchEvent(new Event('online')),
      replaceServer: () => Object.assign(state, { version: { version: '0.1.80' } }),
      stop: () => { state.sessions[0].status = 'done' }, connect: (conn: string) => {
      state.conn = conn
      listeners.forEach(listener => listener())
    } }
  }
  return { tab, values, nextLateRead: () => lateTimers.shift()?.(), denyWrites: () => { denied = true } }
}

class ApiError extends Error {
  status: number
  responseLost = false
  readonly data: unknown
  constructor(message: string, status: number, responseLost = false, data: unknown = { error: message }) {
    super(message)
    this.status = status
    this.responseLost = responseLost
    this.data = data
  }
}
test('an old question bubble settles on its exact resolved intake without POST or loss of uncertain messages', async () => {
  const group = browser()
  for (const id of ['old-choice', 'other', 'missing-receipt']) {
    group.values.set('harness.outbox.entry.' + id, JSON.stringify({
      sessionId: 'chat', id, text: id, routingStatus: 'routed', targetId: 'chat',
    }))
  }
  const calls: string[] = []
  const tab = group.tab(async (method, url) => {
    calls.push(method)
    if (url.endsWith('missing-receipt')) return { routingStatus: 'unknown_delivery', sessionId: 'chat' }
    return { routingStatus: 'routed', sessionId: 'chat', resolvedIntakeId: 'old-choice' }
  })
  tab.reconcileOutbox('chat')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(tab.read().map(item => item.id).sort(), ['missing-receipt', 'other'])
  assert.equal(group.values.has('harness.outbox.entry.old-choice'), false)
  assert.deepEqual(calls, ['GET', 'GET', 'GET'])
})

const deniedPost = async () => { throw new ApiError('Rejected', 403) }
const noRequests = async () => { assert.fail('Unexpected request') }
const tick = () => new Promise(resolve => setImmediate(resolve))

const completed = (id: string) => ({ id: 'q-' + id, clientMessageId: id, state: 'completed' })
function savedMessage(id: string, extra = {}) {
  return JSON.stringify({ id, sessionId: 'chat', text: 'private draft', receipt: completed(id), ...extra })
}

test('reload verifies routed and older completed messages by source, without retiring or resending them', async () => {
  const group = browser()
  const route = { targetId: 'other', routingStatus: 'routed' }
  for (let i = 0; i < 8; i++) group.values.set('harness.outbox.entry.' + i, savedMessage(String(i), i % 2 ? route : {}))
  const before = [...group.values]
  const calls: string[] = []
  const tab = group.tab(async (method, url) => {
    calls.push(method + ' ' + url)
    const id = url.split('/').at(-1)!
    return { receipt: completed(id), ...(Number(id) % 2 ? { sessionId: 'other', routingStatus: 'routed' } : {}) }
  })
  tab.syncOutbox([], { id: 'chat', queue: [] } as never)
  tab.syncOutbox([{ clientMessageId: '1' } as never], { id: 'other', queue: [] } as never)
  assert.equal(tab.read().length, 8)
  const proof = await tab.verifyReloadReceipts()
  assert.equal(proof.reason, undefined)
  assert.equal(proof.current(), true)
  assert.equal(proof.count, 8)
  assert.deepEqual(calls.sort(), Array.from({ length: 8 }, (_, i) => 'GET /sessions/chat/delivery/' + i))
  assert.deepEqual([...group.values], before)
  assert.equal(tab.read().length, 8)
  tab.connect('closed')
  tab.connect('open')
  assert.equal(proof.current(), false)
})

test('reload never trusts a restored completion alone, a different receipt, or a changed route', async () => {
  const ok = { receipt: completed('one'), routingStatus: 'routed', sessionId: 'target' }
  for (const response of [null, {}, { ...ok, receipt: completed('wrong') },
    { ...ok, receipt: { ...ok.receipt, id: 'different' } }, { ...ok, sessionId: 'wrong' },
    { ...ok, sessionId: undefined }, { ...ok, routingStatus: undefined }, { ...ok, routingStatus: 'unknown_delivery' },
    { ...ok, queued: true }, { ...ok, receipt: { ...ok.receipt, planDelivery: 'not_received' } },
    ...['queued', 'dispatching', 'cli_activity', 'unknown_delivery', 'cancelled', 'not_received'].map(state =>
      ({ ...ok, receipt: { ...ok.receipt, state } }))]) {
    const group = browser()
    group.values.set('harness.outbox.entry.one', savedMessage('one', { targetId: 'target', routingStatus: 'routed' }))
    const tab = group.tab(async () => response)
    const proof = await tab.verifyReloadReceipts()
    assert.ok(proof.reason, JSON.stringify(response))
    assert.doesNotMatch(proof.reason, /private draft/)
    assert.equal(proof.sessionId, 'chat')
    assert.equal(tab.read().length, 1)
  }
})

test('checking for reload keeps unconfirmed records and detects a replacement while waiting', async () => {
  for (const fields of [{ localOnly: true }, { receipt: null }, { receipt: { ...completed('one'), state: 'unknown_delivery' } },
    { routingStatus: 'pending' }, { receipt: completed('wrong') }]) {
    const group = browser()
    group.values.set('harness.outbox.entry.one', savedMessage('one', fields))
    const calls: string[] = []
    const tab = group.tab(async method => { calls.push(method); return { receipt: completed('one') } })
    assert.ok((await tab.verifyReloadReceipts()).reason)
    assert.deepEqual(calls, [])
    assert.equal(tab.read().length, 1)
  }
  const group = browser()
  group.values.set('harness.outbox.entry.one', savedMessage('one'))
  const tab = group.tab(async () => ({ receipt: completed('one') }))
  const pending = tab.verifyReloadReceipts()
  tab.connect('closed')
  tab.connect('open')
  assert.equal((await pending).current(), false)
  const next = tab.verifyReloadReceipts()
  tab.replaceServer()
  assert.equal((await next).current(), false)
  const removed = tab.verifyReloadReceipts()
  group.tab(noRequests).dismissOutgoing('one')
  await tick()
  assert.equal((await removed).current(), false)
})

test('a failed GET leaves the record intact and offers the source only while no follow-up can start', async () => {
  const group = browser()
  group.values.set('harness.outbox.entry.one', savedMessage('one'))
  const before = [...group.values]
  const calls: string[] = []
  const tab = group.tab(async method => { calls.push(method); throw new ApiError('offline', 503) })
  const proof = await tab.verifyReloadReceipts()
  assert.ok(proof.reason)
  assert.equal(tab.reloadReceiptChat(proof.sessionId!)?.id, 'chat')
  assert.deepEqual(calls, ['GET'])
  assert.deepEqual([...group.values], before)
  const pending = browser()
  pending.values.set('harness.outbox.entry.unknown', savedMessage('unknown', { receipt: { ...completed('unknown'), state: 'unknown_delivery' } }))
  const waiting = pending.tab(noRequests)
  await waiting.deliver('chat', 'wait for previous', 'queue')
  const blocked = await waiting.verifyReloadReceipts()
  assert.ok(blocked.reason)
  assert.equal(waiting.reloadReceiptChat(blocked.sessionId!), undefined)
})

test('a new send invalidates the update check, which never sends or retries a message itself', async () => {
  const group = browser()
  group.values.set('harness.outbox.entry.one', savedMessage('one'))
  const calls: string[] = []
  const tab = group.tab(async (method, _, body) => {
    calls.push(method)
    return method === 'POST' ? receipt(body.clientMessageId) : { receipt: completed('one') }
  })
  const proof = tab.verifyReloadReceipts()
  await tab.deliver('chat', 'new user message', 'queue')
  assert.equal((await proof).current(), false)
  assert.deepEqual(calls, ['GET', 'POST'])
  assert.equal(tab.read().length, 2)
})

for (const scenario of ['missing', 'second-ack-lost', 'uncertain', 'malformed', 'reconnected', 'old-runtime', 'admitted-while-waiting']) {
  test(`fresh steer admission recovery: ${scenario}`, async () => {
    const { tab } = browser()
    const posts: string[] = []
    let id = ''
    let reads = 0
    const a = tab(async (method, route, body, opts) => {
      if (method === 'POST') {
        posts.push(JSON.stringify(body))
        id = body.clientMessageId
        if (posts.length === 2) {
          assert.equal(reads, 3)
          assert.equal(route, '/sessions/chat/messages/recover')
          assert.equal(opts?.steerAdmissionVersion, 'current-runtime:1')
          if (scenario !== 'second-ack-lost') return receipt(id)
        }
        throw new ApiError('No response', 0, true)
      }
      assert.equal(route, '/sessions/chat/delivery/' + id)
      reads++
      if (scenario === 'admitted-while-waiting' && reads === 2 || scenario === 'second-ack-lost' && reads === 4) return receipt(id)
      if (scenario === 'uncertain' && reads === 2) throw new ApiError('No response', 0, true)
      if (scenario === 'malformed' && reads === 2) {
        const missing = 'Сервер пока не принял сообщение'
        throw new ApiError(missing, 404, false, { error: [missing] })
      }
      if (scenario === 'reconnected' && reads === 2) {
        a.connect('closed')
        a.connect('open')
      }
      throw new ApiError('Сервер пока не принял сообщение', 404)
    }, scenario === 'old-runtime' ? undefined : 'current-runtime:1')
    await a.deliver('chat', 'Continue', 'steer')
    const repeated = ['missing', 'second-ack-lost'].includes(scenario)
    assert.equal(posts.length, repeated ? 2 : 1)
    assert.equal(new Set(posts).size, 1)
    assert.equal(a.read()[0].receipt?.state, repeated || scenario === 'admitted-while-waiting' ? 'queued' : undefined)
  })
}

test('a reconnect checks the original ID after both HTTP responses are lost', async () => {
  const { tab } = browser()
  let originalId = ''
  let available = false
  const methods: string[] = []
  const a = tab(async (method, route, body) => {
    methods.push(method)
    if (method === 'POST') originalId = body.clientMessageId
    else {
      assert.equal(route, '/sessions/chat/delivery/' + originalId)
      if (available) return receipt(originalId)
    }
    throw new ApiError('No response', 0, true)
  })
  await a.deliver('chat', 'Original request', 'queue')
  assert.equal(a.read()[0].error, null)
  assert.equal(a.read()[0].checking, 'receipt')
  a.connect('closed')
  available = true
  a.connect('open')
  await tick()
  assert.equal(a.read()[0].receipt?.state, 'queued')
  assert.equal(a.read()[0].error, null)
  assert.equal(methods.filter(method => method === 'POST').length, 1)
})

test('ambiguous receipts stay read-only and WS signals are bounded until the chat is reopened', async () => {
  const { tab, nextLateRead } = browser()
  let originalId = ''
  let reads = 0
  let posts = 0
  let available = false
  const a = tab(async (method, route, body) => {
    if (method === 'POST') {
      posts++
      originalId = body.clientMessageId
      throw new ApiError('No response', 0, true)
    }
    assert.equal(route, '/sessions/chat/delivery/' + originalId)
    reads++
    if (available) return { receipt: { ...receipt(originalId).receipt, state: 'unknown_delivery' } }
    if (reads === 1) throw new ApiError('No response', 0, true)
    if (reads === 2) throw new ApiError('Чат не найден', 404)
    if (reads === 3) return null
    throw new ApiError('Сервер пока не принял сообщение', 404)
  })
  await a.deliver('chat', 'Original request', 'steer')
  const interactiveReads = reads
  for (let i = 0; i < 12; i++) {
    a.wakeReceiptChecks('other-chat')
    a.wakeReceiptChecks('chat')
    await tick()
  }
  assert.equal(reads - interactiveReads, 3)
  for (let i = 0; i < 3; i++) {
    a.wakeReceiptChecks('chat', originalId)
    await tick()
  }
  assert.equal(reads - interactiveReads, 4)
  for (let i = 0; i < 5; i++) {
    nextLateRead()
    await tick()
  }
  assert.equal(reads - interactiveReads, 7)
  assert.ok(a.read()[0].error)
  available = true
  a.reconcileOutbox('chat')
  await tick()
  assert.equal(a.read()[0].receipt?.state, 'unknown_delivery')
  assert.equal(a.read()[0].error, null)
  a.wakeReceiptChecks('chat')
  await tick()
  assert.equal(reads - interactiveReads, 8)
  assert.equal(posts, 1)
})

test('exact receipt misses on an older runtime stay read-only', async () => {
  const { tab } = browser()
  let reads = 0
  let posts = 0
  const a = tab(async method => {
    if (method === 'POST') {
      posts++
      if (posts > 1) assert.fail('Unexpected automatic replay')
      throw new ApiError('No response', 0, true)
    }
    reads++
    throw new ApiError('Сервер пока не принял сообщение', 404)
  })
  await a.deliver('chat', 'Original request', 'steer')
  assert.ok(reads >= 3)
  assert.equal(posts, 1)
})

test('a recovered transport can read a stopped chat while an earlier check is in flight', async () => {
  const { tab } = browser()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let originalId = ''
  let reads = 0
  let posts = 0
  const a = tab(async (method, route, body) => {
    if (method === 'POST') {
      posts++
      originalId = body.clientMessageId
      throw new ApiError('No response', 0, true)
    }
    assert.equal(route, '/sessions/chat/delivery/' + originalId)
    if (++reads === 1) await held
    if (reads <= 4) throw new ApiError('No response', 0, true)
    return { receipt: { ...receipt(originalId).receipt, state: 'cancelled' } }
  })
  const send = a.deliver('chat', 'Original request', 'steer')
  await tick()
  a.stop()
  a.online()
  a.online()
  release()
  await send
  await tick()
  assert.equal(reads, 5)
  assert.equal(posts, 1)
  assert.equal(a.read()[0].receipt?.state, 'cancelled')
  assert.equal(a.read()[0].error, null)
})

test('a late send response cannot replace a cancelled receipt', async () => {
  const { tab } = browser()
  let originalId = ''
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const methods: string[] = []
  const a = tab(async (method, _route, body) => {
    methods.push(method)
    if (method === 'DELETE') return { receipt: { ...receipt(originalId).receipt, state: 'cancelled' } }
    assert.equal(method, 'POST')
    originalId = body.clientMessageId
    await held
    return receipt(originalId)
  })
  const send = a.deliver('chat', 'Original request', 'queue')
  await a.cancelOutgoing(originalId)
  release()
  await send
  a.connect('closed')
  a.connect('open')
  a.reconcileOutbox('chat')
  await tick()
  assert.equal(a.read()[0].receipt?.state, 'cancelled')
  assert.equal(a.read()[0].checking, false)
  assert.deepEqual(methods, ['POST', 'DELETE'])
})

test('independent tabs retain all IDs across reloads and respect deletions', async () => {
  const { tab } = browser()
  const a = tab(deniedPost), b = tab(deniedPost)
  await a.deliver('chat', 'A1', 'queue')
  await a.deliver('chat', 'A2', 'steer')
  await b.deliver('chat', 'B1', 'queue')
  const ids = [...a.read(), ...b.read()].map(o => o.id)
  const restored = tab(noRequests)
  assert.deepEqual(restored.read().map(o => o.id).sort(), ids.sort())
  a.dismissOutgoing(a.read().find(o => o.text === 'A2')!.id)
  const removedId = restored.read().find(o => o.text === 'A2')!.id
  await tick()
  assert.equal(restored.read().some(o => o.id === removedId), false)
  b.dismissOutgoing(b.read()[0].id)
  assert.deepEqual(tab(noRequests).read().map(o => o.text), ['A1'])
})

test('submit reports a storage failure before any POST', () => {
  const { tab, denyWrites } = browser()
  const a = tab(noRequests)
  denyWrites()
  assert.throws(() => a.deliver('chat', 'draft', 'queue'), { name: 'OutboxStorageError' })
  assert.equal(a.read().length, 0)
})

test('legacy records retain their IDs and require manual sending after reload', async () => {
  const { tab, values } = browser()
  values.set('harness.outbox', JSON.stringify([
    { id: 'old', sessionId: 'chat', text: 'Old draft', localOnly: true, deliveryMode: 'steer' },
    { id: 'withdrawn', sessionId: 'chat', text: 'Withdrawn draft', skipped: true },
  ]))
  const requests: string[] = []
  const a = tab(async method => { requests.push(method); return null })
  const b = tab(noRequests)
  a.reconcileOutbox('chat')
  a.connect('closed')
  a.connect('open')
  await tick()
  assert.deepEqual(requests, [])
  assert.deepEqual(a.read().map(o => o.id), ['old'])
  assert.equal(a.read()[0].deliveryMode, 'steer')
  b.dismissOutgoing('old')
  await tick()
  assert.deepEqual(a.read(), [])
  assert.deepEqual(tab(noRequests).read(), [])
})

test('wrong acknowledgement is checked by original ID and reconnect sends the selected modes once', async () => {
  const { tab } = browser()
  const sent: Submission[] = []
  const reads: string[] = []
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const a = tab(async (method, route, body) => {
    if (method === 'GET') {
      reads.push(route)
      return receipt(reads.length === 1 ? 'also-wrong' : sent[0].clientMessageId)
    }
    sent.push(body)
    if (sent.length === 1) {
      await held
      return receipt('wrong-id')
    }
    return receipt(body.clientMessageId)
  })
  const first = a.deliver('chat', 'A1', 'queue')
  await a.deliver('chat', 'A2', 'steer')
  a.connect('closed')
  release()
  await first
  const originalRoute = '/sessions/chat/delivery/' + sent[0].clientMessageId
  assert.deepEqual(reads, [originalRoute, originalRoute])
  assert.equal(sent.length, 1)
  a.connect('open')
  await tick()
  await a.deliver('chat', 'A3', 'steer', true, true, 'clarification')
  a.connect('closed')
  a.connect('open')
  await tick()
  assert.deepEqual(sent.map(o => [o.text, o.deliveryMode]), [['A1', 'queue'], ['A2', 'steer'], ['A3', 'steer']])
  assert.equal(sent[2].force, true)
  assert.equal(sent[2].cut, true)
  assert.equal(sent[2].intent, 'clarification')
  assert.equal(new Set(sent.map(o => o.clientMessageId)).size, 3)
})
