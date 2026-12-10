import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mcpAccessDisplay, mcpObservation } from './mcpPresentation.ts'

const allowed = { available: true, workerAvailable: true, chatConfigurable: true, teamConfigurable: true }

test('a project catalog keeps its effective permissions and does not expose a global editor', () => {
  const a = { ...allowed, available: false, workerAvailable: false, chatConfigurable: false, teamConfigurable: false }
  const projectA = mcpAccessDisplay(a, false, false, false, false, true)
  const projectB = mcpAccessDisplay(allowed, false, false, false, false, true)
  assert.equal(projectA.checked, false)
  assert.equal(projectB.checked, true)
  assert(projectA.disabled && projectB.disabled)
  assert.equal(mcpAccessDisplay(allowed, false, false, false, true, true).disabled, false)
})

test('role exclusions stay locked and differ from profile overrides and inheritance', () => {
  const role = { ...allowed, workerAvailable: false, teamConfigurable: false }
  assert.equal(mcpAccessDisplay(role, true, false, false, true, true).state, 'Ограничение роли')
  assert(mcpAccessDisplay(role, true, false, false, true, true).disabled)
  const own = mcpAccessDisplay(allowed, true, false, true, true, true)
  assert.deepEqual([own.checked, own.disabled, own.state], [false, false, 'Переопределено'])
  const inherited = mcpAccessDisplay(allowed, true, true, false, true, true)
  assert.deepEqual([inherited.checked, inherited.disabled, inherited.state], [false, true, 'Наследует запрет чатов'])
  assert.equal(mcpAccessDisplay(allowed, true, false, false, true, true).state, 'Наследуется')
})

test('configured MCP is not evidence of a connection', () => {
  assert.equal(mcpObservation({ enabled: true, reported: 'configured' }), 'Подключение неизвестно')
  assert.equal(mcpObservation({ enabled: true, reported: 'connected' }), 'Подключался при последнем запуске')
  assert.equal(mcpObservation({ reported: 'failed' }), 'Ошибка подключения CLI')
  assert.equal(mcpObservation({ verified: { state: 'ready', checkedAt: 42 } }), 'Проверен приложением')
  assert.equal(mcpObservation({ enabled: false, reported: 'connected' }), 'Отключён')
})
