import { test } from 'node:test'
import assert from 'node:assert/strict'
import { modelLoad, modelLoadNotice } from './modelLoad.ts'
import type { ModelEntry } from '../types.ts'

test('model load requires a current observation, independently of catalogue availability', () => {
  const sample: ModelEntry = { id: 'CatalogueOnly', available: true, load: { level: 'high', at: 100, expiresAt: 200, source: '/model' } }
  assert.equal(modelLoad(sample, 150).level, 'high')
  assert.equal(modelLoad({ ...sample, available: false }, 150).level, 'high')
  assert.equal(modelLoad(sample, 200).level, 'unknown')
  assert.match(modelLoad(sample, 200).text, /устарели/)
  assert.equal(modelLoad(sample, 90).level, 'unknown')
  assert.doesNotMatch(modelLoad({ id: 'New' }, 150).text, /устарели/)
})

test('only actual measurements get labels, expired readings are distinct from an absent metric', () => {
  const missing: ModelEntry = { id: 'plain', load: { level: 'unknown', source: null, at: null, expiresAt: null } }
  const current: ModelEntry = { id: 'busy', load: { level: 'elevated', source: 'catalogue', at: 100, expiresAt: 200 } }
  assert.equal(modelLoad(missing, 300).stale, false)
  assert.equal(modelLoad(current, 90).stale, false)
  assert.equal(modelLoad(current, 150).level, 'elevated')
  assert.equal(modelLoad(current, 200).stale, true)
  assert.match(modelLoad(current, 150).text, /каталог CLI/)
  assert.equal(modelLoadNotice([missing], 150), 'В каталоге нет данных о загрузке моделей.')
  assert.match(modelLoadNotice([current, missing], 150), /по данным CLI/)
  assert.match(modelLoadNotice([current, missing], 200), /Свежих данных/)
})
