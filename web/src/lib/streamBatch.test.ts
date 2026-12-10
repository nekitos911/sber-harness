import assert from 'node:assert/strict'
import test from 'node:test'
import type { Message } from '../types.ts'
import { StreamBatch } from './streamBatch.ts'

const msg = (sessionId: string, id: string, seq: number) => ({
  t: 'msg' as const, sessionId, msg: { id, text: String(seq) } as Message, seq,
})

test('twenty concurrent streams keep the latest complete text for each chat in first-seen order', () => {
  const batch = new StreamBatch()
  for (let i = 1; i <= 200; i++) for (let s = 0; s < 20; s++) batch.push(msg(String(s), 'm', i))
  assert.equal(batch.length, 20)
  assert.deepEqual(batch.drain(), Array.from({ length: 20 }, (_, s) => msg(String(s), 'm', 200)))
  assert.equal(batch.length, 0)
})

test('control and terminal events stay ordered between message replacements', () => {
  const batch = new StreamBatch()
  const frames = [msg('s', 'a', 1), msg('s', 'b', 2), { t: 'session.del' as const, id: 's' },
    msg('s', 'a', 3), { t: 'term' as const, id: 'term', data: '1' }, { t: 'term' as const, id: 'term', data: '2' }]
  frames.forEach((f) => batch.push(f))
  assert.deepEqual(batch.drain(), frames)
})
