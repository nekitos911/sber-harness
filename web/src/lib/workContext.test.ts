import test from 'node:test'
import assert from 'node:assert/strict'
import { chatLocation, externalWorktree, worktreeHead } from './workContext.ts'
import { DEFAULT_PREFS, worktreeFilterReason } from './sidebarPrefs.ts'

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
