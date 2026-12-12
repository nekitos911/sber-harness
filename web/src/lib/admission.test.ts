import test from 'node:test'
import assert from 'node:assert/strict'
import { admissionLabel } from './admission.ts'

test('live budget supersedes the last ACP snapshot, with a fallback on reconnect', () => {
  assert.match(admissionLabel('paused', 'memory'), /приостановлены/)
  assert.match(admissionLabel('memory'), /памяти/)
  assert.match(admissionLabel('slot'), /лимит/)
  assert.match(admissionLabel('build'), /сборки/)
  assert.equal(admissionLabel(undefined, 'capacity'), admissionLabel('provider'))
  assert.match(admissionLabel(), /очереди/)
})
