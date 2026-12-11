import test from 'node:test'
import assert from 'node:assert/strict'
import { hostedTeams, sidebarFamily, sidebarModel, standaloneRegistryAgents } from './sidebarAgents.ts'
import type { Session, SubAgent } from '../types.ts'

test('sidebar reports the observed model, explicit requested model, or unknown', () => {
  assert.deepEqual(sidebarModel({ kind: 'chat', model: 'requested', cliModel: 'actual' }), { id: 'actual', source: 'Модель' })
  assert.deepEqual(sidebarModel({ kind: 'chat', model: 'requested' }), { id: 'requested', source: 'Запрошенная модель' })
  assert.deepEqual(sidebarModel({ kind: 'chat', model: null }), { id: '', source: 'Модель неизвестна' })
  assert.deepEqual(sidebarModel({ kind: 'chat', model: null }, 'configured-model'), { id: 'configured-model', source: 'Из настроек CLI' })
  assert.deepEqual(sidebarModel({ kind: 'chat', model: null, cliModel: 'actual' }, 'configured-model'), { id: 'actual', source: 'Модель' })
  assert.equal(sidebarModel({ kind: 'terminal', model: null }).source, 'Терминал')
})

test('the registry only contributes distinct agent identities not already represented by a chat', () => {
  const sameTitle = { id: 'second', name: 'Same title' } as SubAgent
  const entries = [
    { id: 'cli-id', name: 'Same title' } as SubAgent,
    { id: 'session-id', name: 'Duplicate parent' } as SubAgent,
    sameTitle, sameTitle,
    { id: 'third', name: 'Same title' } as SubAgent,
  ]
  const sessions = [{ id: 'session-id', externalSessionId: 'cli-id' }] as Session[]
  assert.deepEqual(standaloneRegistryAgents(entries, sessions).map((a) => a.id), ['second', 'third'])
})


test('physical and team views use the same chat IDs across repositories and independent WorkRuns', () => {
  const chats = [
    { id: 'a', routingId: 'one', role: 'coordinator' }, { id: 'b', routingId: 'two', role: 'coordinator' },
    { id: 'same-place', parentId: 'a' }, { id: 'other-repo', routingId: 'one' }, { id: 'unrelated', parentId: 'b' },
  ] as import('../types').Session[]
  const places = sidebarFamily(chats, [], false)
  const teams = sidebarFamily(chats, [], true)
  assert.deepEqual(places.roots.map(s => s.id), chats.map(s => s.id))
  assert.deepEqual(teams.roots.map(s => s.id), ['a', 'b'])
  assert.deepEqual(teams.kids.get('a')?.map(s => s.id), ['same-place', 'other-repo'])
  assert.deepEqual(teams.kids.get('b')?.map(s => s.id), ['unrelated'])
})

test('physical grouping nests only an actual child in the same working copy', () => {
  const chats = [
    { id: 'lead', cwd: '/root/api', role: 'coordinator' }, { id: 'same', cwd: '/root/api', parentId: 'lead' },
    { id: 'linked', cwd: '/trees/feature', parentId: 'lead' },
  ] as Session[]
  const places = sidebarFamily(chats, [], false, s => s.cwd)
  assert.deepEqual(places.roots.map(s => s.id), ['lead', 'linked'])
  assert.deepEqual(places.kids.get('lead')?.map(s => s.id), ['same'])
})

test('twelve workers sharing a physical copy group by confirmed owner, an independent chat stays separate', () => {
  const lead = { id: 'real-lead', role: 'coordinator', routingId: 'run' } as Session
  const children = Array.from({length:12}, (_,i) => ({ id: 'child-' + i, role: 'worker', cwd: '/repo', parentId: lead.id }) as Session)
  const solo = { id: 'solo', role: 'solo', title: lead.title, cwd: '/repo' } as Session
  const rows = [...children, solo]
  const groups = hostedTeams(rows, [lead, ...rows])
  assert.deepEqual(groups.map(g => [g.owner?.id, g.rows.length]), [[lead.id, 12], [undefined, 1]])
  assert.deepEqual(groups.flatMap(g => g.rows.map(r => r.id)), rows.map(r => r.id))
})

test('same-copy owner contains both direct and confirmed WorkRun members without a second header', () => {
  const members = [
    {id:'owner',role:'coordinator',routingId:'one',cwd:'/copy'},
    {id:'direct',parentId:'owner',cwd:'/copy'}, {id:'run-child',routingId:'one',cwd:'/copy'},
    {id:'remote',parentId:'owner',cwd:'/other'}, {id:'independent',cwd:'/copy'},
  ] as Session[]
  const tree = sidebarFamily(members, [], false, s => s.cwd)
  assert.deepEqual(tree.kids.get('owner')?.map(s => s.id), ['direct','run-child'])
  assert.deepEqual(tree.roots.map(s => s.id), ['owner','remote','independent'])
})
