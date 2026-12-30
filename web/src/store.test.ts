import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Message, Session } from './types.ts'
import type { Job } from './store.ts'

const saved = new Map<string, string>()
const perTab = new Map<string, string>()
const storage = (entries: Map<string, string>) => ({
  getItem: (key: string) => entries.get(key) ?? null,
  setItem: (key: string, value: string) => entries.set(key, value),
  removeItem: (key: string) => entries.delete(key),
})
Object.defineProperty(globalThis, 'localStorage', { value: storage(saved), configurable: true })
Object.defineProperty(globalThis, 'sessionStorage', { value: storage(perTab), configurable: true })
Object.assign(globalThis, { window: {}, document: { documentElement: { dataset: {} } } })

const root = 'D:/Repo'
const sibling = 'D:/Repo-worktrees/Review'
const chat = { id: 'chat', cwd: root + '/src', worktreePath: root } as Session
const terminal = { id: 'term', cwd: root + '/tools', worktreePath: root, kind: 'terminal' } as Session
const file = (cwd: string, path = 'README.md') => ({ kind: 'file' as const, cwd, path })
let bootId = 0

async function boot() {
  const url = new URL('./store.ts', import.meta.url)
  url.search = String(++bootId)
  return import(url.href) as Promise<typeof import('./store.ts')>
}

test('a late queue response cannot erase newer mail, resurrect a session or change its next turn', async () => {
  const store = await boot()
  const message = { id: 'old', text: 'first', at: 1, from: 'user' }
  const original = { ...chat, queue: [message], queued: 1, turnCount: 1, lastActivityAt: 1 }
  const cancelled = { ...original, queue: [], queued: 0 }
  const newer = { ...original, queue: [{ ...message, id: 'other' }] }
  const laterTurn = { ...original, turnCount: 2 }
  assert.deepEqual(store.upsertSession([original], cancelled, original), [cancelled])
  assert.deepEqual(store.upsertSession([newer], cancelled, original), [newer])
  assert.deepEqual(store.upsertSession([laterTurn], cancelled, original), [laterTurn])
  assert.deepEqual(store.upsertSession([], cancelled, original), [])
})

test('a late PATCH cannot undo a hide or close a manually reopened worker a second time', async t => {
  saved.clear()
  perTab.clear()
  t.after(() => { saved.clear(); perTab.clear() })
  const store = await boot()
  const worker = { ...chat, id: 'worker', kind: 'chat', parentId: chat.id, role: 'worker', status: 'done',
    workerKeepOpen: false, workerClosesAt: 123, lastActivityAt: 10, queue: [] } as Session
  const hidden = { ...worker, workerAutoClosed: true, sidebarHidden: true, workerClosesAt: undefined }
  store.setState({ sessions: [chat, worker] })
  store.openSession(chat.id)
  store.openSession(worker.id)
  const pending = store.updateExistingSession(worker.id, async () => ({ ...worker, dismissedAt: 120 }))
  const closed = store.receiveSession(worker, hidden)
  store.setState({ sessions: [chat, closed] })
  store.openSession(worker.id)
  await pending
  const after = store.getState().sessions
  store.receiveSession(after[1], { ...hidden })
  assert.equal(store.activeTabOfView(store.getState()), 's:worker')
  assert.equal(after[1], closed)
})

test('a delayed keep response respects cancellation, deletion and fresh requests on the same turn', async () => {
  const store = await boot()
  const before = { ...chat, turnCount: 1, lastActivityAt: 1, queue: [{ id: 'q', from: 'user', text: 'first', at: 1 }] }
  const kept = { ...before, workerKeepOpen: true }
  const cancelled = { ...kept, queue: [] }
  store.setState({ sessions: [before] })
  const pending = store.updateExistingSession(before.id, async () => kept)
  store.setState({ sessions: [cancelled] })
  await pending
  assert.equal(store.getState().sessions[0], cancelled)
  const other = { ...chat, id: 'other' }
  const renamed = { ...cancelled, title: 'renamed' }
  const fresh = store.updateExistingSession(before.id, async () => renamed)
  store.setState({ sessions: [cancelled, other] })
  await fresh
  assert.equal(store.getState().sessions[0], renamed)
  const deleted = store.updateExistingSession(before.id, async () => kept)
  store.setState({ sessions: [] })
  await deleted
  assert.deepEqual(store.getState().sessions, [])
  await store.updateExistingSession(before.id, async () => assert.fail('already deleted'))
  assert.equal(store.upsertSession([], before)[0], before)
  const archived = { ...cancelled, archived: true }
  const restored = { ...archived, archived: false }
  assert.equal(store.upsertSession([cancelled], archived, cancelled)[0], archived)
  assert.equal(store.upsertSession([archived], restored, archived)[0], restored)
})

