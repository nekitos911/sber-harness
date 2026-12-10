import test from 'node:test'
import assert from 'node:assert/strict'
import { sidebarModel, standaloneRegistryAgents } from './sidebarAgents.ts'
import type { Session, SubAgent } from '../types.ts'

test('sidebar reports the observed model, explicit requested model, or unknown', () => {
  assert.deepEqual(sidebarModel({ kind: 'chat', model: 'requested', cliModel: 'actual' }), { id: 'actual', source: 'Модель' })
  assert.deepEqual(sidebarModel({ kind: 'chat', model: 'requested' }), { id: 'requested', source: 'Запрошенная модель' })
  assert.deepEqual(sidebarModel({ kind: 'chat', model: null }), { id: '', source: 'Модель неизвестна' })
  assert.deepEqual(sidebarModel({ kind: 'chat', model: null }, 'configured-model'), { id: 'configured-model', source: 'Из настроек CLI' })
  assert.deepEqual(sidebarModel({ kind: 'chat', model: null, cliModel: 'actual' }, 'configured-model'), { id: 'actual', source: 'Модель' })
  assert.equal(sidebarModel({ kind: 'terminal', model: null }).source, 'Терминал')
})

test('the registry only contributes distinct agent identities not already represented by a chat', () => {
  const sameTitle = { id: 'second', name: 'Same title' } as SubAgent
  const entries = [
    { id: 'cli-id', name: 'Same title' } as SubAgent,
    { id: 'session-id', name: 'Duplicate parent' } as SubAgent,
    sameTitle, sameTitle,
    { id: 'third', name: 'Same title' } as SubAgent,
  ]
  const sessions = [{ id: 'session-id', externalSessionId: 'cli-id' }] as Session[]
  assert.deepEqual(standaloneRegistryAgents(entries, sessions).map((a) => a.id), ['second', 'third'])
})
