import { useEffect } from 'react'
import { fetchSettings } from './settingsAutosave'
import { api, ApiError } from '../api'
import { getState, hasFeature, setState, toast, useFeature, useStore, type State } from '../store'
import { runAction } from './jobs'
import type { AgentInfo, AgentMeta, Grade, ModelCatalogUpdate, ModelEntry, Settings } from '../types'
import { catalogOrder, mergeCatalog } from './catalogDelivery'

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
export const gradeLabel: Record<Grade, string> = {
  default: 'Базовый уровень', fast: 'Быстрые поручения', strong: 'Разработка', review: 'Ревью', explore: 'Исследование',
}

/** What each grade is for: the settings screen hint and the picker's «уровень: …» line. */
export const GRADE_ROLES: Record<Grade, string> = {
  default: 'Для поручений без указанного уровня',
  fast: 'Найти файл или проверить факт',
  strong: 'Написать код или исправить ошибку',
  review: 'Проверить изменения и найти риски',
  explore: 'Разобраться, как связаны части проекта',
}

/** Catalog entries may arrive as plain strings from older configs. */
export const normModels = (list: (ModelEntry | string)[] | undefined): ModelEntry[] =>
  (list ?? []).map((m) => (typeof m === 'string' ? { id: m } : m)).filter((m) => m && m.id)

export const modelLabel = (id: string | null | undefined, catalog: ModelEntry[]) =>
  !id ? '' : catalog.find((m) => m.id === id)?.label ?? id

/** Short names for approval modes; the server's approvalModeLabels give the long explanation. */
export const MODE_SHORT: Record<string, string> = {
  plan: 'Только анализ', default: 'Спрашивать разрешение', 'auto-edit': 'Править файлы без спроса', auto: 'Полный доступ',
  'auto-full': 'Полный доступ', acceptEdits: 'Править файлы без спроса', bypassPermissions: 'Полный доступ', yolo: 'Полный доступ',
}
export const FULL_ACCESS = new Set(['auto', 'auto-full', 'yolo', 'bypassPermissions'])
export const modeShort = (m: string) => MODE_SHORT[m] ?? m

const MODE_HINTS: Record<string, string> = {
  plan: 'Агент изучит материалы и предложит план. Файлы останутся без изменений.',
  default: 'Перед действием, которое требует разрешения, агент остановится. Вы сможете разрешить его или отказаться.',
  'auto-edit': 'Агент сразу меняет файлы. Для некоторых команд он попросит разрешение.',
  auto: 'Агент меняет файлы и выполняет разрешённые команды без подтверждения. Ограничения профиля сохраняются.',
}
export const modeHint = (mode: string, labels?: Record<string, string>) =>
  MODE_HINTS[mode === 'auto-full' ? 'auto' : mode] || labels?.[mode] || (FULL_ACCESS.has(mode) ? 'Полный доступ без подтверждения действий.' : mode === 'acceptEdits' ? 'Агент может править файлы без подтверждения.' : undefined)

const inflight = new Set<string>()

/** CLI resolution + what the last session reported; null when the server does not have the endpoint. */
/** The server answers `seen: {}` before the agent's first session: treat that as none, and lists as lists. */
export function normMeta(m: AgentMeta): AgentMeta {
  const seen = m.seen && typeof m.seen.at === 'number'
    ? { ...m.seen, models: m.seen.models ?? [], slashCommands: m.seen.slashCommands ?? [], mcpServers: m.seen.mcpServers ?? [], agents: m.seen.agents ?? [] }
    : null
  return { ...m, seen }
}

export const mergeAgentSnapshot = (previous: AgentInfo[], incoming: AgentInfo[]) => incoming.map((agent) =>
  ({ ...agent, ...mergeCatalog(previous.find((entry) => entry.id === agent.id), agent) }),
)

export function updateCatalogMeta(meta: AgentMeta, fields: ModelCatalogUpdate): AgentMeta {
  return { ...meta, catalog: fields.catalog, defaultModel: fields.defaultModel, models: fields.models && normModels(fields.models) }
}

/** Route snapshot, info, refresh and WS data through the same revision check. */
export function applyAgentCatalog(id: string, update: ModelCatalogUpdate, meta?: AgentMeta) {
  let accepted = false
  setState((s): Partial<State> => {
    const index = s.agents.findIndex((a) => a.id === id)
    const previous = s.agents[index] ?? s.agentMeta[id] ?? undefined
    accepted = catalogOrder(previous, update) >= 0
    const fields = mergeCatalog(previous, update)
    const agents = index >= 0 && accepted ? s.agents.map((a, i) => i === index ? { ...a, ...fields } : a) : s.agents
    const prior = meta ? normMeta(meta) : s.agentMeta[id]
    return {
      agents,
      ...(prior ? { agentMeta: { ...s.agentMeta, [id]: updateCatalogMeta(prior, fields) } } : {}),
    }
  })
  return accepted
}

export function loadAgentMeta(id: string, force = false, discover = false) {
  if (!hasFeature('agent-info')) { if (!(id in getState().agentMeta)) setState((s) => ({ agentMeta: { ...s.agentMeta, [id]: null } })); return }
  const request = `${id}:${discover}`
  if (inflight.has(request) || (!force && id in getState().agentMeta)) return
  inflight.add(request)
  api<AgentMeta>('GET', `/agents/${encodeURIComponent(id)}/info${discover ? '?discover=1' : ''}`)
    .then((m) => applyAgentCatalog(id, m, m))
    .catch(() => setState((s) => id in s.agentMeta ? {} : { agentMeta: { ...s.agentMeta, [id]: null } }))
    .finally(() => inflight.delete(request))
}

export const modelRefreshKey = (id: string) => `models:${id}`

export function refreshModels(id: string, onError?: (error: string) => void) {
  return runAction(modelRefreshKey(id), 'Обновляем список моделей', async (jobId) => {
    const res = await api<ModelCatalogUpdate & { at: number | null; error?: string; timedOut?: boolean }>('POST', `/agents/${encodeURIComponent(id)}/models/refresh`, undefined, { jobId })
    const last = getState().agents.find((agent) => agent.id === id)
    if (!res.catalog && res.error && last?.catalogRevision === undefined) throw new Error(res.error)
    const accepted = applyAgentCatalog(id, { ...res, catalog: res.catalog ?? { at: res.at, error: res.error, timedOut: res.timedOut, running: false } })
    if (!accepted) return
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
