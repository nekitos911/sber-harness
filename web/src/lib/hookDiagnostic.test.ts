import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hookDiagnostic } from './hookDiagnostic.ts'
import type { Message } from '../types'

const timeout = 'Request timed out waiting for hook-execution-response'
const format = (kind: Message['kind'], text: string) => ({ kind, text, from: null })
const note = 'Хук GigaCode не ответил вовремя (hook-execution-response): hook UserPromptSubmit. Хуки задаются в ~/.gigacode/settings.json (ключ hooks) — проверьте тот, что срабатывает на каждый промпт (UserPromptSubmit) или на старте (SessionStart).'

test('trusted retry is nonfatal and reports only a known source and hook', () => {
  const entry = format('system', '⚠ ' + note + ' Повторяю ход на новом процессе агента.')
  const result = hookDiagnostic(entry, 'gigacode')
  assert.equal(result?.retrying, true)
  assert.equal(result?.source, 'GigaCode · UserPromptSubmit')
  assert.match(result?.details ?? '', /hook-execution-response/u)
  assert.equal(hookDiagnostic(format('system', note)), null)
})

test('the ACP timeout envelope displays allowlisted fields only', () => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 4, error: {
    code: -32603, message: 'Internal error', data: { details: timeout, hookEvent: 'SessionStart', token: 'secret-for-test' },
  } })
  const result = hookDiagnostic(format('error', body))
  assert.equal(result?.retrying, false)
  assert.equal(result?.source, 'SessionStart')
  assert.deepEqual(JSON.parse(result?.details ?? ''), { code: -32603, message: 'Internal error', data: { details: timeout, hookEvent: 'SessionStart' } })
  assert.equal(hookDiagnostic(format('error', '{ "details":')), null)
})

test('the real flattened ACP form remains readable and does not expose stderr', () => {
  const body = 'Internal error: ' + timeout + '\n' + note + ' Если он мешает только запускам из харнесса — agents.gigacode.userHooks: false отключит хуки в них.\n\nstderr:\nAuthorization: Bearer private'
  const result = hookDiagnostic(format('error', body), 'gigacode')
  assert.equal(result?.retrying, false)
  assert.equal(result?.source, 'GigaCode · UserPromptSubmit')
  assert.doesNotMatch(result?.details ?? '', /private|userHooks|Bearer/u)
  assert.equal(hookDiagnostic(format('error', 'Internal error: ' + timeout))?.source, null)
})

test('messages, quotes, arbitrary tool results and unrelated errors stay in their ordinary renderers', () => {
  for (const kind of ['assistant', 'user', 'tool'] as const) {
    assert.equal(hookDiagnostic(format(kind, 'Internal error: ' + timeout), 'gigacode'), null)
  }
  assert.equal(hookDiagnostic(format('error', '> Internal error: ' + timeout)), null)
  assert.equal(hookDiagnostic(format('error', 'Codex mentioned hook-execution-response in a note')), null)
  assert.equal(hookDiagnostic({ ...format('system', '⚠ ' + note + ' Повторяю ход на новом процессе агента.'), imported: true }), null)
})
