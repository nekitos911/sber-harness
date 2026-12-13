import test from 'node:test'
import assert from 'node:assert/strict'
import { hostedTeams, sidebarFamily, sidebarModel, sidebarSessions, standaloneRegistryAgents } from './sidebarAgents.ts'
import { DEFAULT_PREFS, pinnedChats } from './sidebarPrefs.ts'
import type { Session, SubAgent } from '../types.ts'

test('период папок действует до группировки, включая детей, старые ревью и закреплённые', () => {
  const now = Date.parse('2026-12-13T10:43:51.760Z')
  const chat = (id: string, days: number, patch: Partial<Session> = {}) => ({
    id, kind: 'chat', status: 'idle', cwd: '/root', lastActivityAt: now - days * 86_400_000, ...patch,
  } as Session)
  const rows = [
    chat('lead', 0, { role: 'coordinator' }),
    chat('review', 6, { role: 'reviewer', status: 'done', report: { status: 'done', at: now - 6 * 86_400_000 } }),
    chat('idle', 2, { role: 'coordinator' }), chat('pin', 4, { pinnedAt: now }), chat('child', 3, { parentId: 'lead' }),
    chat('remote', 2, { parentId: 'lead', cwd: '/other' }),
    chat('legacy', 6, { parentId: 'lead', archived: true, status: 'done' }),
    chat('live', 5, { parentId: 'idle', status: 'running' }), chat('ask', 3, { parentId: 'lead', waitingFor: 'permission' }),
    chat('second', 3, { parentId: 'idle', waitingFor: 'answer' }),
    chat('open', 5), chat('archived', 4, { archived: true, archiveSource: 'manual' }),
  ]
  const ids = (list: Session[]) => list.map(s => s.id)
  const daily = sidebarSessions(rows, DEFAULT_PREFS, now, 's:open', false, new Set())
  assert.deepEqual(ids(pinnedChats(rows)), ['pin'])
  assert.deepEqual(ids(daily.visible), ['lead', 'live', 'ask', 'second', 'open'])
  assert.deepEqual(ids(daily.hidden), ['review', 'idle', 'child', 'remote', 'legacy'])
  for (const teams of [false, true]) {
    const tree = sidebarFamily(daily.visible, daily.legacy, teams, s => s.cwd)
    assert.deepEqual(ids(tree.roots), ['lead', 'live', 'second', 'open'])
    assert.deepEqual(ids(tree.kids.get('lead')!), ['ask'])
    assert.ok(hostedTeams(tree.roots, daily.visible).every(group => !group.owner))
  }
  for (const search of [true, false]) {
    const full = sidebarSessions(rows, search ? DEFAULT_PREFS : { ...DEFAULT_PREFS, chatsMaxAgeDays: 0 }, now, null, search, new Set())
    assert.deepEqual(ids(full.visible), ['lead', 'review', 'idle', 'child', 'remote', 'live', 'ask', 'second', 'open'])
    assert.deepEqual(ids(full.legacy), ['legacy'])
  }
})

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
