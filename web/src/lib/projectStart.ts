import { ApiError } from '../api'

export type ProjectStep = 'git' | 'workspace' | 'chat' | 'check'
export type ProjectForm = {
  name: string
  parent: string | null
  initGit: boolean
  draft: string
  attempt?: { requestId: string; step: ProjectStep }
}

export const projectActions: Record<ProjectStep, string> = {
  git: 'Повторить настройку Git', workspace: 'Повторить добавление', chat: 'Открыть первый чат', check: 'Проверить создание',
}

const key = 'harness.new-project.v1'

// Each window owns its unfinished dialog. A lost response must reuse the ID,
// including after reloading the window. The draft stays on this device.
export function readProjectForm(): ProjectForm {
  try {
    const form = JSON.parse(sessionStorage.getItem(key) ?? 'null')
    if (typeof form?.name === 'string' && (form.parent === null || typeof form.parent === 'string') &&
        typeof form.initGit === 'boolean' && typeof form.draft === 'string' &&
        (!form.attempt || (typeof form.attempt.requestId === 'string' && Object.hasOwn(projectActions, form.attempt.step)))) return form
  } catch { /* No session storage in this window. */ }
  return { name: '', parent: null, initGit: false, draft: '' }
}

export function saveProjectForm(form: ProjectForm | null) {
  try {
    if (form) sessionStorage.setItem(key, JSON.stringify(form))
    else sessionStorage.removeItem(key)
  } catch { /* Keep the editable form in memory. */ }
}

export function failedProjectStep(error: unknown): ProjectStep | undefined {
  if (!(error instanceof ApiError) || error.responseLost) return 'check'
  if (error.data && typeof error.data === 'object' && 'projectStep' in error.data) {
    const step = error.data.projectStep
    if (step === 'git' || step === 'workspace' || step === 'chat') return step
  }
  return error.status >= 500 ? 'check' : undefined
}
