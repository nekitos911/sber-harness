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
  let denied = false
  function tab(api: (method: string, route: string, body: Submission) => Promise<unknown>) {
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
    const state = { conn: 'open', authExpired: false, features: ['routed-delivery'], sessions: [{ id: 'chat', kind: 'chat' }] }
    const listeners = new Set<() => void>()
    const mod = {}
    runInNewContext(source + '\nObject.assign(exports, { useOutbox, deliver, dismissOutgoing, reconcileOutbox })', {
      exports: mod, window, localStorage, crypto, CustomEvent, performance, setTimeout, queueMicrotask,
      require: (name: string) => ({
        react: { useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot() },
        '../api': { api, ApiError, errorText: (e: Error) => e.message },
        '../store': { getState: () => state, sessionContinuityId: (_sessions: unknown, id: string) => id,
          subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) } },
      })[name],
    })
    const outbox = mod as typeof import('./outbox.ts')
    return { ...outbox, read: () => Array.from(outbox.useOutbox('chat')), connect: (conn: string) => {
      state.conn = conn
      listeners.forEach(listener => listener())
    } }
  }
  return { tab, values, denyWrites: () => { denied = true } }
}

class ApiError extends Error {
  status: number
  responseLost = false
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}
const deniedPost = async () => { throw new ApiError('Rejected', 403) }
const noRequests = async () => { assert.fail('Unexpected request') }
const tick = () => new Promise(resolve => setImmediate(resolve))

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
