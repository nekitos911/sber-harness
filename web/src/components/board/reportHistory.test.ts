import assert from 'node:assert/strict'
import test from 'node:test'
import type { Session, Task, TaskLogEntry } from '../../types.ts'
import { taskReports, reportGitRoot } from './taskReportData.ts'

const event = (type: string, data: Record<string, unknown> = {}): TaskLogEntry =>
  ({ type, at: 5, by: 'worker', text: type, data })
const task = (...log: TaskLogEntry[]) => ({
  log, status: 'in_progress', agentState: 'done', assigneeSessionId: 'worker',
} as Task)

test('report boundaries follow journal order, including equal timestamps and a stale session after rework', () => {
  const t = task(event('agent_done', { summary: 'v1' }), event('checks', { ok: true }), event('rework', { notes: 'fix' }))
  const s = { id: 'worker', report: { status: 'done', summary: 'v1', at: 5 } } as Session
  assert.equal(taskReports(t, s).canAccept, false)
  assert.equal(taskReports(t, s).current, undefined)
  t.log.push(event('agent_done', { summary: 'v2' }), event('review', { verdict: 'APPROVED' }))
  const result = taskReports(t, s)
  assert.equal(result.current?.summary, 'v2')
  assert.equal(result.current?.notes, 'fix')
  assert.equal(result.current?.evidence[0].type, 'review')
  assert.equal(result.previous[0].evidence[0].type, 'checks')
  assert.equal(result.canAccept, true)
  assert.equal(taskReports({ ...t, status: 'done' }, s).canAccept, false)
})

test('managed reports survive a null session report and cannot bypass checks or wrong assignment', () => {
  const t = task(event('agent_done', { summary: 'actual' }))
  assert.equal(taskReports(t).current?.summary, 'actual')
  assert.equal(taskReports({ ...t, checks: { round: 1, workerSessionId: 'worker', state: 'failed' } }).canAccept, false)
  assert.equal(taskReports({ ...t, assigneeSessionId: 'other' }).canAccept, false)
  assert.equal(taskReports(task(event('agent_failed'))).canAccept, false)
})

test('plain folders have no Git actions, linked worktrees use their own root', () => {
  const s = { cwd: '/plain', workspaceId: 'id' } as Session
  const space = { id: 'id', name: 'folder', path: '/plain', isGit: false }
  assert.equal(reportGitRoot(task(), s, [space]), null)
  assert.equal(reportGitRoot(task(), { ...s, worktreePath: '/tree' }, [space]), '/tree')
})
