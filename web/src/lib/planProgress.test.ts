import test from 'node:test'
import assert from 'node:assert/strict'
import { coordinatorPlanStatus, groupPlanNodes, nodeFacts, nodeStatus, planCounts, planLiveCount } from './planProgress.ts'
import type { Session, SessionPlan } from '../types'

const node = (state: SessionPlan['nodes'][number]['state'], extra: Partial<SessionPlan['nodes'][number]> = {}) => ({ id: 'api', goal: 'API', state, ...extra })
const plan = (...nodes: SessionPlan['nodes']) => ({ id: 'p', revision: 1, nodes })
test('an accepted audit can report a failed check without blocking its dependants', () => {
  const audit = node('accepted', { mcpRequirements: [
    { server: 'fixture', tool: 'verify', state: 'reported', verdict: 'failed' },
  ] })
  assert.equal(nodeStatus(audit), 'отчёт принят · проверка не пройдена')
  assert.equal(nodeFacts(audit).group, 'accepted')
  assert.equal(planCounts(plan(audit)).accepted, 1)
})

test('pending work has no implied slot, process or accepted result', () => {
  assert.equal(nodeStatus(node('pending')), 'ожидает запуска')
  assert.equal(nodeStatus(node('pending', { waitReason: 'slot' })), 'ожидает слота')
  assert.equal(nodeStatus(node('pending', { waitReason: 'dependency' })), 'ожидает зависимости')
  assert.equal(nodeStatus(node('running'), {status:'stopped'} as Session), 'исполнитель остановлен')
  assert.equal(nodeStatus(node('running'), {report:{status:'done'}} as Session), 'отчёт получен')
  assert.equal(nodeStatus(node('running'), { status: 'idle', nativeWorkflow: { phase: 'reviewing' } } as Session), 'на ревью')
  assert.equal(nodeStatus(node('running'), { status: 'idle', nativeWorkflow: { phase: 'verifying' } } as Session), 'проверка требований')
  assert.equal(nodeStatus(node('verifying'), undefined, 'build'), 'ожидает слота проверки')
  assert.equal(nodeStatus(node('running'), undefined, 'memory'), 'ожидает свободной памяти')
  assert.deepEqual(nodeFacts(node('dispatching'), undefined, 'memory_sample'),
    { group: 'starting', icon: 'queued', label: 'Проверяем доступную память' })
  const p = plan(node('cancelled'), node('blocked'), node('accepted', { unknown: true }))
  assert.equal(planCounts(p).accepted, 0)
  assert.equal(planCounts(p).settled, false)
  assert.equal(nodeStatus(p.nodes[2]), 'результат не подтверждён')
})
test('idle coordinator waits for its own unsettled work; user input and a settled plan take precedence', () => {
  const owner = { status: 'idle' as const, orchestrationPlan: plan(node('running'), node('pending')) }
  assert.equal(coordinatorPlanStatus(owner), 'Ожидает исполнителей')
  assert.equal(coordinatorPlanStatus({...owner, waitingFor: 'permission'}), '')
  assert.equal(coordinatorPlanStatus({...owner, status:'running'}), '')
  assert.equal(coordinatorPlanStatus({...owner, orchestrationPlan: plan(node('blocked'))}), 'План требует внимания')
  assert.equal(coordinatorPlanStatus({...owner, orchestrationPlan: plan(node('accepted'))}), '')
  assert.equal(coordinatorPlanStatus({...owner, orchestrationPlan: plan(node('verifying'))}), 'Ожидает проверки результатов')
})

test('a pending MCP requirement shows the connection and why it is unavailable before the first worker starts', () => {
  const pending = node('pending', { waitReason: 'required_mcp',
    mcpRequirements: [{ server: 'fixture', tool: 'verify', state: 'denied', permissionReason: 'globally_disabled' }] })
  assert.match(nodeStatus(pending), /fixture.*отключён/)
  assert.equal(coordinatorPlanStatus({ status: 'idle', orchestrationPlan: plan(pending) }), 'План ожидает обязательного MCP')
  assert.equal(coordinatorPlanStatus({ status: 'running', orchestrationPlan: plan(pending) }), '')
  assert.equal(coordinatorPlanStatus({ status: 'idle', orchestrationPlan: plan(pending, node('running')) }), 'Ожидает исполнителей')
})

test('only the worker with a coordination question waits for its coordinator', () => {
  const running = node('running')
  const sibling = { status: 'running', pid: 1 } as Session
  const question = { ...sibling, waitingFor: 'answer' as const, pendingPlanQuestions: ['q'] }
  assert.equal(nodeStatus(running, { ...question, waitingForCoordinator: true }), 'Ждёт координатора')
  assert.equal(nodeStatus(running, question), 'Ждёт ответа')
  assert.equal(nodeStatus(running, sibling), 'в работе')
})

