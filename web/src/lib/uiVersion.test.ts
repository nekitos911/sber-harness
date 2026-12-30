import assert from 'node:assert/strict'
import test from 'node:test'
import { availableUiVersion, hasUiInput, nextUiVersion, publishUiVersion, reloadBlock, subscribeUiVersion } from './uiVersion.ts'

test('a saved display name permits a UI refresh, an edit or a pending save blocks it', () => {
  const field = { value: 'Существующий чат', dataset: { savedChatTitle: 'Существующий чат' } }
  let busy = false
  const doc = {
    querySelector: () => busy ? field : null,
    querySelectorAll: (selector: string) => selector.includes('textarea') ? [field] : [],
  } as unknown as Document
  assert.equal(hasUiInput(doc), false)
  field.value = 'Новое название'
  assert.equal(hasUiInput(doc), true)
  field.value = ''
  assert.equal(hasUiInput(doc), true)
  field.value = field.dataset.savedChatTitle
  busy = true
  assert.equal(hasUiInput(doc), true)
  busy = false
  Reflect.deleteProperty(field.dataset, 'savedChatTitle')
  assert.equal(hasUiInput(doc), true)
})

test('only an unchanged automatic commit suggestion allows a window refresh', () => {
  const field = { value: 'PROJ-7', dataset: { suggestedCommit: 'PROJ-7' } }
  const doc = { querySelector: () => null, querySelectorAll: (s: string) => s.includes('textarea') ? [field] : [] } as unknown as Document
  assert.equal(hasUiInput(doc), false)
  field.value = 'PROJ-7 text'
  assert.equal(hasUiInput(doc), true)
  field.value = 'PROJ-7'
  Reflect.deleteProperty(field.dataset, 'suggestedCommit')
  assert.equal(hasUiInput(doc), true)
})

test('the last valid announcement persists and a reconnect can clear the offer', () => {
  const seen: (string | null)[] = []
  const unsubscribe = subscribeUiVersion(() => seen.push(availableUiVersion()))
  publishUiVersion('0.1.100')
  publishUiVersion('0.1.100')
  publishUiVersion({ version: '0.1.101' })
  assert.equal(nextUiVersion('0.1.99', availableUiVersion()), '0.1.100')
  assert.equal(nextUiVersion(null, availableUiVersion()), null)

  publishUiVersion('0.1.99')
  assert.equal(nextUiVersion('0.1.99', availableUiVersion()), null)
  publishUiVersion('0.1.98')
  assert.equal(nextUiVersion('0.1.99', availableUiVersion()), null)
  unsubscribe()
  publishUiVersion('0.2.0')
  assert.deepEqual(seen, ['0.1.100', '0.1.99', '0.1.98'])
})

test('reload safety rejects drafts, risky tabs, unresolved work and interrupted connections', () => {
  const idle = {
    conn: 'open', loaded: true, authExpired: false, view: { kind: 'screen', screen: 'home' },
    jobs: [], dirty: {}, drafts: {}, wt: {}, closedTabs: {}, dialog: null,
  } as const
  const state = { ...idle, jobs: [] }
  assert.equal(reloadBlock(state, true, false, false), null)
  assert.ok(reloadBlock(state, false, false, false))
  assert.ok(reloadBlock({ ...state, conn: 'connecting' }, true, false, false))
  assert.ok(reloadBlock({ ...state, connectionAttempt: 1 }, true, false, false))
  assert.ok(reloadBlock({ ...state, dirty: { file: true } }, true, false, false))
  assert.ok(reloadBlock({ ...state, drafts: { chat: ' ' } }, true, false, false))
  assert.ok(reloadBlock(state, true, false, true))
  assert.ok(reloadBlock(state, true, true, false))
  assert.match(reloadBlock({ ...state, jobs: [{ id: 'check', label: 'Сборка', step: null, started: 0, error: null }] },
    true, false, false)!, /Сборка/)
  const term = { kind: 'session', id: 'terminal' } as const
  assert.ok(reloadBlock({ ...state, wt: { work: { cwd: 'work', active: null, tabs: [term] } } }, true, false, false))
  assert.ok(reloadBlock({ ...state, closedTabs: { work: term } }, true, false, false))
  const active = { ...state, view: { kind: 'wt', cwd: 'work' } as const,
    sessions: [{ id: 'ongoing', kind: 'chat' as const }],
    wt: { work: { cwd: 'work', active: 's:ongoing', tabs: [{ kind: 'session' as const, id: 'ongoing' }] } } }
  assert.equal(reloadBlock(active, true, false, false), null, 'a long running chat can reconnect without stopping it')
  assert.ok(reloadBlock(active, true, true, false))
  assert.ok(reloadBlock(active, true, false, true))
  assert.ok(reloadBlock({ ...active, drafts: { ongoing: 'pending' } }, true, false, false))
  const contents = { files: [], reply: null, pasteIds: {} }
  const reply = { id: 'm1', author: 'assistant' as const, turn: 1, text: 'Уточнить' }
  const files = [{ path: '/draft/file', name: 'file', image: false }]
  assert.equal(reloadBlock({ ...active, draftContents: { other: contents } }, true, false, false), null)
  for (const draft of [{ ...contents, reply }, { ...contents, files }]) {
    assert.match(reloadBlock({ ...active, draftContents: { other: draft } }, true, false, false)!, /черновики/)
  }
})
