// Run: node --test web/src/lib/sidebarPrefs.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { byProject, chatHidden, containingKey, hiddenProjectIds, projectInitial, withProjectName } from './sidebarPrefs.ts'

test('выбор проектов учитывает отдельные исключения и общий переключатель папок', () => {
  const projects = [{ id: 'a', isGit: true }, { id: 'b', isGit: false }, { id: 'c', isGit: true, kind: 'folder' }]
  const p = { ...DEFAULT_PREFS, hiddenProjects: ['a'], folders: false }
  assert.deepEqual([...hiddenProjectIds(projects, p)], ['a', 'b', 'c'])
  assert.deepEqual([...hiddenProjectIds(projects, { ...p, folders: true })], ['a'])
  assert.equal(hiddenProjectIds(projects, DEFAULT_PREFS).size, 0)
})

test('фильтры не скрывают открытый чат, вопрос, разрешение или результат для проверки', () => {
  const p = { ...DEFAULT_PREFS, showCli: false, runningOnly: true, chatsMaxAgeDays: 1 }
  const chat = { origin: 'cli', status: 'idle', lastActivityAt: 1 }
  const now = 3 * 86400000
  assert.equal(chatHidden(p, chat, now, false, false, false), true)
  assert.equal(chatHidden(p, chat, now, true, false, false), false)
  assert.equal(chatHidden(p, { ...chat, openQuestionCount: 1 }, now, false, false, false), false)
  assert.equal(chatHidden(p, { ...chat, waitingFor: 'permission' }, now, false, false, false), false)
  assert.equal(chatHidden({ ...p, showCli: true }, chat, now, false, false, true), false)
  assert.equal(chatHidden({ ...DEFAULT_PREFS, chatsMaxAgeDays: 1 }, chat, now, false, true, false), false)
  assert.equal(hidesSomething({ ...DEFAULT_PREFS, runningOnly: true }), true)
})

test('вложенные проекты, фильтр и сортировка по активности на 1000 проектах', () => {
  const projects = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), name: 'repo-' + i }))
  const paths = new Map(projects.map(p => ['d:/repo/' + p.id, p.id]))
  paths.set('d:/repo/7/nested', 'child')
  assert.equal(containingKey('d:/repo/7/nested/src', paths), 'd:/repo/7/nested')
  assert.equal(containingKey('d:/repo/70x', paths), null)
  const chats = Array.from({ length: 10000 }, (_, i) => ({ cwd: 'd:/repo/' + i % 1000 + '/src', status: i < 5000 ? 'running' : 'idle', lastActivityAt: i }))
  const prefs = { ...DEFAULT_PREFS, runningOnly: true, order: 'activity' as const }
  const indexed = byProject(chats.filter(c => !chatHidden(prefs, c, 0, false, false, c.status === 'running')),
    c => paths.get(containingKey(c.cwd, paths)!) ?? null)
  assert.equal(indexed.size, 1000)
  assert.equal(indexed.get('7')?.length, 5)
  let calls = 0
  const sorted = orderProjects(projects, prefs, p => { calls++; return indexed.get(p.id)!.at(-1)!.lastActivityAt })
  assert.equal(calls, projects.length)
  assert.equal(sorted[0].id, '999')
})
import { DEFAULT_PREFS, compareChats, compareRows, filteredOut, hidesSomething, isDefault, keepOrder, loadPrefs, matchesProject, moveTo, orderProjects, prGroup, staleChat, statusGroup, turnStarts } from './sidebarPrefs.ts'

const wt = { main: false, detached: false, sleeping: false, createdBy: 'user', empty: false }

