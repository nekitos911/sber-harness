import assert from 'node:assert/strict'
import { test } from 'node:test'

const storage = new Map<string, string>()
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
} })
const key = 'harness.pasted.chat'
const label = (n: string) => `[Вставленный текст №${n}]`
let generation = 0
const openWindow = () => import(`./composerPastes.ts?window=${++generation}`) as Promise<typeof import('./composerPastes.ts')>

test('отправка в одном окне не удаляет и не подменяет большую вставку другого окна', async () => {
  storage.clear()
  const a = await openWindow()
  const b = await openWindow()
  const first = label(a.saveDraftPaste('chat', 'А'.repeat(5500)))
  b.clearDraftPastes('chat')
  const second = label(b.saveDraftPaste('chat', 'Б'.repeat(5500)))
  assert.notEqual(first, second)
  assert.equal(a.completeDraftPastes('chat', first)?.[0].text, 'А'.repeat(5500))
  a.clearDraftPastes('chat')
  assert.equal(b.completeDraftPastes('chat', second)?.[0].text, 'Б'.repeat(5500))
  b.clearDraftPastes('chat')
  assert.equal(storage.has(key), false)
})

test('потерянная или подменённая вставка блокирует весь черновик, в том числе после перезагрузки', async () => {
  storage.clear()
  const a = await openWindow()
  const text = label(a.saveDraftPaste('chat', 'первая')) + label(a.saveDraftPaste('chat', 'вторая'))
  const ids = a.pasteIds('chat', text)
  const saved = JSON.parse(storage.get(key)!)
  delete saved[1]
  storage.set(key, JSON.stringify(saved))
  assert.equal(a.completeDraftPastes('chat', text), null)
  saved[1] = { id: crypto.randomUUID(), text: 'чужая' }
  storage.set(key, JSON.stringify(saved))
  assert.equal(a.completeDraftPastes('chat', text), null)
  const reloaded = await openWindow()
  reloaded.restorePasteIds('chat', text, ids)
  assert.equal(reloaded.completeDraftPastes('chat', text), null)
  assert.deepEqual(reloaded.draftPastes('chat', text).map(c => c.text), ['вторая'])
  a.clearDraftPastes('chat')
  assert.deepEqual(JSON.parse(storage.get(key)!), { 1: saved[1] })
})

test('старые вставки сохраняют порядок текста и повторные ссылки, буквальная метка не подбирает чужие данные', async () => {
  storage.clear()
  const current = await openWindow()
  const text = label('2') + label('1') + label('2')
  storage.set(key, JSON.stringify({ 1: { id: 'one', text: 'текст' }, 2: { id: 'two', text: '/команда' } }))
  current.restorePasteIds('chat', text)
  assert.deepEqual(current.completeDraftPastes('chat', text)?.map(c => c.id), ['two', 'one'])
  const literal = await openWindow()
  literal.restorePasteIds('chat', text, {})
  assert.deepEqual(literal.completeDraftPastes('chat', text), [])
  storage.set('harness.ui.v2', JSON.stringify({ drafts: { chat: label('2') } }))
  current.clearDraftPastes('chat')
  assert.deepEqual(JSON.parse(storage.get(key)!), { 2: { id: 'two', text: '/команда' } })
})
