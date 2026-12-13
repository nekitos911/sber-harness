import { test } from 'node:test'
import assert from 'node:assert/strict'
import { turnStartLabel } from './turnStart.ts'

const existing = { transport: 'acp', pid: null, turnCount: 2, externalSessionId: 'existing' } as const

test('a second ACP turn waits on the existing connection even with a null session PID', () => {
  const warm = { ...existing, warm: true, acpConnection: { state: 'loaded' } } as const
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

test('headless launches a process per turn, missing process evidence stays neutral', () => {
  assert.equal(turnStartLabel({ ...existing, transport: 'headless', pid: 421 }), 'Запуск агента')
  assert.equal(turnStartLabel({ pid: null, externalSessionId: null }), 'Подготовка запроса')
  assert.equal(turnStartLabel({ pid: 421, externalSessionId: null }), 'Запуск агента')
})
