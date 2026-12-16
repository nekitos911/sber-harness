import { test } from 'node:test'
import assert from 'node:assert/strict'
import { turnStartLabel } from './turnStart.ts'

const existing = { transport: 'acp', pid: null, turnCount: 2, externalSessionId: 'existing' } as const
const warm = { ...existing, warm: true, acpConnection: { state: 'loaded' } } as const

test('a second ACP turn waits on the existing connection even with a null session PID', () => {
  assert.equal(turnStartLabel(warm), 'Ожидание ответа агента')
  assert.equal(turnStartLabel({ ...warm, acpConnection: undefined }), 'Ожидание ответа агента')
})

test('reloading a chat is distinct from launching a new one, including during session/load', () => {
  for (const state of ['cold', 'retiring', 'reserved', 'loaded'] as const) {
    assert.equal(turnStartLabel({ ...existing, warm: false, acpConnection: { state } }), 'Подключение к чату')
  }
  const first = { ...existing, turnCount: 1, acpConnection: { state: 'reserved' } } as const
  assert.equal(turnStartLabel(first), 'Подключение к чату')
  assert.equal(turnStartLabel({ ...first, externalSessionId: null }), 'Запуск агента')
})

test('a submitted answer distinguishes connecting from waiting for the agent', () => {
  const cold = { ...existing, acpConnection: { state: 'reserved' } } as const
  assert.equal(turnStartLabel(cold, true), 'Подключение для передачи ответа')
  assert.equal(turnStartLabel(warm, true), 'Ожидание реакции агента на ответ')
  assert.equal(turnStartLabel({ ...cold, acpConnection: { state: 'reserved', reloadReason: 'settings' } }, true),
    'Обновление настроек агента')
  assert.equal(turnStartLabel(cold), 'Подключение к чату')
})

test('a known policy change explains a reload while a warm chat still reports a wait', () => {
  const reload = { ...existing, acpConnection: { state: 'reserved', reloadReason: 'access' } } as const
  assert.equal(turnStartLabel(reload), 'Обновление доступа координатора')
  assert.equal(turnStartLabel({ ...reload, acpConnection: { state: 'cold', reloadReason: 'directories' } }), 'Подключение новых папок')
  assert.equal(turnStartLabel({ ...reload, warm: true, acpConnection: { ...reload.acpConnection, state: 'loaded' } }), 'Ожидание ответа агента')
})

test('headless launches a process per turn, missing process evidence stays neutral', () => {
  assert.equal(turnStartLabel({ ...existing, transport: 'headless', pid: 421 }), 'Запуск агента')
  assert.equal(turnStartLabel({ pid: null, externalSessionId: null }), 'Подготовка запроса')
  assert.equal(turnStartLabel({ pid: 421, externalSessionId: null }), 'Запуск агента')
})
