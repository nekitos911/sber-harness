import type { AgentInfo, GitSuggest } from '../types.ts'

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const string = (value: unknown) => typeof value === 'string' ? value : ''
const strings = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []

export function stateAgents(value: unknown): AgentInfo[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    const data = record(entry)
    if (typeof data.id !== 'string' || !data.id) return []
    return [{
      ...data, id: data.id, label: string(data.label) || data.id, launcher: string(data.launcher) || data.id,
      enabled: data.enabled !== false, approvalMode: string(data.approvalMode) || null,
      approvalModes: strings(data.approvalModes),
      models: Array.isArray(data.models) ? data.models.filter((m) => typeof m === 'string' || typeof m?.id === 'string') : [],
    }]
  })
}

/** Older servers can omit whole settings sections, including git on the new-task screen. */
export function settingsSections(value: unknown) {
  const data = record(value)
  const agents = Object.fromEntries(Object.entries(record(data.agents)).map(([id, value]) => {
    const agent = record(value)
    return [id, {
      ...agent, approvalMode: string(agent.approvalMode) || null, approvalModes: strings(agent.approvalModes),
      model: string(agent.model) || null, modelGrades: record(agent.modelGrades), allowedGrades: strings(agent.allowedGrades),
      taskPromptTemplate: string(agent.taskPromptTemplate) || null,
    }]
  }))
  return { ...data, git: record(data.git), agents, tasks: { refreshSec: 0, ...record(data.tasks) } }
}

export function gitSuggestion(value: unknown): GitSuggest {
  const data = record(value)
  const commit = record(data.commit)
  const pr = record(data.pr)
  return {
    taskId: string(data.taskId) || null, key: string(data.key) || null, branch: string(data.branch) || null,
    base: string(data.base), commit: { title: string(commit.title), body: string(commit.body) },
    pr: { title: string(pr.title), body: string(pr.body), base: string(pr.base) || string(data.base) },
  }
}
