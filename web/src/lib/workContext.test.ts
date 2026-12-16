import test from 'node:test'
import assert from 'node:assert/strict'
import { chatLocation, externalWorktree, worktreeAbbreviations, worktreeDetails, worktreeHead, worktreeGroups } from './workContext.ts'
import { DEFAULT_PREFS, worktreeFilterReason } from './sidebarPrefs.ts'

test('деревья группируются по записанному источнику, а база сравнения не выдаётся за происхождение', () => {
  const branch = (value: string, from?: string, comparisonBase?: string) => ({
    wt: { path: '/repo-' + value, branch: value, main: false, head: 'a1234567', comparisonBase,
      meta: from ? { createdFrom: { ref: from, commit: 'a1234567' } } : undefined },
  })
  const a = branch('feature/a', 'refs/heads/develop', 'main')
  const b = branch('feature/b', 'refs/heads/release/next', 'develop')
  const c = branch('feature/c', 'refs/heads/develop')
  const d = branch('feature/d', 'refs/heads/feature/d', 'develop')
  const remote = branch('work/y', 'refs/remotes/origin/develop')
  const detached = branch('work/z', 'HEAD')
  const run = worktreeGroups([a, b, c, d, remote, detached])
  assert.deepEqual(run.map(g => [g.label, g.rows.map(r => r.wt.branch)]), [
    ['Деревья от develop', ['feature/a', 'feature/c']],
    ['Деревья от release/next', ['feature/b']],
    ['От коммита a123456', ['feature/d', 'work/z']],
    ['Деревья от origin/develop', ['work/y']],
  ])
  assert.equal(worktreeGroups([a, c])[0].label, 'Деревья от develop')
  assert.equal(worktreeGroups([branch('external')])[0].label, 'Внешние деревья')
  assert.deepEqual(worktreeGroups([a, branch('external', undefined, 'develop')]).map(g => g.label),
    ['Деревья от develop', 'Сравнение с develop'])
})

const commit = 'abcdef01' + '1'.repeat(32)
const head = 'abcdef02' + '2'.repeat(32)
const tree = { path: '/checkout', branch: 'feature', main: false, head, comparisonBase: 'trunk' }

test('recorded origins survive missing, symbolic, own-branch and SHA refs', () => {
  for (const ref of [undefined, '', 'HEAD', 'refs/heads/feature', commit, commit.slice(0, 8), 'trunk~2']) {
    const meta = { createdFrom: { ref, commit } }
    const details = worktreeDetails({ ...tree, meta })
    assert.equal(details.summary, 'От abcdef01')
    assert.equal(details.base, 'commit:' + commit)
    assert.deepEqual(details.details, ['feature', 'Создано от ' + commit, 'Текущий HEAD · ' + head, 'База сравнения · trunk'])
  }
  const details = worktreeDetails({ ...tree, meta: { createdFrom: { ref: 'refs/heads/trunk', commit } } })
  assert.equal(details.label, 'Деревья от trunk')
  assert.ok(details.details.includes('Создано от trunk · ' + commit))
})

test('prefix collisions do not merge origin groups', () => {
  const make = (commit: string) => ({ wt: { ...tree, meta: { createdFrom: { ref: '', commit } } } })
  const a = make(commit)
  const b = make(head)
  const groups = worktreeGroups([a, b, a])
  assert.deepEqual(groups.map(g => [g.label, g.rows.length]), [['От коммита abcdef01', 2], ['От коммита abcdef02', 1]])
  const known = worktreeAbbreviations([a.wt, { ...tree, head: 'abcdef013' + '3'.repeat(31) }])
  assert.equal(worktreeDetails(a.wt, known).summary, 'От abcdef011')
})

test('external, detached, unavailable and unborn worktrees describe their own state', () => {
  const external = worktreeDetails(tree)
  assert.equal(external.summary, 'HEAD abcdef0')
  assert.deepEqual(external.details, ['feature', 'Внешнее дерево · исходный коммит не записан', 'Текущий HEAD · ' + head, 'База сравнения · trunk'])
  const detached = { ...tree, branch: null, detached: true, meta: { createdFrom: { ref: 'HEAD', commit } } }
  assert.equal(worktreeDetails(detached).head, 'HEAD abcdef02')
  assert.ok(worktreeDetails(detached).details.includes('HEAD отсоединён'))
  for (const state of [{ available: false }, { orphan: true }]) {
    const details = worktreeDetails({ ...detached, ...state })
    assert.deepEqual(details.details, ['Недоступно'])
    assert.equal(details.summary, '')
  }
  const unborn = worktreeDetails({ ...tree, head: '0'.repeat(40) })
  assert.equal(unborn.summary, 'Внешнее')
  assert.ok(unborn.details.includes('Нет коммитов'))
})

test('empty main, detached, normal and unavailable checkouts have distinct states', () => {
  const tree = { path: '/repo', branch: 'trunk', main: true, head: '' }
  assert.equal(worktreeHead(tree), '0 коммитов')
  assert.equal(worktreeHead({ ...tree, head: '0'.repeat(40) }), '0 коммитов')
  assert.equal(worktreeHead({ ...tree, head: 'abc123456' }), '')
  assert.equal(worktreeHead({ ...tree, head: 'abc123456', branch: null, detached: true }), 'HEAD abc1234')
  assert.equal(worktreeHead({ ...tree, head: 'abc123456', branch: null, available: false }), 'Недоступно')
  assert.equal(worktreeHead({ ...tree, head: '', branch: null }), '')
})

test('an external checkout needs no chat, but explicit exclusions still apply', () => {
  const tree = { path: '/checkout', branch: null, main: false, head: 'abc123456', createdBy: 'external' as const }
  assert.equal(externalWorktree(tree), true)
  assert.equal(externalWorktree({ ...tree, createdBy: undefined }), true)
  assert.equal(externalWorktree({ ...tree, meta: { createdBy: 'agent' } }), false)
  assert.equal(externalWorktree({ ...tree, orphan: true }), false)
  const facts = { ...tree, detached: true, sleeping: false, empty: true, chats: false }
  assert.equal(worktreeFilterReason(DEFAULT_PREFS, facts), '')
  for (const patch of [{ showCli: false }, { hideDetached: true }, { hideEmpty: true }]) {
    assert.ok(worktreeFilterReason({ ...DEFAULT_PREFS, ...patch }, facts))
  }
})

test('one team may span root, main and linked working copies even on identically named branches', () => {
  const root = { id: 'projects', name: 'Проекты', path: 'D:/Проекты', kind: 'root', isGit: false }
  const repo = { id: 'a', name: 'Сервис', path: 'D:/Проекты/Сервис', kind: 'repo', isGit: true }
  const main = { path: repo.path, branch: 'develop', head: 'abcd', main: true }
  const linked = { path: 'D:/Рабочие копии/release', branch: null, head: '1234', main: false, detached: true }
  const where = (cwd, worktreePath, workspaceId) => chatLocation({ cwd, worktreePath, workspaceId }, [root, repo], { a: [main, linked] })
  assert.equal(where(root.path, null, root.id).kind, 'root')
  assert.equal(where(repo.path + '/src', repo.path, repo.id).kind, 'main')
  assert.equal(where('d:/рабочие копии/release/src', null, root.id).tree, linked)
  assert.equal(where('D:/junction/src', linked.path, null).workspace.id, repo.id)
  assert.equal(where('D:/Проекты/другое', null, root.id).kind, 'folder')
})
