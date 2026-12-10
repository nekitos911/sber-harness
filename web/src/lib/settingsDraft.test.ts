import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadSettingsDraft, saveSettingsDraft } from './settingsDraft.ts'

const memory = () => {
  const entries = new Map<string, string>()
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value) },
    removeItem: (key: string) => { entries.delete(key) },
  }
}
const edit = { path: ['recovery', 'autoResume'], value: true, label: 'Восстановление', due: 0 }

test('a second tab cannot replay or remove a pending edit; reloading the originating tab restores it', () => {
  const first = memory(), other = memory(), legacy = memory()
  saveSettingsDraft(first, [edit])
  assert.deepEqual(loadSettingsDraft(other, legacy), [])
  saveSettingsDraft(other, [{ ...edit, value: false }])
  saveSettingsDraft(other, [])
  assert.deepEqual(loadSettingsDraft(first, legacy), [edit])
})

test('legacy pending edits move to the first tab once and preserve retry state', () => {
  const first = memory(), other = memory(), legacy = memory()
  const failed = { ...edit, error: 'Ошибка API' }
  saveSettingsDraft(legacy, [failed])
  assert.deepEqual(loadSettingsDraft(first, legacy), [failed])
  assert.deepEqual(loadSettingsDraft(other, legacy), [])
})
