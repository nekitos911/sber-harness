import test from 'node:test'
import assert from 'node:assert/strict'
import { acpWaitDetails, admissionLabel } from './admission.ts'

test('live budget supersedes the last ACP snapshot, with a fallback on reconnect', () => {
  assert.match(admissionLabel('paused', 'memory'), /приостановлены/)
  assert.match(admissionLabel('memory'), /памяти/)
  assert.match(admissionLabel('slot'), /лимит/)
  assert.match(admissionLabel('build'), /сборки/)
  assert.equal(admissionLabel(undefined, 'capacity'), admissionLabel('provider'))
  assert.match(admissionLabel(), /очереди/)
})

test('ожидание ACP разделяет занятые подключения и активные ходы', () => {
  const pool = { provider: 'agent', loaded: 8, warm: 7, limit: 8 }
  assert.equal(acpWaitDetails(pool), null)
  const wait = { ...pool, waiting: 1, occupied: 8 }
  const info = acpWaitDetails({ ...wait, held: { no_session_load: 7 } })!
  assert.match(info.title, /8 из 8/)
  assert.match(info.detail, /восстановить.*7/i)
  assert.match(info.action, /Чатов в памяти.*9/)
  const external = acpWaitDetails({ ...wait, held: { external_operation: 5, unknown_result: 2 } })!
  assert.match(external.detail, /внешн.*5/i)
  assert.match(external.detail, /ход.*2/i)
  assert.doesNotMatch(external.action, /повторить|перезапустить/i)
  const delayed = acpWaitDetails({ ...wait, held: { followup: 7 } })!
  assert.doesNotMatch(delayed.action, /Чатов в памяти/)
  const max = acpWaitDetails({ ...wait, held: { no_session_load: 7 }, occupied: 50, limit: 50 })!
  assert.doesNotMatch(max.action, /51/)
  assert.doesNotMatch(acpWaitDetails({ ...wait, held: { 'private-value': 4 } })!.detail, /private-value/)
})
