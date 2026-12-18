import assert from 'node:assert/strict'
import test from 'node:test'
import { mailDestination, toPerson } from './toolcall.ts'

const send = (to: string, output?: string) => ({
  name: 'mcp__harness__send_message', status: 'ok', input: { to, body: '  Готово  ' }, output,
})

test('a successful tool call does not turn a rejected or uncertain delivery into a reply', () => {
  for (const to of ['user', 'parent']) {
    for (const [result, problem] of [
      [{ accepted: false }, 'rejected'],
      [{ accepted: true, error: 'refused' }, 'rejected'],
      [{ accepted: true, receipt: { state: 'unknown_delivery' } }, 'unknown'],
      [{ accepted: true, receipt: { state: 'queued' } }, 'unknown'],
    ] as const) {
      const output = JSON.stringify({ target: 'user', ...result })
      assert.equal(toPerson(send(to, output)), null)
      assert.equal(mailDestination(to, output).problem, problem)
    }
  }
  for (const output of ['{"accepted":false}', '{"error":"denied"}', '{"receipt":{"state":"unknown_delivery"}}',
    '{"accepted":true,"target":"s_other"}', '{"receipt":']) assert.equal(toPerson(send('user', output)), null)
  assert.equal(toPerson({ ...send('user'), status: 'error' }), null)
})

test('a missing target does not erase a refusal or a lost delivery acknowledgement', () => {
  for (const to of ['user', 'parent', 's_peer']) {
    for (const result of [{ accepted: false }, { error: 'refused' }, { ok: false }, { isError: true },
      { state: 'rejected' }, { receipt: { state: 'not_received' } }, { receipt: { state: 'cancelled' } }]) {
      const output = JSON.stringify(result)
      assert.deepEqual(mailDestination(to, output), { target: to, problem: 'rejected' })
      assert.equal(toPerson(send(to, output)), null)
    }
    for (const output of ['{"error":"timeout","execution":"unknown"}', '{"receipt":{"state":"unknown_delivery"}}', '{"receipt":']) {
      assert.deepEqual(mailDestination(to, output), { target: to, problem: 'unknown' })
      assert.equal(toPerson(send(to, output)), null)
    }
  }
})

test('published user receipts and legacy direct replies still produce one answer', () => {
  const published = JSON.stringify({ accepted: true, target: 'user', receipt: { state: 'published' } })
  for (const to of ['user', 'parent']) {
    assert.equal(toPerson(send(to, published)), 'Готово')
    for (const output of [undefined, 'sent', published]) assert.equal(toPerson({ ...send(to, output), unconfirmed: true }), null)
  }
  for (const output of [undefined, 'sent', '{"accepted":true}']) assert.equal(toPerson(send('user', output)), 'Готово')
  assert.equal(toPerson(send('parent', 'sent')), null)
  assert.equal(toPerson(send('parent', '{"target":"user"}')), null)
})

test('peer receipts remain checkable on uncertain delivery without changing queued or completed mail', () => {
  const id = 'agent-' + 'b'.repeat(40)
  for (const to of ['parent', 's_peer']) {
    for (const state of ['queued', 'completed', 'unknown_delivery', 'not_received']) {
      const output = JSON.stringify({ accepted: true, target: 's_peer', receipt: { state, clientMessageId: id } })
      const problem = state === 'unknown_delivery' ? 'unknown' : state === 'not_received' ? 'rejected' : null
      assert.deepEqual(mailDestination(to, output), { target: 's_peer', receiptId: id, ...(problem && { problem }) })
      assert.equal(toPerson(send(to, output)), null)
    }
  }
})