test('chats and terminals use the worktree root and keep their launch cwd', async () => {
  const store = await boot()
  store.setState({ sessions: [chat, terminal] })
  store.openTab(file(root))
  store.openSession(chat.id)
  store.openSession(terminal.id)
  store.openTab(file(sibling))
  store.openWorktree('d:\\repo\\')
  const s = store.getState()
  assert.deepEqual(s.wt[store.wtKey(root)].tabs.map(store.tabKey), ['f:README.md', 's:chat', 's:term'])
  assert.equal(s.wt[store.wtKey(root)].active, 's:term')
  assert.equal(s.sessions[0].cwd, root + '/src')
  assert.equal(s.wt[store.wtKey(sibling)].active, 'f:README.md')
  assert.notEqual(store.wtKey('/tmp/Repo'), store.wtKey('/tmp/repo'))
})

test('right panel manual choices survive worker events, navigation and reload', async () => {
  saved.clear()
  perTab.clear()
  const store = await boot()
  const lead = { ...chat, kind: 'chat' as const }
  const worker = { ...lead, id: 'worker', parentId: lead.id }
  store.setState({ sessions: [lead] })
  store.openSession(lead.id)
  store.selectPanelTab('files')
  store.setState({ sessions: [lead, worker] })
  assert.equal(store.panelOverviewDefault(store.getState()), true)
  assert.equal(store.panelPreference(store.getState()), 'files')
  store.openSession(worker.id)
  assert.equal(store.panelPreference(store.getState()), undefined)
  store.showPanel('overview')
  store.openWorktreeOverview(root)
  store.selectPanelTab('history')
  store.openSession(lead.id)

  const reloaded = await boot()
  reloaded.setState({ sessions: [lead, worker] })
  assert.equal(reloaded.panelPreference(reloaded.getState()), 'files')
  reloaded.openSession(worker.id)
  assert.equal(reloaded.panelPreference(reloaded.getState()), 'overview')
  reloaded.openWorktreeOverview(root)
  assert.equal(reloaded.panelPreference(reloaded.getState()), 'history')
})

test('opening a worker dismisses the overlay and closing a paste preview restores the source', async () => {
  saved.clear()
  perTab.clear()
  const store = await boot()
  const folder = 'D:/data/runs/s_home_1/attachments/clipboard/00000000-0000-4000-8000-000000000001'
  const paste = file(folder, 'Вставленный текст.txt')
  store.openScreen('home')
  store.openTab(paste)
  store.closeTab(folder, store.tabKey(paste))
  assert.equal(store.getState().view.kind, 'screen')
  store.setState({ sessions: [chat], panelOverlay: true })
  store.openSession(chat.id, false)
  assert.equal(store.getState().panelOverlay, true)
  store.openSession(chat.id)
  assert.equal(store.getState().panelOverlay, false)
  store.openTab(paste)
  store.closeTab(folder, store.tabKey(paste))
  assert.equal(store.activeTabOfView(store.getState()), 's:chat')
})

test('tab reordering keeps the selected file and closing it allows reopening', async () => {
  saved.clear()
  perTab.clear()
  const store = await boot()
  store.openTab(file(root, 'first.md'))
  store.openTab(file(root, 'second.md'))
  store.moveTab(root, 'f:second.md', 'f:first.md')
  const key = store.wtKey(root)
  assert.deepEqual(store.getState().wt[key].tabs.map(store.tabKey), ['f:second.md', 'f:first.md'])
  assert.equal(store.getState().wt[key].active, 'f:second.md')
  store.closeTab(root, 'f:second.md')
  assert.equal(store.getState().wt[key].active, 'f:first.md')
  store.reopenClosedTab(root)
  assert.equal(store.getState().wt[key].active, 'f:second.md')
})

