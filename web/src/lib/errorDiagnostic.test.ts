import assert from 'node:assert/strict'
import test from 'node:test'
import { diagnosticText, errorDiagnostic, groupLauncherErrors } from './errorDiagnostic.ts'
import type { Message } from '../types.ts'

test('identical launcher failures keep the latest anchor and all record IDs without exposing the command', () => {
  const first = { id: 'm1', kind: 'error', at: 1, text: 'Лаунчер GigaCode не найден: /tmp/example. Укажите agents.gigacode.command' } as Message
  const last = { ...first, id: 'm2', at: 2 }
  const list = [first, last]
  const grouped = groupLauncherErrors(list)
  assert.equal(grouped.length, 1)
  assert.equal(grouped[0].id, last.id)
  const diagnostic = errorDiagnostic(grouped[0])
  assert.equal(diagnostic.summary, 'GigaCode не найден')
  assert.match(diagnostic.details!, /agents.gigacode.command[\s\S]*m1[\s\S]*m2/)
  assert.equal(list[1].text, first.text)
  assert.equal(groupLauncherErrors([first, { ...last, link: 'help' }]).length, 2)
  assert.equal(groupLauncherErrors([first, { ...last, text: 'ENOENT' }, last]).length, 3)
})

test('only the current request for reconciliation remains in the normal transcript', () => {
  const notice = { id: 'm1', kind: 'system', at: 5, systemInfo: 'operation-review', text: 'Сверьте результат.' } as Message
  const warning = { ...notice, id: 'm2', systemInfo: undefined }
  const active = { ...notice, id: 'm3', at: 20 }
  const original = [notice, warning, active]
  assert.deepEqual(groupLauncherErrors(original, 20), [warning, active])
  assert.deepEqual(groupLauncherErrors(original, null), [warning])
  const history = { ...notice, text: '⚠ Результат действия не подтверждён.' }
  assert.deepEqual(groupLauncherErrors([history], null), [history])
  assert.equal(original.length, 3)
})

test('startup warnings stay readable in details and do not replace the error', () => {
  const note = '\x1b[33m⚠ Warning: --experimental-acp is deprecated. Use --acp.\x1b[0m\n[perf] acp agent event loop stall: max=11173ms'
  const result = errorDiagnostic({ at: 1, text: note + '\n\nstderr:\nHTTP 403: access denied' })
  assert.equal(result.summary, 'HTTP 403: access denied')
  assert.match(result.details!, /event loop stall/)
  assert.ok(!result.details!.includes('\x1b'))
  assert.match(errorDiagnostic({ at: 1, text: note }).summary, /Причина сбоя не указана/)
  assert.equal(diagnosticText('\x1b[32mAuthorization: Bearer private-key\x1b[0m'), 'Authorization: [скрыто]')
})
