import test from 'node:test'
import assert from 'node:assert/strict'
import { chatLocation, chatPlaces, containingWorktree, externalWorktree, duplicateChatLabels, newChatDirectory, newChatPlace, projectLabels, worktreeAbbreviations, worktreeDetails, worktreeHead, worktreeGroups } from './workContext.ts'
import { DEFAULT_PREFS, worktreeFilterReason } from './sidebarPrefs.ts'

test('одноимённые проекты получают отличимый путь, псевдонимы и общая папка сохраняются', () => {
  const a = { id: 'a', name: 'Сервис', path: 'D:\\Север\\src\\Сервис', isGit: true }
  const b = { ...a, id: 'b', path: 'D:/Юг/src/Сервис/' }
  const root = { id: 'r', name: 'projects', path: 'D:/projects', kind: 'root', isGit: false }
  const names = projectLabels([a, b, root], {})
  assert.equal(names.get('a'), 'Сервис · Север/src')
  assert.equal(names.get('b'), 'Сервис · Юг/src')
  assert.equal(names.get('r'), 'Общая папка')
  assert.deepEqual([...projectLabels([a, b], { a: 'Платежи' }).values()], ['Платежи', 'Сервис'])
  assert.equal(new Set(projectLabels([a, b], { a: 'API', b: 'API' }).values()).size, 2)
})

test('при переходе важны фактические дерево и ветка, в том числе при расхождении с записью чата', () => {
  const a = { id: 'a', name: 'Сервис', path: 'D:/Север/Сервис', isGit: true }
  const b = { ...a, id: 'b', path: 'D:/Юг/Сервис' }
  const tree = { path: 'D:/trees/review', branch: 'review-new', main: false, head: 'abcd12345' }
  const old = { workspaceId: 'b', cwd: 'd:/TREES/review/src', branch: 'review' }
  const labels = projectLabels([a, b], {})
  const resolve = chatPlaces([a, b], { a: [tree] }, labels)
  assert.equal(resolve(old).root, tree.path)
  assert.equal(resolve(old).name, 'Сервис · Север')
  assert.equal(resolve(old).branch, 'review-new')
  assert.equal(resolve({ ...old, cwd: a.path }).workspace.id, a.id)
  assert.equal(resolve({ ...old, cwd: b.path, worktreePath: tree.path }).workspace.id, a.id)
  assert.equal(resolve({ ...old, cwd: 'D:/other' }).branch, 'review')
  assert.equal(chatPlaces([a, b], { a: [{ ...tree, branch: null }] }, labels)(old).branch, 'HEAD abcd123')
  assert.equal(newChatPlace(tree.path, a, tree, null).branch, 'Detached HEAD')
})

test('номер встроенного помощника зависит только от одноимённых соседей в этом чате', () => {
  const first = { id: 'a~left', cwd: '/repo', kind: 'chat', virtual: true, parentId: 'a', title: 'Сверка', createdAt: 1 }
  const second = { ...first, id: 'a~right', createdAt: 2 }
  const other = { ...first, id: 'b~left', parentId: 'b' }
  const group = [second, other, { ...first, virtual: false, id: 'worker' }, first]
  assert.deepEqual([...duplicateChatLabels(group)], [['a~left', 'Сверка №1'], ['a~right', 'Сверка №2']])
  assert.deepEqual(duplicateChatLabels(group), duplicateChatLabels(group.toReversed()))
})

test('два чата в одной копии различимы, соседняя ветка и архив не сдвигают номера', () => {
  const first = { id: 'a', cwd: 'D:/repo', kind: 'chat', parentId: null, title: 'Сверка', createdAt: 1 }
  const second = { ...first, id: 'b', cwd: 'D:/repo/src', worktreePath: 'd:\\REPO', createdAt: 2 }
  const other = { ...first, id: 'c', cwd: 'D:/other' }
  const archived = { ...first, id: 'archived', archived: true }
  assert.deepEqual([...duplicateChatLabels([second, other, archived, first])], [['a', 'Сверка №1'], ['b', 'Сверка №2']])
})