test('Back restores the worktree overview and Forward survives reload', async () => {
  saved.clear()
  perTab.clear()
  const store = await boot()
  store.openWorktree(root)
  store.openTab(file(root))
  store.openTab(file(sibling))
  const reloaded = await boot()
  reloaded.navigate('back')
  assert.deepEqual(reloaded.getState().view, { kind: 'wt', cwd: root })
  reloaded.navigate('back')
  assert.equal(reloaded.getState().view.kind === 'wt' && reloaded.getState().view.overview, true)
  reloaded.navigate('forward')
  assert.equal(reloaded.getState().view.kind === 'wt' && !!reloaded.getState().view.overview, false)
  reloaded.closeTab(root, 'f:README.md')
  assert.equal(reloaded.canNavigate(reloaded.getState(), 'forward'), true)
  reloaded.navigate('forward')
  assert.deepEqual(reloaded.getState().view, { kind: 'wt', cwd: sibling })
  assert.equal(reloaded.canNavigate(reloaded.getState(), 'forward'), false)
})

test('reload restores this window after another window changes the shared workspace and theme', async () => {
  saved.clear()
  perTab.clear()
  const first = await boot()
  first.openTab(file(root))
  first.openScreen('settings')
  first.setState({ settingsCategory: 'Агенты' })
  const firstStorage = new Map(perTab)

  perTab.clear()
  const second = await boot()
  second.openTab(file(sibling, 'SECOND.md'))
  second.setState({ theme: 'light' })
  first.setState({ panel: false }) // another window's navigation or layout must not overwrite the shared theme

  perTab.clear()
  for (const [key, value] of firstStorage) perTab.set(key, value)
  const restored = await boot()
  assert.equal(restored.getState().view.kind === 'screen' && restored.getState().view.screen, 'settings')
  assert.equal(restored.getState().settingsCategory, 'Агенты')
  assert.equal(restored.getState().scheme, 'light')
  restored.leaveSettings()
  assert.deepEqual(restored.getState().view, { kind: 'wt', cwd: root })
  assert.equal(restored.getState().wt[restored.wtKey(root)].active, 'f:README.md')
  assert.equal(restored.getState().wt[restored.wtKey(sibling)], undefined)
})

test('a project and its tool page survive F5 only in the window that opened them', async () => {
  saved.clear()
  perTab.clear()
  const first = await boot()
  first.openScreen('settings')
  first.setState({ settingsCategory: 'Проекты', settingsProject: { id: 'w_one' } })
  assert.deepEqual((await boot()).getState().settingsProject, { id: 'w_one' })
  first.setState({ settingsProject: { id: 'w_two' } })
  assert.deepEqual((await boot()).getState().settingsProject, { id: 'w_two' })
  first.setState({ settingsCategory: 'MCP', settingsProject: { id: 'w_two', tool: 'hooks' } })
  assert.deepEqual((await boot()).getState().settingsProject, { id: 'w_two', tool: 'hooks' })
  first.setState({ settingsProject: undefined })
  assert.equal((await boot()).getState().settingsProject, undefined)
  first.setState({ settingsCategory: 'Проекты', settingsProject: { id: 'w_one' } })
  perTab.clear()
  assert.equal((await boot()).getState().settingsProject, undefined)
})

test('windows opened before typing preserve other chats on disk, including edits and removals', async t => {
  saved.clear()
  perTab.clear()
  t.after(() => { saved.clear(); perTab.clear() })
  const first = await boot()
  const second = await boot()
  first.setDraft('x', 'План')
  second.setDraft('y', 'Вопрос')
  assert.deepEqual((await boot()).getState().drafts, { x: 'План', y: 'Вопрос' })
  const stale = await boot()
  first.setDraft('x', 'Новый план')
  stale.setDraft('y', 'Уточнение')
  assert.deepEqual((await boot()).getState().drafts, { x: 'Новый план', y: 'Уточнение' })
  first.setDraft('x', '')
  stale.setDraft('y', 'Продолжение')
  stale.setState({ panel: false })
  assert.deepEqual((await boot()).getState().drafts, { y: 'Продолжение' })
  assert.equal(stale.getState().drafts.x, 'План', 'the other window keeps its own editor')
})

test('a session removal and a batch of edits touch only changed IDs in an older profile', async t => {
  saved.clear()
  perTab.clear()
  t.after(() => { saved.clear(); perTab.clear() })
  saved.set('harness.ui.v2', JSON.stringify({ drafts: { x: 'A', y: 'B', z: 'C' }, other: 'keep' }))
  const first = await boot()
  const second = await boot()
  first.setDraft('y', 'B2')
  second.setState({ drafts: { y: 'B', z: 'C2', w: 'D' } })
  const disk = JSON.parse(saved.get('harness.ui.v2')!)
  assert.deepEqual(disk.drafts, { y: 'B2', z: 'C2', w: 'D' })
  assert.equal(disk.other, 'keep')
  saved.set('harness.ui.v2', JSON.stringify({ theme: 'dark' }))
  second.setState({ sidebar: false })
  assert.deepEqual((await boot()).getState().drafts, {})
})

