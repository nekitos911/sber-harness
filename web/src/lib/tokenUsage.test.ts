import test from 'node:test'
import assert from 'node:assert/strict'
import type { Session, Workspace, Worktree } from '../types.ts'
import { readTokenPeriod, saveTokenPeriod, tokenBreakdown, tokenMeterSessions, tokenRange, tokenThreshold, tokenTotals, tokenWarningKey } from './tokenUsage.ts'

const chat = (id: string, extra: Partial<Session> = {}) => ({
  id, kind: 'chat', cwd: '/repo', tokensIn: 100, tokensOut: 25, ...extra,
} as Session)

test('Сумма включает архив и служебные чаты, исключает терминалы, виртуальные чаты и размер контекста', () => {
  const usage = tokenTotals([
    chat('a', { context: { tokens: 9000 } }), chat('b', { archived: true }), chat('c', { system: true }),
    chat('d', { virtual: true }), chat('e', { kind: 'terminal' }),
  ])
  assert.deepEqual(usage, {
    count: 3, input: { value: 300, partial: false }, output: { value: 75, partial: false }, total: { value: 375, partial: false },
  })
})

test('Нет статистики и частичная статистика различаются по каждому счётчику', () => {
  assert.equal(tokenTotals([]).total.value, null)
  const unknown = chat('a', { tokensIn: 0, tokensOut: 0 })
  assert.equal(tokenTotals([unknown]).total.value, null)
  const partial = tokenTotals([chat('b', { tokensOut: undefined })])
  assert.deepEqual(partial.input, { value: 100, partial: false })
  assert.equal(partial.output.value, null)
  assert.deepEqual(partial.total, { value: 100, partial: true })
  const mixed = tokenTotals([unknown, chat('c'), chat('d', { tokensIn: -1, tokensOut: NaN })])
  assert.deepEqual(mixed.input, { value: 100, partial: true })
  assert.deepEqual(mixed.output, { value: 25, partial: true })
  assert.deepEqual(mixed.total, { value: 125, partial: true })
})

test('Открытие пустого чата не делает подтверждённый итог неполным', () => {
  const unused = chat('new', { status: 'idle', tokensIn: 0, tokensOut: 0, createdAt: 123, tokenTrackingSince: 123 })
  const known = chat('measured')
  assert.deepEqual(tokenTotals([known, unused]), tokenTotals([known]))
  for (const other of [{ turnCount: 1 }, { externalSessionId: 'continued' }, { tokenUsagePartial: true }]) {
    assert.equal(tokenTotals([known, { ...unused, ...other }]).total.partial, true)
  }
})

test('Команда одинакова из чата исполнителя и виртуального чата, включает вложенные и связанные по маршруту сессии', () => {
  const rows = [
    chat('a', { role: 'coordinator', routingId: 'run' }), chat('b', { parentId: 'a' }),
    chat('c', { parentId: 'b' }), chat('d', { routingId: 'run' }), chat('v', { parentId: 'c', virtual: true }), chat('other'),
  ]
  for (const id of ['a', 'b', 'v']) {
    const { team } = tokenBreakdown(rows, id, null, [], {})
    assert.deepEqual(team.map(s => s.id), ['a', 'b', 'c', 'd'])
    assert.equal(tokenTotals(team).total.value, 500)
  }
  const loop = [chat('a', { parentId: 'b' }), chat('b', { parentId: 'a' })]
  assert.equal(tokenBreakdown(loop, 'b', null, [], {}).team.length, 2)
})

test('Проект учитывает все рабочие копии, отделяет чужого исполнителя и доступен без активного чата', () => {
  const spaces = [{ id: 'one', name: 'Основной', path: '/repo' }, { id: 'two', name: 'Другой', path: '/repo/nested' }] as Workspace[]
  const trees = { one: [{ path: 'D:/tree' } as Worktree] }
  const rows = [chat('a'), chat('b', { cwd: 'd:/TREE/src', workspaceId: 'two' }),
    chat('c', { parentId: 'a', cwd: '/repo/nested/src' }), chat('d', { cwd: '/loose' }), chat('v', { virtual: true })]
  const result = tokenBreakdown(rows, 'a', null, spaces, trees)
  assert.equal(result.project?.usage.total.value, 250)
  assert.deepEqual(result.team.map(s => s.id), ['a', 'c'])
  assert.deepEqual(result.projects.map(p => [p.id, p.usage.count]), [['one', 2], ['two', 1], [null, 1]])
  assert.equal(tokenBreakdown(rows, null, '/repo/nested', spaces, trees).project?.id, 'two')
  assert.equal(tokenBreakdown([], null, '/repo', spaces, trees).project?.usage.total.value, null)
  assert.equal(tokenBreakdown(rows, null, null, spaces, trees).project, undefined)
})

