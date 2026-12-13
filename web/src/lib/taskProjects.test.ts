import { test } from 'node:test'
import assert from 'node:assert/strict'
import { taskLocation, taskProject } from './taskProjects.ts'
import type { Workspace } from '../types'

const plain = { id: 'plain', name: 'Проект', path: 'D:/projects/plain', isGit: false }
const git = { ...plain, id: 'git', path: 'D:/projects/repo', isGit: true }
const all: Workspace[] = [
  { ...plain, id: 'shared', kind: 'root', path: 'D:/projects' },
  { ...plain, id: 'temporary', kind: 'folder', path: 'D:/scratch' },
  plain, git,
]

test('ordinary and Git projects retain their exact ids even with a common root and identical labels', () => {
  assert.deepEqual(all.filter(taskProject), [plain, git])
  for (const ws of [plain, git]) assert.deepEqual(taskLocation(all, ws.id), { workspaceId: ws.id })
  assert.deepEqual(taskLocation(all, null), { location: 'root' })
  assert.deepEqual(taskLocation([git, plain], null), {})
})

test('a stale or temporary assignment cannot silently redirect a task to the common root', () => {
  for (const id of ['shared', 'temporary', 'gone']) assert.throws(() => taskLocation(all, id), /Выберите/)
  assert.equal(taskProject(undefined), false)
})