test('quota failure survives reload and retries only pending edits against the latest storage', async t => {
  saved.clear()
  perTab.clear()
  const write = localStorage.setItem
  t.after(() => { localStorage.setItem = write; saved.clear(); perTab.clear() })
  saved.set('harness.ui.v2', JSON.stringify({ drafts: { drop: 'Удалить', peer: 'Сосед' } }))
  const first = await boot()
  localStorage.setItem = () => { throw new DOMException('Full', 'QuotaExceededError') }
  first.setDraft('mine', 'Черновик')
  first.setDraft('mine', 'Черновик 2')
  first.setDraft('drop', '')
  assert.deepEqual(first.getState().drafts, { peer: 'Сосед', mine: 'Черновик 2' })
  const reload = await boot()
  assert.deepEqual(reload.getState().drafts, first.getState().drafts)
  saved.set('harness.ui.v2', JSON.stringify({ drafts: { drop: 'Удалить', peer: 'Ещё', extra: 'Другой' } }))
  localStorage.setItem = write
  reload.setState({ panel: false })
  const expected = { mine: 'Черновик 2', peer: 'Ещё', extra: 'Другой' }
  assert.deepEqual(JSON.parse(saved.get('harness.ui.v2')!).drafts, expected)
  assert.deepEqual((await boot()).getState().drafts, expected)
})

test('failed edits cannot resurrect a cleared draft or delete a newer one when storage recovers', async t => {
  saved.clear()
  perTab.clear()
  const write = localStorage.setItem
  t.after(() => { localStorage.setItem = write; saved.clear(); perTab.clear() })
  saved.set('harness.ui.v2', JSON.stringify({ drafts: { x: 'A', y: 'B' } }))
  const stale = await boot()
  localStorage.setItem = () => { throw new DOMException('Full', 'QuotaExceededError') }
  stale.setDraft('x', 'A2')
  stale.setDraft('y', '')
  saved.set('harness.ui.v2', JSON.stringify({ drafts: { y: 'B2' } }))
  localStorage.setItem = write
  stale.setDraft('z', 'C')
  assert.deepEqual((await boot()).getState().drafts, { y: 'B2', z: 'C' })
})

test('a late send clears only the submitted version, including the IDs behind identical paste labels', async t => {
  saved.clear()
  perTab.clear()
  t.after(() => { saved.clear(); perTab.clear() })
  const text = '[Вставленный текст №1]'
  const shared = (x: string, id: string) => JSON.stringify({ drafts: { x, paste: text },
    draftContents: { paste: { reply: null, files: [], pasteIds: { 1: id } } } })
  saved.set('harness.ui.v2', shared('Первая версия', 'first'))
  const stale = await boot()
  saved.set('harness.ui.v2', shared('Другая версия', 'second'))
  stale.setDraft('x', '')
  stale.setDraft('paste', '')
  const disk = JSON.parse(saved.get('harness.ui.v2')!)
  assert.deepEqual(disk.drafts, { x: 'Другая версия', paste: text })
  assert.equal(disk.draftContents.paste.pasteIds[1], 'second')
})

test('a transient read failure never replaces preferences with a partial snapshot and reload commits the pending edit', async t => {
  saved.clear()
  perTab.clear()
  const read = localStorage.getItem
  t.after(() => { localStorage.getItem = read; saved.clear(); perTab.clear() })
  const original = JSON.stringify({ drafts: { x: 'Другой чат' }, extra: 'keep' })
  saved.set('harness.ui.v2', original)
  const first = await boot()
  localStorage.getItem = () => { throw new DOMException('Unavailable', 'SecurityError') }
  first.setDraft('y', 'Новый текст')
  assert.equal(saved.get('harness.ui.v2'), original)
  localStorage.getItem = read
  await boot()
  assert.deepEqual(JSON.parse(saved.get('harness.ui.v2')!), { drafts: { x: 'Другой чат', y: 'Новый текст' },
    draftContents: { y: { reply: null, files: [], pasteIds: {} } }, extra: 'keep' })
  assert.equal(perTab.has('harness.ui.unsaved-drafts'), false)
})

