import test from 'node:test'
import assert from 'node:assert/strict'
import type { Session } from '../types.ts'
import { batchOwners, batchTargets } from './taskBatch.ts'

test('task IDs link each prepared card to its own node even when no worker slot has opened', () => {
  const targets = ['T-7', 'T-3', 'T-9'].map(taskId => ({ taskId, workspaceId: 'ws', externalId: null }))
  const owner = { role: 'coordinator', status: 'idle', workRoute: { targets }, orchestrationPlan: {
    targets, nodes: [{ id: 'node-1', taskId: 'T-3', state: 'running' }],
  } } as unknown as Session
  assert.deepEqual(batchTargets(owner).map(t => [t.taskId, t.state]), [
    ['T-7', 'pending'], ['T-3', 'running'], ['T-9', 'pending'],
  ])
  assert.equal(batchOwners([owner]).get('T-9')?.session, owner)
  assert.equal(batchOwners([{ ...owner, archived: true }]).size, 0)
  assert.equal(batchOwners([{ ...owner, orchestrationPlan: undefined }]).size, 3)
})
