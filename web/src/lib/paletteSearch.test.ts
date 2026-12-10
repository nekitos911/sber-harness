import assert from 'node:assert/strict'
import test from 'node:test'
import { paletteMatch } from './paletteSearch.ts'

test('palette ranks a direct hit above a fuzzy or context match and highlights the label', () => {
  const exact = paletteMatch('CacheService', '', ['cache'])!
  const fuzzy = paletteMatch('Coded Aged Cache', '', ['cae'])!
  const context = paletteMatch('Index', 'Cache', ['cache'])!
  assert.ok(exact.score > context.score && context.score > fuzzy.score)
  assert.deepEqual([...exact.offsets], [0, 1, 2, 3, 4])
  assert.deepEqual([...paletteMatch('CacheService', '', ['csv'])!.offsets], [0, 5, 8])
})

test('palette matches multiple terms across a Cyrillic title and its project', () => {
  assert.ok(paletteMatch('Исправить кеш', 'ledger-service', ['кеш', 'ledger']))
  assert.equal(paletteMatch('Исправить кеш', 'ledger-service', ['кеш', 'missing']), null)
})