test('новый чат следует за открытой папкой, общие экраны и просмотр вставки используют общую папку', () => {
  const root = { id: 'root', name: 'projects', path: 'D:/Проекты', kind: 'root', isGit: false }
  const clipboard = 'D:/temp/attachments/clipboard/12345678-1234-1234-1234-123456789abc'
  assert.equal(newChatDirectory('D:/Проекты/Платежи', root), 'D:/Проекты/Платежи')
  assert.equal(newChatDirectory('E:/Рабочая копия', root), 'E:/Рабочая копия')
  assert.equal(newChatDirectory(null, root), root.path)
  assert.equal(newChatDirectory(clipboard, root), root.path)
  assert.equal(newChatDirectory(null), null)
  assert.equal(newChatDirectory('/opt/service'), '/opt/service')
  assert.deepEqual(newChatPlace('d:\\проекты\\', root), { name: 'Общая папка', branch: '', shared: true })
  assert.equal(newChatPlace('D:/Проекты/Не зарегистрирован', root).name, 'Не зарегистрирован')
})

test('подпись нового чата учитывает псевдоним проекта, актуальную ветку и отделённый HEAD', () => {
  const repo = { id: 'repo', name: 'Сервис', path: 'D:/Проекты/Сервис', isGit: true }
  const linked = { path: 'E:/Копии/T-1', main: false, branch: 'feature/T-1', head: '123456789' }
  assert.deepEqual(newChatPlace(linked.path, repo, linked, undefined, 'Платежи'),
    { name: 'Платежи', branch: 'feature/T-1', shared: false })
  assert.equal(newChatPlace(linked.path, repo, linked, 'fix/T-1').branch, 'fix/T-1')
  assert.equal(newChatPlace(linked.path, repo, { ...linked, branch: null, detached: true }).branch, 'HEAD 1234567')
  assert.deepEqual(newChatPlace(repo.path, repo, undefined, 'develop'), { name: 'Сервис', branch: 'develop', shared: false })
})

test('worktree lookup keeps the nearest root and sees edits to the same list', () => {
  const roots = ['D:/Repo/', 'd:/repo', 'D:/Repo/app', '/', '/Case']
  assert.equal(containingWorktree('d:\\REPO\\App\\src', roots), roots[2])
  assert.equal(containingWorktree('D:/repo/apple', roots), roots[0])
  assert.equal(containingWorktree('D:/repo2', roots), null)
  assert.equal(containingWorktree('/case/sub', roots), '/')
  roots[2] = 'D:/other'
  assert.equal(containingWorktree('D:/repo/app', roots), roots[0])
  roots.push('D:/repo/app')
  assert.equal(containingWorktree('D:/repo/app', roots), roots.at(-1))
  roots.length = 0
  assert.equal(containingWorktree('D:/repo/app', roots), null)
})

test('деревья группируются по записанному источнику, а база сравнения не выдаётся за происхождение', () => {
  const sha = 'a1234567' + '1'.repeat(32)
  const branch = (value: string, from?: string, comparisonBase?: string) => ({
    wt: { path: '/repo-' + value, branch: value, main: false, head: sha, comparisonBase,
      meta: from ? { createdFrom: { ref: from, commit: sha } } : undefined },
  })
  const a = branch('feature/a', 'refs/heads/develop', 'main')
  const b = branch('feature/b', 'refs/heads/release/next', 'develop')
  const c = branch('feature/c', 'refs/heads/develop')
  const d = branch('feature/d', 'refs/heads/feature/d', 'develop')
  const remote = branch('work/y', 'refs/remotes/origin/develop')
  const detached = branch('work/z', 'HEAD')
  const run = worktreeGroups([a, b, c, d, remote, detached])
  assert.deepEqual(run.map(g => [g.label, g.rows.map(r => r.wt.branch)]), [
    ['Деревья от develop', ['feature/a', 'feature/c']],
    ['Деревья от release/next', ['feature/b']],
    ['От коммита a123456', ['feature/d', 'work/z']],
    ['Деревья от origin/develop', ['work/y']],
  ])
  assert.equal(worktreeGroups([a, c])[0].label, 'Деревья от develop')
  assert.equal(worktreeGroups([branch('topic', 'refs/heads/' + sha)])[0].label, 'Деревья от ' + sha)
  assert.equal(worktreeGroups([branch('external')])[0].label, 'Сейчас на a123456')
  assert.deepEqual(worktreeGroups([a, branch('external', undefined, 'develop')]).map(g => g.label),
    ['Деревья от develop', 'Сейчас на a123456'])
})

const commit = 'abcdef01' + '1'.repeat(32)
const head = 'abcdef02' + '2'.repeat(32)
const tree = { path: '/checkout', branch: 'feature', main: false, head, comparisonBase: 'trunk' }