test('filters: each switch hides its kind; older worktrees count as made outside; the main one never is', () => {
  assert.equal(filteredOut(DEFAULT_PREFS, { ...wt, sleeping: true, empty: true }), false)
  assert.equal(filteredOut({ ...DEFAULT_PREFS, hideSleeping: true }, { ...wt, sleeping: true }), true)
  assert.equal(filteredOut({ ...DEFAULT_PREFS, hideMain: true }, { ...wt, main: true }), true)
  assert.equal(filteredOut({ ...DEFAULT_PREFS, hideAgentMade: true }, { ...wt, createdBy: 'agent' }), true)
  assert.equal(filteredOut({ ...DEFAULT_PREFS, showCli: false }, { ...wt, createdBy: undefined }), true)
  assert.equal(filteredOut({ ...DEFAULT_PREFS, showCli: false }, { ...wt, main: true, createdBy: undefined }), false)
  assert.equal(filteredOut({ ...DEFAULT_PREFS, showCli: false }, { ...wt, createdBy: 'external', chats: true }), false, 'harness chats work in it')
  assert.equal(filteredOut({ ...DEFAULT_PREFS, hideDetached: true }, { ...wt, detached: true }), true)
  assert.equal(filteredOut({ ...DEFAULT_PREFS, hideEmpty: true }, { ...wt, empty: true }), true)
})

test('the dot and «Сбросить»: hiding settings vs any setting; the dragged order is neither', () => {
  assert.equal(hidesSomething(DEFAULT_PREFS), false)
  assert.equal(hidesSomething({ ...DEFAULT_PREFS, group: 'status' }), false)
  assert.equal(hidesSomething({ ...DEFAULT_PREFS, hiddenProjects: ['w1'] }), true)
  assert.equal(isDefault({ ...DEFAULT_PREFS, projectOrder: ['b', 'a'] }), true)
  assert.equal(isDefault({ ...DEFAULT_PREFS, showTime: false }), false)
})

test('status and PR groups', () => {
  assert.equal(statusGroup(['running', 'waiting_permission'], false, false), 'attention')
  assert.equal(statusGroup(['idle'], true, false), 'error')
  assert.equal(statusGroup(['running', 'idle'], false, false), 'busy')
  assert.equal(statusGroup(['done', 'done'], false, false), 'idle')
  assert.equal(statusGroup([], false, true), 'done')
  assert.equal(statusGroup([], false, false), 'idle')
  assert.equal(prGroup(null), 'none')
  assert.equal(prGroup({ state: 'declined' }), 'none')
  assert.equal(prGroup({ state: 'open', reviewers: [] }), 'open')
  assert.equal(prGroup({ state: 'open', reviewers: [{}] }), 'review')
  assert.equal(prGroup({ state: 'open' }, 'review'), 'review')
  assert.equal(prGroup({ state: 'merged' }), 'merged')
})

test('worktree sorts', () => {
  const rows = [
    { name: 'b', rank: 2, last: 5, created: 1, changes: 0 },
    { name: 'a', rank: 1, last: 1, created: 3, changes: 4 },
    { name: 'c', rank: 0, last: 9, created: 2, changes: 4 },
  ]
  const names = (s: Parameters<typeof compareRows>[0]) => [...rows].sort(compareRows(s)).map((r) => r.name).join('')
  assert.equal(names('activity'), 'cab')
  assert.equal(names('name'), 'abc')
  assert.equal(names('new'), 'acb')
  assert.equal(names('changes'), 'cab')
})

test('project order: manual keeps the dragged order, new ones after; drag moves onto the target place', () => {
  const list = [{ id: 'a', name: 'Яблоко' }, { id: 'b', name: 'Банан' }, { id: 'c', name: 'Вишня' }]
  const ids = (p: Partial<typeof DEFAULT_PREFS>, last = (x: { id: string }) => ({ a: 1, b: 3, c: 2 })[x.id] ?? 0) => orderProjects(list, { ...DEFAULT_PREFS, ...p }, last).map((x) => x.id).join('')
  assert.equal(ids({}), 'abc')
  assert.equal(ids({ projectOrder: ['c', 'a'] }), 'cab')
  assert.equal(ids({ order: 'alpha' }), 'bca')
  assert.equal(ids({ order: 'alpha', projectNames: { a: 'Ананас' } }), 'abc')
  assert.equal(orderProjects(list, { ...DEFAULT_PREFS, order: 'alpha' }, () => 0,
    new Map([['a', 'Сервис · Север'], ['b', 'Сервис · Юг']])).map(x => x.id).join(''), 'cab')
  assert.equal(ids({ order: 'activity' }), 'bca')
  assert.deepEqual(moveTo(['a', 'b', 'c', 'd'], 'a', 'c'), ['b', 'c', 'a', 'd'])
  assert.deepEqual(moveTo(['a', 'b', 'c', 'd'], 'd', 'b'), ['a', 'd', 'b', 'c'])
  assert.deepEqual(moveTo(['a', 'b'], 'a', 'zz'), ['a', 'b'])
})

