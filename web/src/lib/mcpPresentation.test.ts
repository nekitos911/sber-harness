import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mcpAccessDisplay, mcpCatalogRows, mcpObservation } from './mcpPresentation.ts'

const allowed = { available: true, workerAvailable: true, chatConfigurable: true, teamConfigurable: true }

test('agent catalog shows one row per effective candidate, including disabled ones', () => {
  const rows = [
    { id: 'merged', name: 'tracker', catalogScope: 'agent', connectionRef: 'tracker', roles: ['tasks'] },
    { id: 'shared-copy', name: 'tracker', catalogScope: 'overridden' },
    { id: 'sourcecontrol-agent', name: 'code', catalogScope: 'agent' },
    { id: 'sourcecontrol-app', name: 'code', catalogScope: 'application', connectionRef: 'code', roles: ['pr'] },
    { id: 'overridden-app', name: 'other', catalogScope: 'overridden', connectionRef: 'other' },
    { id: 'disabled', name: 'disabled', catalogScope: 'agent', enabled: false },
    { name: 'invalid' },
  ] as const
  assert.deepEqual(mcpCatalogRows(rows).map(row => row.id), ['merged', 'sourcecontrol-agent', 'disabled'])
})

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

test('a restricted current session does not disable a configurable future worker', () => {
  const p = { available: false, workerAvailable: true, chatConfigurable: true, teamConfigurable: true,
    reason: 'Режим текущей сессии', scopes: { team: { available: true, permissionReason: 'available' } } }
  const view = mcpAccessDisplay(p, true, false, false, true, true)
  assert.equal(view.checked, true)
  assert.equal(view.disabled, false)
  assert.ok(!view.reason.includes(p.reason))
  assert.equal(mcpAccessDisplay(p, true, false, true, true, true).state, 'По запросу')
})