test('unknown origins share the full current HEAD across ownership and comparison bases', () => {
  const rows = [
    { wt: { ...tree, target: 'develop' } },
    { wt: { ...tree, path: '/agent', branch: null, comparisonBase: 'develop', meta: { createdBy: 'agent' as const } } },
    { wt: { ...tree, path: '/collision', head: commit } },
    { wt: { ...tree, path: '/no-head', head: '' } },
    { wt: { ...tree, path: '/unavailable', available: false } },
    { wt: { ...tree, path: '/confirmed', meta: { createdFrom: { ref: '', commit: head } } } },
  ]
  assert.deepEqual(worktreeGroups(rows).map(g => [g.base, g.label, g.rows.length]), [
    ['head:' + head, 'Сейчас на abcdef02', 2],
    ['head:' + commit, 'Сейчас на abcdef01', 1],
    ['', 'Происхождение неизвестно', 1],
    ['unavailable', 'Недоступные деревья', 1],
    ['commit:' + head, 'От коммита abcdef02', 1],
  ])
  assert.ok(worktreeDetails(rows[0].wt).details.includes('Происхождение неизвестно'))
  assert.ok(worktreeDetails(rows[0].wt).details.includes('Внешнее дерево'))
})

test('recorded origins survive missing, symbolic, own-branch and SHA refs', () => {
  for (const ref of [undefined, '', 'HEAD', 'refs/heads/feature', commit, commit.slice(0, 8), 'trunk~2']) {
    const meta = { createdFrom: { ref, commit }, createdBy: 'user' as const }
    const details = worktreeDetails({ ...tree, meta })
    assert.equal(details.summary, 'От abcdef01')
    assert.equal(details.base, 'commit:' + commit)
    assert.deepEqual(details.details, ['feature', 'Создано от ' + commit, 'Текущий HEAD · ' + head, 'База сравнения · trunk'])
  }
  const details = worktreeDetails({ ...tree, meta: { createdFrom: { ref: 'refs/heads/trunk', commit } } })
  assert.equal(details.label, 'Деревья от trunk')
  assert.ok(details.details.includes('Создано от trunk · ' + commit))
})

test('prefix collisions do not merge origin groups', () => {
  const make = (commit: string) => ({ wt: { ...tree, meta: { createdFrom: { ref: '', commit } } } })
  const a = make(commit)
  const b = make(head)
  const groups = worktreeGroups([a, b, a])
  assert.deepEqual(groups.map(g => [g.label, g.rows.length]), [['От коммита abcdef01', 2], ['От коммита abcdef02', 1]])
  const known = worktreeAbbreviations([a.wt, { ...tree, head: 'abcdef013' + '3'.repeat(31) }])
  assert.equal(worktreeDetails(a.wt, known).summary, 'От abcdef011')
  assert.equal(worktreeDetails(make(commit.slice(0, 7)).wt).base, 'head:' + head)
})

test('external, detached, unavailable and unborn worktrees describe their own state', () => {
  const external = worktreeDetails(tree)
  assert.equal(external.head, 'HEAD abcdef0')
  assert.deepEqual(external.details, ['feature', 'Происхождение неизвестно', 'Текущий HEAD · ' + head, 'Внешнее дерево', 'База сравнения · trunk'])
  const detached = { ...tree, branch: null, detached: true, meta: { createdFrom: { ref: 'HEAD', commit } } }
  assert.equal(worktreeDetails(detached).head, 'HEAD abcdef02')
  assert.ok(worktreeDetails(detached).details.includes('HEAD отсоединён'))
  for (const state of [{ available: false }, { orphan: true }]) {
    const details = worktreeDetails({ ...detached, ...state })
    assert.deepEqual(details.details, ['Недоступно'])
    assert.equal(details.summary, '')
  }
  const unborn = worktreeDetails({ ...tree, head: '0'.repeat(40) })
  assert.equal(unborn.summary, 'Происхождение неизвестно')
  assert.ok(unborn.details.includes('Нет коммитов'))
})

test('grouped rows omit only the facts already shown in their group title', () => {
  const detached = { ...tree, branch: null }
  const grouped = (wt: Parameters<typeof worktreeDetails>[0]) => worktreeDetails(wt, undefined, true)
  assert.equal(grouped(detached).head, '')
  assert.equal(grouped({ ...detached, meta: { createdFrom: { ref: '', commit: head } } }).head, '')
  const distinct = grouped({ ...detached, meta: { createdFrom: { ref: '', commit } } })
  assert.equal(distinct.summary, '')
  assert.equal(distinct.head, 'HEAD abcdef02')
  assert.equal(grouped({ ...detached, meta: { createdFrom: { ref: 'refs/heads/trunk', commit: head } } }).head, 'HEAD abcdef0')
})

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
