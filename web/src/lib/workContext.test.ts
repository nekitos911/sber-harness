import test from 'node:test'
import assert from 'node:assert/strict'
import { chatLocation } from './workContext.ts'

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