test('Порог принимает только положительное безопасное целое', () => {
  assert.equal(tokenThreshold('1000000'), 1000000)
  for (const value of ['', '0', '-1', '1.5', 'Infinity', '1e4', '9007199254740992']) assert.equal(tokenThreshold(value), null)
})

const sunday = new Date(2025, 0, 5, 23, 59, 59, 999).getTime()
const day = tokenRange('day', sunday)!
const week = tokenRange('week', sunday)!

test('после удаления и обновления окна сохраняются расход и кэш за день, неделю и всё время', () => {
  const removed = [{ workspaceId: 'one',
    all: { input: 100, output: 20, cacheInput: 100, cacheRead: 50 },
    week: { start: week.days[0], input: 70, output: 10, cacheInput: 70, cacheRead: 30 },
    day: { start: day.days[0], input: 20, output: 4, cacheInput: 20, cacheRead: 5 } }]
  const before = chat('archived', { archived: true, tokensIn: 100, tokensOut: 20, tokensCacheInput: 100, tokensCacheRead: 50,
    createdAt: week.start - 1, tokenTrackingSince: week.start,
    tokenDays: { '2025-01-04': { input: 50, output: 6, cacheInput: 50, cacheRead: 25 }, '2025-01-05': removed[0].day } })
  const live = chat('current', { createdAt: day.start, status: 'running', liveTokenDays: { '2025-01-05': { input: 3, output: 1 } } })
  for (const [range, amount] of [[day, 24], [week, 80], [undefined, 120]] as const) {
    const original = tokenTotals([before, live], range)
    const after = tokenTotals([live], range, removed)
    assert.deepEqual(after.total, original.total)
    assert.deepEqual(after.cache, original.cache)
    assert.equal(after.deleted, amount)
    assert.equal(after.total.live, 4)
    assert.equal(tokenTotals([], range, removed).total.value, amount)
  }
  assert.equal(tokenTotals([], tokenRange('day', sunday + 1), removed).total.value, null)
  assert.equal(tokenTotals([], tokenRange('week', sunday + 1), removed).total.value, null)
  assert.equal(tokenTotals([], undefined, removed).total.value, 120)
})

test('удалённый расход относится только к своему проекту и не попадает в открытый чат', () => {
  const spaces = [{ id: 'one', name: 'Проект', path: '/repo' }] as Workspace[]
  const row = { workspaceId: 'one', all: { input: 80, output: 5 },
    day: { start: day.days[0], input: 7, output: 1 }, week: { start: week.days[0], input: 8, output: 2 } }
  const removed = [row, { ...row, workspaceId: 'gone' }, { ...row, workspaceId: null }]
  const active = chat('open', { createdAt: day.start })
  const data = tokenBreakdown([active], active.id, active.cwd, spaces, {}, day, removed)
  assert.equal(data.project?.usage.total.value, 133)
  assert.equal(data.project?.usage.deleted, 8)
  assert.equal(data.projects.find(p => p.id === null)?.usage.total.value, 16)
  assert.equal(tokenTotals(data.team, day).total.value, 125)
  assert.equal(tokenTotals([active], day, removed).total.value, 149)
  assert.equal(tokenBreakdown([], null, '/repo', spaces, {}, week, removed).project?.usage.total.value, 10)
})

