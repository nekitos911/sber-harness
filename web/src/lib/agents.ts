import { useEffect } from 'react'
import { fetchSettings } from './settingsAutosave'
import { api, ApiError } from '../api'
import { getState, hasFeature, setState, toast, useFeature, useStore } from '../store'
import { runAction } from './jobs'
import type { AgentMeta, Grade, ModelEntry, Settings } from '../types'

/** The agent the settings lead with: the default one (mock in the demo), else GigaCode. */
export const mainAgent = (form: Settings) => (form.agents[form.defaultAgent] ? form.defaultAgent : form.agents.gigacode ? 'gigacode' : Object.keys(form.agents)[0] ?? '')

export function useOrchestrationSkillAgent() {
  return useStore((s) => {
    const profiles = s.agents.filter((agent) => agent.launcher === 'gigacode' && (s.settings?.agents?.[agent.id]?.enabled ?? agent.enabled))
    const preferred = s.settings?.defaultAgent ?? s.defaultAgent
    return profiles.find((agent) => agent.id === preferred)?.id ?? profiles.find((agent) => agent.id === 'gigacode')?.id ?? profiles[0]?.id ?? null
  })
}

// The grades the server knows (server/models.js GRADES); `strong` is the default grade of sub-agents.
export const GRADES: Grade[] = ['default', 'fast', 'strong', 'review', 'explore']

/** What each grade is for: the settings screen hint and the picker's «уровень: …» line. */
export const GRADE_ROLES: Record<Grade, string> = {
  default: 'модель по умолчанию, если уровень не задан',
  fast: 'поиск, разведка и работа с файлами',
  strong: 'основная работа субагентов',
  review: 'ревью и аудит',
  explore: 'глубокое исследование кода',
}

/** Same backend model: a context suffix (-262k) is not a different id. */
export const sameModel = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && String(a).toLowerCase().replace(/-\d+[km]$/i, '') === String(b).toLowerCase().replace(/-\d+[km]$/i, '')

/** Catalog entries may arrive as plain strings from older configs. */
export const normModels = (list: (ModelEntry | string)[] | undefined): ModelEntry[] =>
  (list ?? []).map((m) => (typeof m === 'string' ? { id: m } : m)).filter((m) => m && m.id)

export const modelLabel = (id: string | null | undefined, catalog: ModelEntry[]) =>
  !id ? '' : catalog.find((m) => m.id === id)?.label ?? id

/** Short names for approval modes; the server's approvalModeLabels give the long explanation. */
export const MODE_SHORT: Record<string, string> = {
  plan: 'План', default: 'С подтверждением', 'auto-edit': 'Авто-правки', auto: 'Полный доступ',
  acceptEdits: 'Авто-правки', bypassPermissions: 'Полный доступ', yolo: 'Полный доступ',
}
export const FULL_ACCESS = new Set(['auto', 'yolo', 'bypassPermissions'])
export const modeShort = (m: string) => MODE_SHORT[m] ?? m

const MODE_HINTS: Record<string, string> = {
  plan: 'Агент изучает задачу и планирует работу.',
  default: 'Агент спрашивает разрешение перед защищёнными действиями.',
  'auto-edit': 'Правки файлов разрешены. Для других действий агент может задать вопрос.',
  auto: 'Харнес подтверждает разрешённые действия команды автоматически.',
}
export const modeHint = (mode: string, labels?: Record<string, string>) =>
  MODE_HINTS[mode] || (FULL_ACCESS.has(mode) ? MODE_HINTS.auto : mode === 'acceptEdits' ? MODE_HINTS['auto-edit'] : labels?.[mode])

const inflight = new Set<string>()

/** CLI resolution + what the last session reported; null when the server does not have the endpoint. */
/** The server answers `seen: {}` before the agent's first session: treat that as none, and lists as lists. */
export function normMeta(m: AgentMeta): AgentMeta {
  const seen = m.seen && typeof m.seen.at === 'number'
    ? { ...m.seen, models: m.seen.models ?? [], slashCommands: m.seen.slashCommands ?? [], mcpServers: m.seen.mcpServers ?? [], agents: m.seen.agents ?? [] }
    : null
  return { ...m, seen }
}

export function loadAgentMeta(id: string, force = false, discover = false) {
  if (!hasFeature('agent-info')) { if (!(id in getState().agentMeta)) setState((s) => ({ agentMeta: { ...s.agentMeta, [id]: null } })); return }
  const request = `${id}:${discover}`
  if (inflight.has(request) || (!force && id in getState().agentMeta)) return
  inflight.add(request)
  api<AgentMeta>('GET', `/agents/${encodeURIComponent(id)}/info${discover ? '?discover=1' : ''}`)
    .then((m) => setState((s) => ({
      agentMeta: { ...s.agentMeta, [id]: normMeta(m) },
      agents: m.models ? s.agents.map((a) => a.id === id ? { ...a, models: m.models } : a) : s.agents,
    })))
    .catch(() => setState((s) => ({ agentMeta: { ...s.agentMeta, [id]: null } })))
    .finally(() => inflight.delete(request))
}

export const modelRefreshKey = (id: string) => `models:${id}`

export function refreshModels(id: string, onError?: (error: string) => void) {
  return runAction(modelRefreshKey(id), 'Обновляем список моделей', async (jobId) => {
    const res = await api<{ at: number | null; error?: string; timedOut?: boolean; models?: ModelEntry[] }>('POST', `/agents/${encodeURIComponent(id)}/models/refresh`, undefined, { jobId })
    const models = res.models
    setState((s) => {
      const current = s.agentMeta[id]
      if (!current) return {}
      const catalog = { at: res.at ?? current.catalog?.at ?? null, error: res.error, timedOut: res.timedOut, running: false }
      return {
        agentMeta: { ...s.agentMeta, [id]: { ...current, catalog, models: models ?? current.models } },
        agents: models ? s.agents.map((a) => a.id === id ? { ...a, models } : a) : s.agents,
      }
    })
    if (res.error) throw new Error(res.error)
    toast('Список моделей обновлён', 'ok')
  }, { inline: true, onError })
}

export function useAgentMeta(id: string | null | undefined, discover = false) {
  const on = useFeature('agent-info')
  useEffect(() => { if (id) loadAgentMeta(id, on, discover) }, [id, on, discover])
  return useStore((s) => (id ? s.agentMeta[id] : undefined))
}

let settingsLoading: Promise<Settings | null> | null = null

/** Server settings (grades, presets, labels). Missing endpoint resolves to null. */
export function loadSettings(force = false): Promise<Settings | null> {
  if (!force && getState().settings) return Promise.resolve(getState().settings)
  if (settingsLoading && !force) return settingsLoading
  settingsLoading = fetchSettings()
    .catch((e) => { if (!(e instanceof ApiError)) throw e; return null })
    .finally(() => { settingsLoading = null })
  return settingsLoading
}

export function useSettings() {
  useEffect(() => { void loadSettings().catch(() => undefined) }, [])
  return useStore((s) => s.settings)
}