test('«Скрывать чаты старше N дней»: by last activity; a chat that works or waits for you never hides', () => {
  const now = Date.parse('2026-11-18T12:00:00Z')
  const old = { lastActivityAt: now - 4 * 86400000, status: 'idle', waitingFor: null }
  const hourly = { ...DEFAULT_PREFS, chatsMaxAgeDays: 1 / 24 }
  assert.equal(staleChat(hourly, { ...old, lastActivityAt: now - 3600000 }, now), false)
  assert.equal(staleChat(hourly, { ...old, lastActivityAt: now - 3600001 }, now), true)
  assert.equal(staleChat(DEFAULT_PREFS, old, now), true)
  assert.equal(staleChat(loadPrefs({ chatsMaxAgeDays: 0 }), old, now), false)
  for (const active of [{ queued: 1 }, { startWait: 1 }, { executionQueued: true }, { bgShells: ['id'] }, { deferredQuestionCount: 1 },
    { turnClosing: true }, { phase: 'auth' }, { pendingPlanQuestions: ['q'] }])
    assert.equal(staleChat(DEFAULT_PREFS, { ...old, ...active }, now), false)
  const p = { ...DEFAULT_PREFS, chatsMaxAgeDays: 3 }
  assert.equal(staleChat(p, old, now), true)
  assert.equal(staleChat(p, { ...old, lastActivityAt: now - 2 * 86400000 }, now), false)
  assert.equal(staleChat(p, { ...old, status: 'running' }, now), false)
  assert.equal(staleChat(p, { ...old, waitingFor: 'answer' }, now), false)
  assert.equal(hidesSomething(p), true)
})

test('период папки отсекает старый результат, закрепление и отметку о перезапуске не считает работой', () => {
  const now = Date.parse('2026-12-13T10:43:51.760Z')
  const day = 86_400_000
  const old = { status: 'idle', lastActivityAt: now - 2 * day }
  const cut = { ...old, status: 'stopped', interrupted: { at: now - 2 * day, reason: 'harness_restart' } }
  for (const s of [old, cut, { ...old, status: 'done', lastActivityAt: now - 6 * day },
    { ...old, pinnedAt: now, lastActivityAt: now - 4 * day }]) {
    assert.equal(staleChat(DEFAULT_PREFS, s, now), true)
    assert.equal(chatHidden(DEFAULT_PREFS, s, now, false, false, false), true)
    assert.equal(chatHidden(DEFAULT_PREFS, s, now, false, true, false), false)
  }
  assert.equal(staleChat(DEFAULT_PREFS, { ...cut, waitingFor: 'answer' }, now), false)
  assert.equal(staleChat(DEFAULT_PREFS, { ...cut, lastActivityAt: now - day }, now), false)
  assert.equal(staleChat(DEFAULT_PREFS, { ...cut, lastActivityAt: now - day - 1 }, now), true)
})

test('saved prefs: the old «скрыть созданные вне harness» turns «Из CLI» off; unknown keys go', () => {
  assert.deepEqual(loadPrefs(null), DEFAULT_PREFS)
  assert.equal(loadPrefs({ hideExternal: true }).showCli, false)
  assert.equal(loadPrefs({ hideExternal: false, showCli: false }).showCli, false)
  assert.equal(loadPrefs({ hideExternal: false, group: 'pr' }).showCli, true)
  assert.equal('hideExternal' in loadPrefs({ hideExternal: true }), false)
})