test('ordinary reload pairs the text with this editor’s reply even after another window selects another quote', async t => {
  saved.clear()
  perTab.clear()
  t.after(() => { saved.clear(); perTab.clear() })
  const first = await boot()
  const second = await boot()
  const reply = { id: 'm1', text: 'FIRST', author: 'user' as const, turn: 1 }
  const other = { ...reply, id: 'm2', text: 'SECOND' }
  first.getDraftContents('x')
  second.getDraftContents('x')
  first.setDraftReply('x', reply)
  first.setDraft('x', 'DRAFT FOR FIRST')
  second.setDraftReply('x', other)
  assert.deepEqual(second.getDraftContents('x').reply, other)
  const reload = await boot()
  assert.equal(reload.getState().drafts.x, 'DRAFT FOR FIRST')
  assert.deepEqual(reload.getDraftContents('x').reply, reply)
  reload.setDraftReply('x', null)
  assert.equal((await boot()).getDraftContents('x').reply, null)
})

test('the last text edit preserves its files even when another draft uses the same numbered placeholder', async t => {
  saved.clear()
  perTab.clear()
  t.after(() => { saved.clear(); perTab.clear() })
  const first = await boot()
  const second = await boot()
  const file = (name: string) => ({ name, path: 'attachments/' + name, image: false })
  const alpha = [file('alpha.txt')]
  const beta = [file('beta.txt')]
  const text = '[Файл №1]'
  first.getDraftContents('x')
  second.getDraftContents('x')
  first.setDraft('x', text, alpha)
  second.setDraft('x', text, beta)
  first.setDraft('x', text + ' READ ALPHA')
  second.setDraft('x', '', [])
  const reload = await boot()
  assert.equal(reload.getState().drafts.x, text + ' READ ALPHA')
  assert.deepEqual(reload.getDraftContents('x').files, alpha)
  assert.deepEqual(second.getDraftContents('x').files, [])
  // An old client can still update only the separate file list.
  saved.set('harness.draft.chat-attachments:x', JSON.stringify(beta))
  const mixed = await boot()
  assert.equal(mixed.getDraftContents('x').detached, true)
  assert.deepEqual(mixed.getDraftContents('x').files, [])
})

test('an old client changing only the quote invalidates the association even with unchanged text', async t => {
  saved.clear()
  perTab.clear()
  t.after(() => { saved.clear(); perTab.clear() })
  const first = await boot()
  const reply = { id: 'm1', text: 'FIRST', author: 'user' as const, turn: 1 }
  first.setDraft('x', 'Одинаковый текст', [], reply)
  saved.set('harness.draft.reply:x', JSON.stringify({ ...reply, id: 'm2', text: 'SECOND' }))
  const mixed = await boot()
  assert.equal(mixed.getDraftContents('x').detached, true)
  assert.equal(mixed.getDraftContents('x').reply, null)
  assert.equal(mixed.getState().drafts.x, 'Одинаковый текст')
})

test('a legacy draft keeps its reply and attachment during quota recovery and after migration', async t => {
  saved.clear()
  perTab.clear()
  const write = localStorage.setItem
  t.after(() => { localStorage.setItem = write; saved.clear(); perTab.clear() })
  const reply = { id: 'm1', text: 'FIRST', author: 'user', turn: 1 }
  const files = [{ name: 'a.txt', path: 'attachments/a.txt', image: false }]
  saved.set('harness.ui.v2', JSON.stringify({ drafts: { x: '[Файл №1]' } }))
  saved.set('harness.draft.reply:x', JSON.stringify(reply))
  saved.set('harness.draft.chat-attachments:x', JSON.stringify(files))
  const first = await boot()
  localStorage.setItem = () => { throw new DOMException('Full', 'QuotaExceededError') }
  first.setDraft('x', '[Файл №1] Проверь')
  saved.delete('harness.draft.reply:x')
  saved.delete('harness.draft.chat-attachments:x')
  localStorage.setItem = write
  const reload = await boot()
  assert.equal(reload.getState().drafts.x, '[Файл №1] Проверь')
  const expected = { files, reply, pasteIds: {}, sourceText: '[Файл №1] Проверь' }
  assert.deepEqual(reload.getDraftContents('x'), expected)
  assert.deepEqual((await boot()).getDraftContents('x'), expected)
})

test('opening a chat late never imports files or a quote saved by another window without its text', async t => {
  saved.clear()
  perTab.clear()
  t.after(() => { saved.clear(); perTab.clear() })
  const first = await boot()
  const second = await boot()
  first.setDraft('x', 'READ ALPHA', [{ name: 'alpha.txt', path: 'alpha.txt', image: false }],
    { id: 'm1', text: 'FIRST', author: 'user', turn: 1 })
  assert.deepEqual(second.getDraftContents('x'), { files: [], reply: null, pasteIds: {} })
  saved.set('harness.draft.reply:old', JSON.stringify({ id: 'm2', text: 'old', author: 'user', turn: 1 }))
  assert.equal(second.getDraftContents('old').reply?.id, 'm2')
  second.setDraftReply('old', null)
  assert.equal((await boot()).getDraftContents('old').reply, null)
})