test('Общая папка видна при ожидании MCP, затем учитывается только расход текущих суток и один итог', () => {
  const spaces = [{ id: 'root', kind: 'root', name: 'Projects', path: 'C:/Projects' },
    { id: 'project', name: 'Проект', path: 'C:/Projects/repo' }] as Workspace[]
  const active = chat('main', { cwd: 'c:/projects', atRoot: true, workspaceId: 'root', createdAt: week.start - 1,
    status: 'running', tokensIn: 0, tokensOut: 0 })
  const other = chat('other', { cwd: 'C:/Projects/repo', createdAt: day.start, parentId: 'main' })
  const current = () => tokenBreakdown([active, other], active.id, active.cwd, spaces, {}, day)
  assert.equal(current().project?.usage.waiting, true)
  assert.equal(current().project?.usage.total.value, null)
  active.liveTokenDays = { '2025-01-04': { input: 300, output: 20 }, '2025-01-05': { input: 24, output: 2 } }
  assert.equal(current().project?.name, 'Общая папка')
  assert.deepEqual(current().project?.usage.total, { value: 26, live: 26, partial: false })
  assert.equal(tokenTotals(current().team, day).total.value, 151)
  assert.equal(tokenTotals([active], week).total.value, 346)
  assert.equal(tokenTotals([active]).total.value, 346)
  active.status = 'idle'
  active.tokenTrackingSince = week.start
  active.tokenDays = { '2025-01-05': { input: 18, output: 2 } }
  assert.deepEqual(current().project?.usage.total, { value: 20, partial: false })
  assert.equal(tokenTotals(current().team, day).total.value, 145)
})

test('Профиль помнит период отдельно от порога и безопасно читает старые настройки', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const entries = new Map([['harness.tokenWarning', '12000']])
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
  } })
  assert.equal(readTokenPeriod(), 'all')
  for (const period of ['day', 'week', 'month', 'all'] as const) {
    assert.ok(saveTokenPeriod(period))
    assert.equal(readTokenPeriod(), period)
    assert.equal(entries.get('harness.tokenWarning'), '12000')
  }
  assert.equal(tokenWarningKey('all', 'all'), 'harness.tokenWarning')
  for (const scope of ['all', 'project', 'chat'] as const) {
    const key = tokenWarningKey('month', scope, 'one')
    assert.ok(key)
    assert.notEqual(key, tokenWarningKey('week', scope, 'one'))
    assert.notEqual(key, tokenWarningKey('all', scope, 'one'))
  }
  for (const bad of ['"year"', 'null', '{}', '{']) {
    entries.set('harness.draft.tokens:period', bad)
    assert.equal(readTokenPeriod(), 'all')
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('blocked') } })
  assert.equal(readTokenPeriod(), 'all')
  assert.equal(saveTokenPeriod('day'), false)
})

test('Месяц с местной полуночи первого числа, включая 29 февраля и границу года', () => {
  const end = new Date(2024, 1, 29, 23, 59, 59, 999).getTime()
  const feb = tokenRange('month', end)!
  assert.equal(feb.start, new Date(2024, 1, 1).getTime())
  assert.equal(feb.days.length, 29)
  assert.equal(feb.days.at(-1), '2024-02-29')
  assert.deepEqual(tokenRange('month', end + 1)?.days, ['2024-03-01'])
  assert.deepEqual(tokenRange('month', sunday)?.days, week.days.slice(2))
})

test('За месяц удалённые чаты учитываются один раз, для старой записи берётся только известная часть', () => {
  const month = tokenRange('month', sunday)!
  const activity = { skills: { count: 2, chars: 30 } }
  const old = { workspaceId: null, all: { input: 100, output: 9 },
    week: { start: week.days[0], input: 80, output: 7 }, day: { start: day.days[0], input: 20, output: 2, activity } }
  const byDay = tokenTotals([], month, [old])
  assert.deepEqual(byDay.total, { value: 22, partial: true })
  assert.equal(byDay.incompleteHistory, true)
  assert.deepEqual(byDay.activity, activity)
  const newer = { ...old, week: { ...old.week, start: '2025-01-06' } }
  const end = tokenRange('month', new Date(2025, 0, 31).getTime())!
  assert.deepEqual(tokenTotals([], end, [newer]).total, { value: 87, partial: true })
  const row = { ...newer, month: { start: '2025-01-01', input: 90, output: 8, cacheInput: 50, cacheRead: 11, activity } }
  const actual = tokenTotals([], end, [row])
  assert.deepEqual(actual.total, { value: 98, partial: false })
  assert.equal(actual.deleted, 98)
  assert.deepEqual(actual.cache, { read: 11, uncached: 39, unknown: 40 })
  assert.deepEqual(actual.activity, activity)
  assert.equal(tokenTotals([], tokenRange('month', new Date(2025, 1, 1).getTime()), [row, old]).total.value, null)
})