test('only an active required peer question between current attempts explains an idle worker', () => {
  const first = node('running', { sessionId: 'one', attemptRevision: 1 })
  const second = node('running', { id: 'check', sessionId: 'two', attemptRevision: 2 })
  const team = { ...plan(first, second), owner: 'lead', revision: 2 }
  const peerWait = { required: true, deadlineAt: Date.now() + 60000, planId: 'p', revision: 1, attemptId: 'a', peerId: 'two', peerAttemptId: 'b' }
  const sender = { id: 'one', parentId: 'lead', status: 'idle', peerWait,
    plan: { planId: 'p', nodeId: 'api', revision: 1, attemptId: 'a', access: 'read' } } as Session
  const peer = { ...sender, id: 'two', peerWait: undefined, status: 'running', pid: 1,
    plan: { ...sender.plan!, nodeId: 'check', revision: 2, attemptId: 'b' } } as Session
  const status = (worker = sender, other = peer, connected = true, p: SessionPlan = team) =>
    groupPlanNodes(p, [worker, other], {}, connected).flatMap(g => g.rows).find(r => r.node.id === 'api')!.status
  assert.deepEqual(status(), { group: 'peer', icon: 'dependency', label: 'Ждёт ответа коллеги' })
  assert.equal(status({ ...sender, waitingFor: 'answer' }).group, 'attention')
  assert.equal(status({ ...sender, status: 'stopped' }).group, 'stopped')
  for (const patch of [{ required: false }, { deadlineAt: Date.now() }, { attemptId: 'old' }, { revision: 2 },
    { planId: 'other' }, { peerId: 'one' }, { peerAttemptId: 'old' }]) {
    assert.equal(status({ ...sender, peerWait: { ...peerWait, ...patch } }).group, 'unknown')
  }
  assert.equal(status({ ...sender, parentId: 'other' }).group, 'unknown')
  assert.equal(status(sender, { ...peer, status: 'failed' }).group, 'unknown')
  assert.equal(status(sender, peer, false).group, 'unknown')
  assert.equal(status(sender, peer, true, { ...team, nodes: [{ ...first, recovery: 'resume' }, second] }).group, 'unknown')
})

test('only observed workers of running nodes in this plan contribute to the live count', () => {
  const members = new Set(['active', 'starting', 'lost', 'answer', 'reported'])
  const sessions = [
    { id: 'active', pid: 1 }, { id: 'elsewhere', pid: 2 },
    { id: 'starting', pid: 3, phase: 'starting' },
    { id: 'lost', pid: 4, workerLiveness: { state: 'lost' } },
    { id: 'answer', pid: 5, waitingFor: 'answer' }, { id: 'reported', pid: 6, report: { status: 'done' } },
  ].map(s => ({ ...s, status: 'running' }) as Session)
  assert.equal(planLiveCount(sessions, members), 1)
})

test('10/20/50/100 nodes partition exactly once in stable scheduler order', () => {
  const states = ['accepted', 'running', 'blocked', 'pending', 'failed', 'verifying', 'recovering', 'cancelled'] as const
  for (const size of [10, 20, 50, 100]) {
    const p = plan(...Array.from({ length: size }, (_, i) => node(states[i % states.length], { id: 'n' + i, sessionId: 's' + i, unknown: i % 9 === 0 })))
    const sessions = p.nodes.map(n => ({id:n.sessionId, status:'running', pid:12}) as Session)
    const groups = groupPlanNodes(p, sessions, {}, true)
    const ids = groups.flatMap(g => g.rows.map(r => r.node.id))
    assert.equal(ids.length, size)
    assert.equal(new Set(ids).size, size)
    assert.deepEqual(groupPlanNodes(p, sessions.toReversed(), {}, true), groups)
    for (const group of groups) assert.deepEqual(group.rows.map(r => r.node), p.nodes.filter(n => group.rows.some(r => r.node === n)))
    assert.equal(groups.find(g => g.key === 'accepted')?.rows.length || 0, planCounts(p).accepted)
    assert.ok(groups.find(g => g.key === 'unknown')?.rows.length)
  }
})
test('receipt, admission, lost connection and outcomes use the same facts for label, icon and group', () => {
  const running = node('running')
  const s = { status:'running', pid:14 } as Session
  assert.deepEqual(nodeFacts(running, s), { group:'running', icon:'running', label:'в работе' })
  assert.equal(nodeFacts(running, s, 'memory').group, 'resource')
  assert.equal(nodeFacts(running, s, undefined, false).group, 'unknown')
  assert.equal(nodeFacts(running, {...s, pid:null}).group, 'unknown')
  assert.equal(nodeFacts(running, {...s, openQuestionCount:1}).icon, 'waiting_answer')
  assert.equal(nodeFacts(running, {...s, report:{status:'done', at:1}}).group, 'reported')
  assert.equal(nodeFacts(node('accepted'), {...s, status:'stopped'}, 'slot').group, 'accepted')
  assert.equal(nodeFacts(node('accepted', {unknown:true}), s).group, 'unknown')
  assert.equal(planCounts(plan(node('accepted',{waitReason:'clarification'}))).accepted, 0)
  assert.equal(nodeFacts(node('pending', {waitReason:'dependency'})).icon, 'dependency')
  assert.equal(nodeFacts(node('running'), {...s, workerLiveness:{state:'lost',reason:'gone',attemptId:'a'}}).group,'interrupted')
})


test('a budget wait left from the previous observation cannot hide a stopped worker or a user request', () => {
  const running = node('running')
  assert.equal(nodeFacts(running, {status:'stopped'} as Session, 'memory').group, 'stopped')
  assert.equal(nodeFacts(running, {waitingFor:'permission'} as Session, 'slot').icon, 'waiting_permission')
})
test('regrouping a single changed result preserves the relative order of every other node', () => {
  const p = plan(...['c','a','b','d'].map(id => node('pending',{id})))
  const previous = groupPlanNodes(p, [], {}, true)
  const updated = {...p,nodes:p.nodes.map(n => n.id === 'a' ? {...n,state:'accepted' as const} : n)}
  const next = groupPlanNodes(updated, [], {}, true)
  assert.deepEqual(previous[0].rows.map(r => r.node.id), ['c','a','b','d'])
  assert.deepEqual(next.map(g => g.rows.map(r => r.node.id)), [['c','b','d'],['a']])
})
