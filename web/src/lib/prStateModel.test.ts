import test from 'node:test'
import assert from 'node:assert/strict'
import { latestPr, mergePrDetail, prActionBlock, prIdentity, projectBranchPr, projectPrList, rejectedPrReceipt, taskPulls } from './prStateModel.ts'
import type { PrItem, PrList } from './prsMine'

const sample = (repo: string, state: PrItem['state'], updatedAt: number): PrItem => ({
  repo, state, updatedAt, index: 561, workspaceId: repo, title: 'Changes', reviewers: [],
  url: `https://code.example/sc/${repo}/pulls/561`, head: 'feature', base: 'main', mergeable: true,
})
const list = (...items: PrItem[]): PrList => ({ items, errors: [], at: 1 })
const open = sample('PROJ/service', 'open', 1)
const merged = sample('proj/service', 'merged', 2)
const namesake = sample('OTHER/service', 'open', 9)

test('one task branch without ports shows its own PR on each base regardless of list order', () => {
  const task = { id: 'T-1', workspaceId: open.workspaceId, branch: open.head, targets: ['main', 'release', 'missing'] }
  const release = { ...open, base: 'release', index: 562, updatedAt: 3 }
  const rows = [release, open, namesake, { ...open, head: 'other', index: 563, updatedAt: 5 },
    { ...open, state: 'declined' as const, index: 564, updatedAt: 6 }]
  for (const list of [rows, [...rows].reverse()]) {
    const prs = taskPulls(task, list)
    assert.deepEqual(task.targets.map(base => prs.get(base)?.index), [561, 562, undefined])
  }
  assert.equal(taskPulls(task, rows.slice(0, 1)).has('main'), false)
})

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

test('a newer reopening wins over a closed snapshot on the page, in the list and in the working tree', () => {
  const closed = sample('PROJ/service', 'declined', 2)
  const reopened = sample('PROJ/service', 'open', 3)
  const old = { [prIdentity(closed)]: { pr: closed } }
  assert.equal(latestPr(closed, { mine: list(reopened) }, { pr: closed }).state, 'open')
  assert.deepEqual(projectPrList(list(reopened), 'mine', old), list(reopened))
  assert.equal(projectBranchPr(reopened, old).state, 'open')
  assert.equal(projectBranchPr(closed, { [prIdentity(closed)]: { pr: reopened } }).state, 'open')
  assert.equal(projectBranchPr(open, old).state, 'declined')
  assert.equal(prActionBlock(reopened, { pr: closed }), null)
  assert.ok(prActionBlock(open, { pr: closed }))
})

test('only an inactive receipt for this open PR can be reviewed and external actions stay blocked', () => {
  const receipt = { id: 'one', revision: 'r1', operation: 'merge-pr' }
  const unknown = { pr: open, mutation: 'unknown' as const, receipt }
  assert.ok(prActionBlock(open, unknown))
  assert.equal(rejectedPrReceipt(open, unknown), receipt)
  assert.equal(rejectedPrReceipt(namesake, unknown), undefined)
  for (const change of [{ checking: true }, { error: 'offline' }, { pr: merged }, { pr: null },
    { mutation: 'pending' as const }, { receipt: { ...receipt, operation: 'create-pr' } }]) {
    assert.equal(rejectedPrReceipt(open, { ...unknown, ...change }), undefined)
  }
  assert.ok(prActionBlock(open, { pr: { ...open, base: 'release' } }))
  assert.ok(prActionBlock(open, { pr: { ...open, head: 'other' } }))
  assert.equal(prActionBlock(open, { pr: open, mutation: null }), null)
})