test('Символы и действия суммируются отдельно от токенов, в том числе без статистики модели', () => {
  const month = tokenRange('month', sunday)!
  const activity = { text: { count: 2, chars: 15 }, mcp: { count: 1, chars: 0 } }
  const legacy = chat('old', { createdAt: month.start - 1, tokenTrackingSince: month.start,
    tokenActivity: { agents: { count: 4, chars: 1000 } },
    tokenDays: { '2024-12-31': { input: 40, output: 5, activity }, '2025-01-04': { input: 4, output: 2, activity } } })
  const recent = chat('new', { createdAt: day.start, tokensIn: 0, tokensOut: 0, tokenActivity: activity,
    tokenDays: { '2025-01-05': { input: 0, output: 0, activity } } })
  const rows = [legacy, recent, chat('v', { virtual: true, tokenActivity: activity }), chat('t', { kind: 'terminal', tokenActivity: activity })]
  const old = { workspaceId: null, all: { input: 12, output: 3 }, month: { start: month.days[0], input: 2, output: 1, activity },
    week: { start: week.days[0], input: 2, output: 1 }, day: { start: day.days[0], input: 0, output: 0 } }
  const result = tokenTotals(rows, month, [old])
  assert.equal(result.total.value, 9)
  assert.equal(result.total.partial, true)
  assert.deepEqual(result.activity, { text: { count: 6, chars: 45 }, mcp: { count: 3, chars: 0 } })
  assert.equal(tokenTotals(rows, day).total.value, null)
  assert.deepEqual(tokenTotals(rows, day).activity, activity)
  assert.equal(tokenTotals(rows, day, [], day.start).total.value, null)
  assert.deepEqual(tokenTotals(rows).activity, { ...activity, ...legacy.tokenActivity })
  assert.equal(activity.text.count, 2)
})

test('После сброса все области начинают с нуля, старые счётчики и чужая версия замера исключаются', () => {
  const since = day.start + 1
  const spaces = [{ id: 'one', name: 'Проект', path: '/repo' }] as Workspace[]
  const old = chat('old', { createdAt: week.start - 1, tokensCacheInput: 90, tokensCacheRead: 80, tokenUsagePartial: true,
    tokenTrackingSince: week.start, tokenActivity: { skills: { count: 2, chars: 42 } },
    tokenDays: { '2025-01-05': { input: 60, output: 20 } } })
  const stale = chat('stale', { ...old, id: 'stale', tokenMeter: { since: since - 1, tokensIn: 999, tokensOut: 99 } })
  const rows = [old, stale]
  assert.equal(tokenMeterSessions(rows, 0), rows)
  const reset = tokenMeterSessions(rows, since)
  assert.equal(reset[0].createdAt, since)
  assert.equal(rows[0].tokensIn, 100)
  for (const range of [day, week, tokenRange('month', sunday), undefined]) {
    const data = tokenBreakdown(reset, old.id, old.cwd, spaces, {}, range, [], since)
    for (const totals of [tokenTotals([], range, [], since), tokenTotals(reset, range, [], since),
      data.project!.usage, tokenTotals([data.active!], range, [], since)]) {
      assert.deepEqual(totals.total, { value: 0, partial: false })
      assert.equal(totals.input.value, 0)
      assert.equal(totals.output.value, 0)
      assert.equal(totals.activity, undefined)
      assert.equal(totals.cache, undefined)
      assert.ok(!totals.incompleteHistory)
    }
  }
  const activity = { files: { count: 1, chars: 160 } }
  const current = chat('new', { createdAt: since + 1, tokenMeter: { since, tokensIn: 8, tokensOut: 2,
    tokensCacheInput: 6, tokensCacheRead: 3, tokenActivity: activity }, status: 'running',
    liveTokenDays: { '2025-01-05': { input: 4, output: 1 } } })
  const next = tokenMeterSessions([...rows, current], since)
  assert.equal(next[2].createdAt, since + 1)
  for (const range of [day, undefined]) {
    const totals = tokenTotals(next, range, [], since)
    assert.deepEqual(totals.total, { value: 15, live: 5, partial: false })
    assert.deepEqual(totals.cache, { read: 3, uncached: 3, unknown: 6 })
    assert.deepEqual(totals.settled?.total, { value: 10, partial: false })
    assert.deepEqual(totals.settled?.cache, { read: 3, uncached: 3, unknown: 2 })
    assert.deepEqual(totals.activity, activity)
  }
})

