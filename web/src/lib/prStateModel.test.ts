import test from 'node:test'
import assert from 'node:assert/strict'
import { latestPr, mergePrDetail, prIdentity, projectBranchPr, projectPrList } from './prStateModel.ts'
import type { PrItem, PrList } from './prsMine'

const sample = (repo: string, state: PrItem['state'], updatedAt: number): PrItem => ({
  repo, state, updatedAt, index: 561, workspaceId: repo, title: 'Changes', reviewers: [],
  url: `https://code.example/sc/${repo}/pulls/561`, head: 'feature', base: 'main', mergeable: true,
})
const list = (...items: PrItem[]): PrList => ({ items, errors: [], at: 1 })
const open = sample('PROJ/service', 'open', 1)
const merged = sample('proj/service', 'merged', 2)
const namesake = sample('OTHER/service', 'open', 9)

test('the newest positive copy wins without matching on index alone or inferring from absence', () => {
  assert.deepEqual(latestPr(open, { mine: list(open), 'all|merged': list(merged), all: list(namesake) }), merged)
  assert.deepEqual(latestPr(open, { mine: list(), all: list(namesake) }), open)
  assert.deepEqual(latestPr(open, { mine: list(open) }, { pr: merged }), merged)
})

test('verified transition projects open, merged, all and related working-tree state without changing the namesake', () => {
  const exact = { [prIdentity(open)]: { pr: merged } }
  assert.deepEqual(projectPrList(list(open, namesake), 'mine', exact), list(namesake))
  assert.equal((projectPrList(list(open), 'mine|merged', exact) as PrList).items[0].state, 'merged')
  assert.equal((projectPrList(list(open), 'all|all', exact) as PrList).items[0].state, 'merged')
  assert.equal(projectBranchPr(open, exact).state, 'merged')
  assert.equal(projectBranchPr(namesake, exact).state, 'open')
})

test('read errors keep each previous detail, while an authoritative empty part replaces it', () => {
  const comment = { author: 'QA', text: 'Looks good', at: null, path: null, line: null }
  const last = { diff: { text: 'old diff' }, comments: { items: [comment] } }
  const partial = mergePrDetail(last, { diff: { error: 'offline' }, comments: { items: [] } })
  assert.deepEqual(partial.diff, { text: 'old diff', error: 'offline' })
  assert.deepEqual(partial.comments.items, [])
  assert.deepEqual(mergePrDetail(last, { diff: { text: '' }, comments: { error: 'offline' } }).comments, {
    items: [comment], error: 'offline',
  })
})

test('a known open snapshot cannot hide a newer terminal list result', () => {
  assert.deepEqual(latestPr(open, { 'all|merged': list(merged) }, { pr: open }), merged)
  assert.equal((projectPrList(list(merged), 'all|merged', { [prIdentity(open)]: { pr: open } }) as PrList).items[0].state, 'merged')
})