test('activity order: a chat moves when a turn starts, not on each streamed event', () => {
  let t = turnStarts(new Map(), [{ id: 'a', status: 'idle', lastActivityAt: 10 }, { id: 'b', status: 'running', lastActivityAt: 20 }])
  assert.deepEqual([t.get('a')?.at, t.get('b')?.at], [10, 20])
  t = turnStarts(t, [{ id: 'a', status: 'idle', lastActivityAt: 10 }, { id: 'b', status: 'running', lastActivityAt: 99 }])
  assert.equal(t.get('b')?.at, 20, 'streaming keeps its place')
  t = turnStarts(t, [{ id: 'a', status: 'running', lastActivityAt: 50 }, { id: 'b', status: 'idle', lastActivityAt: 120 }])
  assert.deepEqual([t.get('a')?.at, t.get('b')?.at], [50, 20], 'a started a turn; b ending one does not move')
  assert.deepEqual(turnStarts(t, [{ id: 'a', status: 'running', lastActivityAt: 70 }]).get('a')?.at, 50, 'idempotent')
})

test('held order: nothing moves under the pointer, new items after', () => {
  const ids = (list: string[], held: string[]) => keepOrder(list, (x) => x, held).join('')
  assert.equal(ids(['c', 'a', 'b'], ['a', 'b', 'c']), 'abc')
  assert.equal(ids(['d', 'c', 'a', 'b'], ['a', 'b', 'c']), 'abcd')
  assert.equal(ids(['b', 'a'], ['a', 'x', 'b']), 'ab')
})

test('chat rows stay in creation order as activity changes, unless sorted by name', () => {
  const chats = [
    { title: 'Б старый', createdAt: 1, lastActivityAt: 50 },
    { title: 'А новый', createdAt: 3, lastActivityAt: 10 },
    { title: 'В средний', createdAt: 2, lastActivityAt: 30 },
  ]
  const order = (s: 'new' | 'activity' | 'name') => [...chats].sort(compareChats(s)).map((c) => c.title[0])
  assert.deepEqual(order('new'), ['А', 'В', 'Б'])
  chats[0].lastActivityAt += 100
  assert.deepEqual(order('activity'), ['А', 'В', 'Б'])
  assert.deepEqual(order('name'), ['А', 'Б', 'В'])
})

test('pinned chats ignore sidebar filters and keep pin order while archive removes them', async () => {
  const { pinnedChats } = await import('./sidebarPrefs.ts')
  const rows = [
    { id: 'later', kind: 'chat', pinnedAt: 4, origin: 'cli' },
    { id: 'archived', kind: 'chat', pinnedAt: 1, archived: true },
    { id: 'old', kind: 'chat', pinnedAt: 2 },
    { id: 'ordinary', kind: 'chat' },
  ]
  assert.deepEqual(pinnedChats(rows).map((s) => s.id), ['old', 'later'])
})

test('an empty project is discoverable by name or full path', async () => {
  const { matchesProject } = await import('./sidebarPrefs.ts')
  const project = { name: 'Search Service', path: 'D:\\Workspace\\Service' }
  assert.equal(matchesProject(project, ' search service '), true)
  assert.equal(matchesProject(project, 'workspace/service'), true)
  assert.equal(matchesProject(project, 'unrelated'), false)
})


test('local display name and technical repository name are both searchable', () => {
  const repo = { name: 'payments-platform-service', path: 'D:/Dev/Платежи' }
  for (const q of ['Лимиты', 'payments-platform', 'Платежи']) assert.ok(matchesProject(repo, q, 'Лимиты'))
})

test('имя проекта хранится по ID, очистка не затрагивает соседнюю папку', () => {
  const names = { a: 'Тарифы' }
  const renamed = withProjectName(names, 'b', '  Лимиты  ')
  assert.deepEqual(renamed, { a: 'Тарифы', b: 'Лимиты' })
  assert.deepEqual(names, { a: 'Тарифы' })
  assert.deepEqual(withProjectName(renamed, 'b', '   '), names)
  assert.equal(renamed.b, 'Лимиты')
})

test('значок использует одну букву или цифру, личное оформление не меняет фильтры', () => {
  assert.equal(projectInitial('  Сверка договоров'), 'С')
  assert.equal(projectInitial('billing-service'), 'B')
  assert.equal(projectInitial('№7 Отчёты'), '7')
  assert.equal(projectInitial('ё'), 'Ё')
  assert.equal(projectInitial('—'), '')
  const prefs = loadPrefs({ projectIcons: { a: { symbol: 'letters', color: 'teal' } } })
  assert.equal(isDefault(prefs), true)
  assert.equal(prefs.projectIcons?.a.color, 'teal')
})