test('a 0.1.114 text change invalidates a newer file and quote snapshot until the draft is reviewed', async t => {
  saved.clear()
  perTab.clear()
  t.after(() => { saved.clear(); perTab.clear() })
  const first = await boot()
  const alpha = { name: 'alpha.txt', path: 'alpha.txt', image: false }
  const beta = { name: 'beta.txt', path: 'beta.txt', image: false }
  first.setDraft('x', 'ALPHA [Файл №1]', [alpha], { id: 'm1', text: 'FIRST', author: 'user', turn: 1 })
  const disk = JSON.parse(saved.get('harness.ui.v2')!)
  disk.drafts.x = 'BETA [Файл №1]'
  saved.set('harness.ui.v2', JSON.stringify(disk))
  saved.set('harness.draft.chat-attachments:x', JSON.stringify([beta]))
  const reload = await boot()
  assert.equal(reload.getState().drafts.x, disk.drafts.x)
  assert.deepEqual(reload.getDraftContents('x'), { files: [], reply: null, pasteIds: {}, detached: true })
  reload.setDraft('x', 'BETA «Файл №1»')
  const reviewed = await boot()
  assert.equal(reviewed.getDraftContents('x').detached, undefined)
  assert.deepEqual(reviewed.getDraftContents('x').files, [])
  assert.equal(reviewed.getDraftContents('x').reply, null)
})

test('older saved buckets merge aliases, restore the active tab and reconcile deleted and moved chats', async () => {
  saved.clear()
  perTab.clear()
  saved.set('harness.ui.v2', JSON.stringify({
    view: { kind: 'wt', cwd: root + '/src' }, drafts: { chat: 'draft' },
    wt: {
      'D:\\Repo': { cwd: root, tabs: [file(root), null], active: 'f:missing' },
      'd:/repo/': { cwd: 'd:/repo/', tabs: [file(root), file(root, 'other.md')], active: 'f:other.md' },
      'd:/repo/src': { cwd: root + '/src', tabs: [{ kind: 'session', id: 'deleted' }, { kind: 'session', id: chat.id }], active: 's:chat' },
    },
  }))
  const store = await boot()
  store.setState((s) => ({ sessions: [chat], loaded: true, ...store.reconcileTabs(s, [chat]) }))
  const s = store.getState()
  assert.deepEqual(s.view, { kind: 'wt', cwd: root })
  assert.deepEqual(s.wt[store.wtKey(root)].tabs.map(store.tabKey), ['f:README.md', 'f:other.md', 's:chat'])
  assert.equal(s.wt[store.wtKey(root)].active, 's:chat')
  assert.equal(s.drafts.chat, 'draft')
})

test('reconciliation keeps filtered chats open but removes archived and deleted sessions', async () => {
  saved.clear()
  perTab.clear()
  const store = await boot()
  const filtered = { ...chat, sidebarHidden: true }
  const archived = { ...chat, id: 'archived', archived: true }
  const state = store.getState()
  const entry = { cwd: root, active: 's:chat', tabs: [chat.id, archived.id, 'deleted'].map(id => ({ kind: 'session' as const, id })) }
  const tabs = store.reconcileTabs({ ...state, wt: { [store.wtKey(root)]: entry } }, [filtered, archived])
  assert.deepEqual(tabs.wt[store.wtKey(root)].tabs.map(store.tabKey), ['s:chat'])
})

test('legacy relative files and commit diffs move to the deepest known tree, while CLI history keeps its cwd', async () => {
  saved.clear()
  perTab.clear()
  const store = await boot()
  const nested = root + '/src'
  store.setState({ loaded: true })
  store.openTab(file(nested))
  store.openTab({ kind: 'diff', cwd: nested, path: 'README.md', rev: 'abcdef1' })
  store.openTab({ kind: 'history', cwd: nested, agent: 'mock', id: 'legacy', title: 'CLI history' })
  store.setState({ worktrees: { repo: [{ path: root, head: 'a', branch: 'main', main: true }] } })
  const s = store.getState()
  const entry = s.wt[store.wtKey(root)]
  assert.deepEqual(entry.tabs.map(store.tabKey), ['f:src/README.md', 'd:abcdef1:src/README.md', 'h:mock:legacy'])
  assert.deepEqual(entry.tabs.map((t) => 'cwd' in t ? t.cwd : ''), [root, root, nested])
  store.navigate('back')
  assert.equal(store.activeTabOfView(store.getState()), 'd:abcdef1:src/README.md')
  store.openTab(file(root, 'src/README.md'))
  assert.equal(store.getState().wt[store.wtKey(root)].tabs.length, 3)
  assert.equal(store.canNavigate(store.getState(), 'forward'), false)
})

