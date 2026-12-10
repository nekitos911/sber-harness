import assert from 'node:assert/strict'
import { test } from 'node:test'
import { catalogOrder, mergeCatalog } from './catalogDelivery.ts'

const fresh = {
  catalog: { at: 20, revision: 3, change: { id: 'a:3', added: ['X-262k'], removed: ['X-128k'], affectedGrades: ['fast'] } },
  models: [{ id: 'X-262k' }, { id: 'X-128k', available: false }],
  defaultModel: null,
}

test('a late info or manual refresh response cannot resurrect a retired model or previous default', () => {
  const stale = { catalog: { at: 10, revision: 2 }, models: [{ id: 'X-128k' }], defaultModel: 'X-128k' }
  assert(catalogOrder(fresh, stale) < 0)
  assert.deepEqual(mergeCatalog(fresh, stale), { ...fresh, catalogRevision: undefined })
  assert.equal(mergeCatalog(stale, fresh).defaultModel, null)
  assert.deepEqual(mergeCatalog(fresh, { models: ['X-128k'] }).models, fresh.models)
})

test('a same-revision snapshot can fill metadata without reviving an obsolete default', () => {
  const state = { catalogRevision: 3, models: fresh.models, defaultModel: null }
  const merged = mergeCatalog(state, { ...fresh, defaultModel: 'X-128k' })
  assert.equal(merged.defaultModel, null)
  assert.equal(merged.catalog?.change?.id, 'a:3')
  assert.deepEqual(mergeCatalog(merged, state), merged)
})

test('a newer state snapshot takes precedence while old-server timestamps and partial errors still work', () => {
  const state = { catalogRevision: 4, models: [{ id: 'Y' }], defaultModel: 'Y' }
  assert.equal(mergeCatalog(fresh, state).catalog, undefined)
  assert.equal(mergeCatalog(state, fresh).defaultModel, 'Y')
  const legacy = { catalog: { at: 21 }, models: ['L'], defaultModel: 'L' }
  assert.deepEqual(mergeCatalog(legacy, { catalog: { at: 22, error: 'slow' } }).models, ['L'])
  assert.equal(mergeCatalog(legacy, { catalog: { at: 19 }, defaultModel: 'old' }).defaultModel, 'L')
})