test('После начала нового месяца используются дневные записи текущего счётчика, включая только его кэш и категории', () => {
  const since = week.start
  const activity = { answers: { count: 3, chars: 450 } }
  const rows = tokenMeterSessions([chat('old', {
    createdAt: since - 1, tokenDays: { '2025-01-05': { input: 99, output: 22 } },
    tokenMeter: { since, tokensIn: 85, tokensOut: 14, tokenTrackingSince: since,
      tokenActivity: { ...activity, tools: { count: 4, chars: 300 } },
      tokenDays: { '2024-12-31': { input: 80, output: 12, activity: { tools: { count: 4, chars: 300 } } },
        '2025-01-05': { input: 5, output: 2, cacheInput: 5, cacheRead: 4, activity } } },
  })], since)
  const month = tokenTotals(rows, tokenRange('month', sunday), [], since)
  assert.deepEqual(month.total, { value: 7, partial: false })
  assert.deepEqual(month.activity, activity)
  assert.deepEqual(month.cache, { read: 4, uncached: 1, unknown: 0 })
  assert.equal(tokenTotals(rows, week, [], since).total.value, 99)
  assert.equal(tokenTotals(rows, tokenRange('day', sunday + 1), [], since).total.value, 0)
})

test('Пустой день и новая неделя не подменяются значением порога за всё время', () => {
  const rows = [chat('old', { createdAt: week.start - 1, tokenTrackingSince: week.start,
    tokenDays: { '2025-01-05': { input: 7, output: 1 } } })]
  for (const period of ['day', 'week'] as const) {
    assert.equal(tokenTotals(rows, tokenRange(period, sunday)).total.value, 8)
    assert.equal(tokenTotals(rows, tokenRange(period, sunday + 1)).total.value, null)
    assert.equal(tokenTotals(rows).total.value, 125)
  }
})

test('Локальные сутки, неделя на стыке года и переход на понедельник в полночь', () => {
  assert.equal(tokenRange('all', sunday), undefined)
  assert.equal(day.start, new Date(2025, 0, 5).getTime())
  assert.deepEqual(day.days, ['2025-01-05'])
  assert.equal(week.start, new Date(2024, 11, 30).getTime())
  assert.deepEqual(week.days, ['2024-12-30', '2024-12-31', '2025-01-01', '2025-01-02', '2025-01-03', '2025-01-04', '2025-01-05'])
  const monday = tokenRange('week', sunday + 1)!
  assert.deepEqual(monday.days, ['2025-01-06'])
  assert.equal(monday.start, sunday + 1)
  assert.deepEqual(tokenRange('week', new Date(2026, 2, 8, 23, 59).getTime())?.days.slice(-2), ['2026-03-07', '2026-03-08'])
})

test('С начала периода берутся накопленные счётчики, до него только дневные записи', () => {
  const earlier = chat('old', {
    createdAt: week.start - 1, tokenTrackingSince: week.start, lastActivityAt: sunday,
    tokenDays: {
      '2024-12-29': { input: 800, output: 100 }, '2024-12-30': { input: 14, output: 5 },
      '2025-01-05': { input: 10, output: 2 }, '2025-01-06': { input: 500, output: 100 },
    },
  })
  const today = chat('today', { createdAt: day.start, tokenDays: { '2025-01-05': { input: 20, output: 1 } } })
  const midweek = chat('midweek', { createdAt: week.start, tokenTrackingSince: week.start, tokenDays: { '2025-01-05': { input: 6, output: 1 } } })
  const rows = [earlier, today, midweek]
  const d = tokenTotals(rows, day)
  assert.deepEqual([d.input.value, d.output.value, d.total.value], [116, 28, 144])
  const w = tokenTotals(rows, week)
  assert.deepEqual([w.input.value, w.output.value, w.total.value], [224, 57, 281])
  assert.equal(w.total.partial, false)
  assert.equal(tokenTotals(rows).total.value, 375)
})