test('discovering a real worktree leaves an unsaved editor open and reuses it on a second open', async () => {
  saved.clear()
  perTab.clear()
  const store = await boot()
  const nested = root + '/src'
  store.setState({ loaded: true })
  store.openTab(file(nested))
  store.setDirty(store.dirtyKey(nested, 'f:README.md'), true)
  store.setState({ worktrees: { repo: [{ path: root, head: 'a', branch: 'main', main: true }] } })
  store.openTab(file(root, 'src/README.md'))
  assert.equal(Object.keys(store.getState().wt).length, 1)
  assert.equal(store.getState().wt[store.wtKey(nested)].active, 'f:README.md')
  store.closeTab(nested, 'f:README.md')
  assert.equal(store.getState().dialog?.kind, 'confirm')
})

test('closing a tab disables Back when its remaining entry is stale', async () => {
  saved.clear()
  perTab.clear()
  const store = await boot()
  store.openTab(file(root))
  store.openTab(file(sibling))
  store.closeTab(root, 'f:README.md')
  store.navigate('back')
  assert.deepEqual(store.getState().view, { kind: 'screen', screen: 'home', detail: undefined })
  assert.equal(store.canNavigate(store.getState(), 'back'), false)
  assert.equal(store.canNavigate(store.getState(), 'forward'), true)
})

test('the first browser tab restores its global screen after F5 even with no previous local storage', async () => {
  saved.clear()
  perTab.clear()
  const store = await boot()
  store.openScreen('agents')
  const reloaded = await boot()
  assert.deepEqual(reloaded.getState().view, { kind: 'screen', screen: 'agents' })
  perTab.clear()
  const fresh = await boot()
  assert.deepEqual(fresh.getState().view, { kind: 'screen', screen: 'home' })
})

test('provider continuity aliases preserve worktree tabs and navigation history', async () => {
  saved.clear()
  perTab.clear()
  const store = await boot()
  const alias = { ...chat, id: 'legacy-successor' } as Session
  store.setState({ sessions: [chat, alias] })
  store.openSession(chat.id)
  store.openSession(alias.id)
  store.openTab(file(sibling))
  const sessions = [chat, { ...alias, continuityRootId: chat.id }]
  store.setState((s) => ({ sessions, ...store.reconcileTabs(s, sessions) }))
  assert.deepEqual(store.getState().wt[store.wtKey(root)].tabs.map(store.tabKey), ['s:chat'])
  store.navigate('back')
  assert.equal(store.activeTabOfView(store.getState()), 's:chat')
  store.navigate('forward')
  assert.equal(store.activeTabOfView(store.getState()), 'f:README.md')
  store.openSession(alias.id)
  assert.equal(store.activeTabOfView(store.getState()), 's:chat')
})

test('recorded diff restores its worktree and source references across Back and F5', async () => {
  saved.clear()
  perTab.clear()
  const store = await boot()
  const refs = [{ sessionId: 'archived-chat', messageId: 'edit-1' }]
  const tab = { kind: 'recorded-diff', cwd: sibling, path: sibling + '/deleted.txt', refs } as const
  store.openWorktree(root)
  store.openTab(tab)
  assert.deepEqual(store.getState().view, { kind: 'wt', cwd: sibling })
  const reloaded = await boot()
  assert.deepEqual(reloaded.getState().wt[store.wtKey(sibling)].tabs, [tab])
  assert.equal(reloaded.getState().wt[store.wtKey(sibling)].active, store.tabKey(tab))
  reloaded.navigate('back')
  assert.equal(reloaded.getState().view.kind === 'wt' && reloaded.getState().view.cwd, root)
  reloaded.navigate('forward')
  assert.deepEqual(reloaded.getState().view, { kind: 'wt', cwd: sibling })
})

