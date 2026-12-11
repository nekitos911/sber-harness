import test from 'node:test'
import assert from 'node:assert/strict'
import { commandOutcome } from './panelEvidence.ts'
import { historyTitle } from './historyTitle.ts'

test('a command needs a reported result', () => {
  assert.equal(commandOutcome('2 passed, 0 failed'), 'passed')
  assert.equal(commandOutcome('OK, 1 error'), 'failed')
  assert.equal(commandOutcome('exit code 12'), 'failed')
  assert.equal(commandOutcome('not executed'), null)
  assert.equal(commandOutcome(''), null)
})

test('history titles preserve the prompt and put raw identifiers in details', () => {
  const id = 'ab32626e-ec1d-40c8-8dbc-9bbb36b924ea'
  assert.equal(historyTitle('Пересчитать лимиты', id), 'Пересчитать лимиты')
  assert.equal(historyTitle(id, id), 'Разговор с агентом')
  assert.equal(historyTitle('session-2026.jsonl', id, 'Z:\\cli\\session-2026.jsonl'), 'Разговор с агентом')
})
