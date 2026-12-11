import assert from 'node:assert/strict'
import test from 'node:test'
import { diagnosticText, errorDiagnostic } from './errorDiagnostic.ts'

test('startup warnings stay readable in details and do not replace the error', () => {
  const note = '\x1b[33m⚠ Warning: --experimental-acp is deprecated. Use --acp.\x1b[0m\n[perf] acp agent event loop stall: max=11173ms'
  const result = errorDiagnostic({ at: 1, text: note + '\n\nstderr:\nHTTP 403: access denied' })
  assert.equal(result.summary, 'HTTP 403: access denied')
  assert.match(result.details!, /event loop stall/)
  assert.ok(!result.details!.includes('\x1b'))
  assert.match(errorDiagnostic({ at: 1, text: note }).summary, /Причина сбоя не указана/)
  assert.equal(diagnosticText('\x1b[32mAuthorization: Bearer private-key\x1b[0m'), 'Authorization: [скрыто]')
})
