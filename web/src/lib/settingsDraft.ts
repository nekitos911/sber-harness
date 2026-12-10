import type { Edit } from './settingsQueue.ts'

const KEY = 'harness.draft.settings-autosave'
type DraftStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** Pending changes belong to the editing tab and survive its reload. */
export function loadSettingsDraft(tab: DraftStore | undefined, legacy: DraftStore | undefined): Edit[] {
  if (!tab) return []
  try {
    const saved = tab.getItem(KEY)
    if (saved !== null) {
      const edits: unknown = JSON.parse(saved)
      return Array.isArray(edits) ? edits : []
    }
    const original = legacy?.getItem(KEY) ?? null
    const edits: unknown = JSON.parse(original ?? '[]')
    if (!Array.isArray(edits)) return []
    if (original !== null) {
      tab.setItem(KEY, original)
      legacy?.removeItem(KEY)
    }
    return edits
  } catch {
    return []
  }
}

export function saveSettingsDraft(tab: DraftStore | undefined, edits: Edit[]) {
  if (!tab) return
  try {
    if (edits.length) tab.setItem(KEY, JSON.stringify(edits))
    else tab.removeItem(KEY)
  } catch { /* the pending queue still lives in this tab */ }
}
