import { useSyncExternalStore } from 'react'
import { api } from '../api'
import { getState, setState } from '../store'
import type { Settings } from '../types'
import { loadSettingsDraft, saveSettingsDraft } from './settingsDraft'
import { createSettingsQueue, equal, fieldValue, fields, withField, type Edit } from './settingsQueue'

const listeners = new Set<() => void>()
let snapshot = { edits: [] as Edit[], saving: false, savedAt: 0 }
let loading: Promise<Settings> | undefined
let revision = 0
const storage = (kind: 'sessionStorage' | 'localStorage') => {
  try { return window[kind] } catch { return undefined }
}

const queue = createSettingsQueue(async (edit) => {
  const base = getState().settings
  if (equal(fieldValue(base, edit.path), edit.value)) return
  const saved = await api<Settings>('PUT', '/settings', withField({}, edit), { allowDisconnected: true })
  const current = getState().settings ?? base
  const value = saved ? fieldValue(saved, edit.path) : edit.value
  let settings = current ? withField(current, { path: edit.path, value }) : saved
  if (saved?.workspaces && edit.path[0] === 'workspaces') {
    settings = withField(settings, { path: ['workspaces', 'rootResolved'], value: saved.workspaces.rootResolved })
    settings = withField(settings, { path: ['workspaces', 'rootAuto'], value: saved.workspaces.rootAuto })
  }
  if (saved && edit.path[0] === 'integrations' && edit.path[1] === 'pr') {
    settings = withField(settings, { path: ['integrations', 'pr', 'active'], value: saved.integrations?.pr?.active })
  }
  revision++
  setState({ settings, defaultAgent: settings.defaultAgent })
  if (edit.path.includes('mcpExclude') || edit.path.includes('subagentMcpExclude')) window.dispatchEvent(new Event('mcp-changed'))
  snapshot = { ...snapshot, savedAt: Date.now() }
}, () => {
  snapshot = { ...snapshot, edits: queue.entries(), saving: !!queue.active() }
  saveSettingsDraft(storage('sessionStorage'), snapshot.edits)
  for (const notify of listeners) notify()
}, loadSettingsDraft(storage('sessionStorage'), storage('localStorage')))

snapshot.edits = queue.entries()

const subscribe = (notify: () => void) => {
  listeners.add(notify)
  return () => { listeners.delete(notify) }
}

export function useSettingsEdits() {
  return useSyncExternalStore(subscribe, () => snapshot)
}

export function fetchSettings() {
  if (loading) return loading
  const at = revision
  loading = api<Settings>('GET', '/settings').then((settings) => {
    if (at === revision) setState({ settings, defaultAgent: settings.defaultAgent })
    queue.start()
    return getState().settings ?? settings
  }).finally(() => { loading = undefined })
  return loading
}

export function updateSettings(before: Settings, after: Settings, label: string, delayed = false) {
  const edits = fields(before, after)
  if (edits.length) queue.edit(edits, label, delayed)
}

export const flushSettings = queue.flush
export const retrySetting = queue.retry