test('кэш входит во вход и не переносится на старые замеры и другие даты', () => {
  const old = chat('old', { createdAt: day.start - 1, tokenTrackingSince: day.start - 1, tokensIn: 500, tokensOut: 30,
    tokensCacheInput: 200, tokensCacheRead: 150,
    tokenDays: { '2025-01-05': { input: 125, output: 10, cacheInput: 100, cacheRead: 80 } } })
  const live = chat('live', { createdAt: day.start, status: 'running', tokensIn: 100, tokensOut: 10,
    liveTokenDays: { '2025-01-05': { input: 50, output: 5, cacheInput: 50, cacheRead: 10 } } })
  const current = tokenTotals([old, live], day)
  assert.equal(current.total.value, 300)
  assert.equal(current.total.live, 55)
  assert.deepEqual(current.cache, { read: 90, uncached: 60, unknown: 125 })
  assert.deepEqual(current.settled?.cache, { read: 80, uncached: 20, unknown: 125 })
  assert.equal(current.settled?.total.value, 245)
  assert.deepEqual(tokenTotals([old]).cache, { read: 150, uncached: 50, unknown: 300 })
  assert.equal(tokenTotals([chat('legacy')]).cache, undefined)
  assert.equal(tokenTotals([chat('bad', { tokensCacheInput: 100, tokensCacheRead: 101 })]).cache, undefined)
})

test('Недатированные остатки не попадают в период, тихий архив не снижает достоверность', () => {
  const legacy = chat('legacy', { createdAt: week.start - 1, lastActivityAt: sunday, tokenTrackingSince: day.start + 1 })
  const empty = tokenTotals([legacy], day)
  assert.equal(empty.total.value, null)
  assert.equal(empty.incompleteHistory, true)
  const idle = chat('idle', { archived: true, createdAt: week.start - 1, lastActivityAt: week.start - 1 })
  const tracked = chat('tracked', { ...legacy, tokenDays: { '2025-01-05': { input: 4, output: 3 } } })
  const partial = tokenTotals([tracked], day)
  assert.deepEqual(partial.total, { value: 7, partial: true })
  assert.equal(partial.incompleteHistory, true)
  const current = chat('current', { createdAt: day.start })
  const active = tokenTotals([idle, current, { ...legacy, tokenTrackingSince: week.start }], day)
  assert.deepEqual(active.total, { value: 125, partial: false })
  assert.ok(!active.incompleteHistory)
  assert.equal(tokenTotals([chat('unknown', { createdAt: NaN, lastActivityAt: sunday })], day).total.value, null)
})

test('Неделя сохраняет известную часть счётчика при пропусках в одном дне', () => {
  const usage = tokenTotals([chat('partial', { createdAt: week.start - 1, tokenTrackingSince: week.start,
    tokenDays: { '2024-12-31': { input: 15, output: 5 }, '2025-01-05': { input: 7, output: 0 } } })], week)
  assert.deepEqual(usage.input, { value: 22, partial: false })
  assert.deepEqual(usage.output, { value: 5, partial: true })
  assert.deepEqual(usage.total, { value: 27, partial: true })
  assert.ok(!usage.incompleteHistory)
})

test('Чат, команда с архивом и проекты пересчитываются без виртуальных копий', () => {
  const spaces = [{ id: 'one', name: 'Проект', path: '/repo' }, { id: 'two', name: 'Архив', path: '/repo/child' }] as Workspace[]
  const rows = [
    chat('leader', { createdAt: day.start }),
    chat('child', { parentId: 'leader', archived: true, cwd: '/repo/child', createdAt: week.start - 1, tokenTrackingSince: week.start,
      tokenDays: { '2024-12-30': { input: 300, output: 40 }, '2025-01-05': { input: 8, output: 1 } } }),
    chat('virtual', { parentId: 'child', virtual: true, createdAt: day.start }),
    chat('term', { kind: 'terminal', createdAt: day.start }),
  ]
  const today = tokenBreakdown(rows, 'virtual', null, spaces, {}, day)
  assert.deepEqual(today.team.map(s => s.id), ['leader', 'child'])
  assert.equal(tokenTotals(today.team, day).total.value, 134)
  assert.deepEqual(today.projects.map(p => [p.id, p.usage.total.value]), [['one', 125], ['two', 9]])
  const weekly = tokenBreakdown(rows, 'child', null, spaces, {}, week)
  assert.equal(weekly.project?.usage.total.value, 349)
  assert.equal(weekly.projects[0].id, 'two')
  assert.equal(tokenTotals(weekly.team, week).total.value, 474)
  assert.equal(tokenTotals(rows).total.value, 250)
})