test('the common chat and project remember independent panel choices', async () => {
  const store = await boot()
  const common = { id: 'general', kind: 'chat', cwd: 'D:/projects', workspaceId: 'ws' } as Session
  store.setState({ sessions: [common], panel: true, sharedPanel: null, workspaces: [
    { id: 'ws', name: 'projects', path: common.cwd, isGit: false, kind: 'root' },
  ] })
  store.openSession(common.id)
  assert.equal(store.desktopPanel(store.getState()), false)
  store.showPanel('files')
  assert.equal(store.desktopPanel(store.getState()), true)
  store.togglePanel(false, false)
  store.openWorktreeOverview(root)
  assert.equal(store.desktopPanel(store.getState()), true)
  store.openSession(common.id)
  assert.equal(store.desktopPanel(store.getState()), false)
})

test('a worker tab closes on the hide edge only, preserving the parent and manual reopen', async () => {
  saved.clear()
  perTab.clear()
  const store = await boot()
  const worker = { ...chat, id: 'worker', parentId: chat.id, kind: 'chat', role: 'worker', status: 'done',
    workerKeepOpen: false, workerClosesAt: 123, persistent: true } as Session
  const hidden = { ...worker, workerClosesAt: undefined, workerAutoClosed: true, sidebarHidden: true }
  store.setState({ sessions: [chat, worker] })
  store.openSession(chat.id)
  store.openSession(worker.id)
  const tabs = () => store.getState().wt[store.wtKey(root)].tabs.map(store.tabKey)
  store.setState({ sessions: [chat, store.receiveSession(worker, hidden)] })
  assert.deepEqual(tabs(), ['s:chat'])
  assert.equal(store.activeTabOfView(store.getState()), 's:chat')
  store.openSession(worker.id)
  store.receiveSession(hidden, { ...hidden })
  store.receiveSession(undefined, hidden)
  assert.deepEqual(tabs(), ['s:chat', 's:worker'])
  store.receiveSession(worker, hidden)
  assert.deepEqual(tabs(), ['s:chat'])
})

test('local drafts, unread answers, questions, pinned and active workers prevent automatic tab closure', async () => {
  saved.clear()
  perTab.clear()
  const store = await boot()
  const worker = { ...chat, id: 'review', parentId: chat.id, kind: 'chat', role: 'reviewer', status: 'done',
    workerKeepOpen: false } as Session
  const hidden = { ...worker, workerAutoClosed: true, sidebarHidden: true }
  store.setState({ sessions: [chat, worker] })
  store.openSession(worker.id)
  const stays = (patch: Partial<Session> = {}) => {
    assert.equal(store.receiveSession(worker, { ...hidden, ...patch }).sidebarHidden, false)
    assert.equal(store.activeTabOfView(store.getState()), 's:review')
  }
  for (const patch of [{ pinnedAt: 1 }, { openQuestionCount: 1 }, { deferredQuestionCount: 1 }, { workerKeepOpen: true },
    { status: 'running' }, { pid: 123 }, { waitingFor: 'permission' }, { turnClosing: true }, { queued: 1 }, { bgShells: ['tool'] }] as Partial<Session>[]) stays(patch)
  store.setState({ jobs: [{ actionKey: 'worker-keep:review' } as Job] })
  stays()
  store.setState({ jobs: [] })
  store.setDraft('review', 'уточнение')
  stays()
  store.setDraft('review', '')
  for (const key of ['chat-attachments', 'chat-queue-draft', 'reply']) {
    const id = 'harness.draft.' + key + ':review'
    saved.set(id, '[{}]')
    stays()
    saved.delete(id)
  }
  store.setState({ messages: { review: [{ kind: 'user', from: 'user', turn: 1, at: 100 },
    { kind: 'assistant', turn: 1, at: 101 }] as Message[] } })
  stays()
  saved.set('harness.draft.seen:review', '100')
  stays()
  saved.set('harness.draft.seen:review', '101')
  assert.equal(store.receiveSession(worker, hidden).sidebarHidden, true)
  assert.notEqual(store.activeTabOfView(store.getState()), 's:review')
})

test('motion respects the system in Auto and persists an explicit override', async () => {
  const original = window.matchMedia
  window.matchMedia = ((query: string) => ({ matches: query.includes('reduced-motion') })) as typeof window.matchMedia
  try {
    const s = await boot()
    s.setState({ motion: 'auto' })
    assert.equal(document.documentElement.dataset.motion, 'economy')
    s.setState({ motion: 'smooth' })
    assert.equal(document.documentElement.dataset.motion, 'smooth')
    s.setState({ motion: 'off' })
    assert.equal((await boot()).getState().motion, 'off')
    s.setState({ motion: 'auto' })
  } finally { window.matchMedia = original }
})
