import assert from 'node:assert/strict'
import test from 'node:test'
import type { Session, Worktree } from '../types'
import { teamTreeLinks } from './teamTrees.ts'

const main: Worktree = { path: 'D:/repo', branch: 'main', head: '', main: true }
const linked = { ...main, path: 'D:/repo/trees/api', main: false }
const chat = (id: string, cwd: string, worktreePath?: string) => ({ id, cwd, worktreePath } as Session)

test('из общей папки оба чата видны у ближайшего дерева, даже если исполнитель работает в подпапке', () => {
  const owner = chat('owner', 'D:/')
  const dev = chat('dev', 'd:\\REPO\\trees\\API\\src')
  const review = chat('review', main.path, linked.path)
  const { byTree, unlisted } = teamTreeLinks([owner, dev, review], { repo: [main, linked] })
  assert.deepEqual(byTree.get(linked), [dev, review])
  assert.equal(byTree.has(main), false)
  assert.deepEqual(unlisted, [])
})

test('пока дерево отсутствует в списке, чат не пропадает и не переезжает в основную копию', () => {
  const worker = chat('dev', main.path, linked.path)
  const pending = teamTreeLinks([worker], { repo: [main] })
  assert.deepEqual(pending.unlisted, [worker])
  assert.equal(pending.byTree.size, 0)
  const unavailable = { ...linked, available: false }
  const loaded = teamTreeLinks([worker], { repo: [main, unavailable] })
  assert.deepEqual(loaded.byTree.get(unavailable), [worker])
  assert.deepEqual(loaded.unlisted, [])
})
