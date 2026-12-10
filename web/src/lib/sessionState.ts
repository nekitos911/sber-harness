import type { Session } from '../types'

/** What a session is doing, as the UI shows it: every state has its own icon, colour and words. */
export type VisualState =
  | 'waiting_answer' | 'waiting_permission' | 'stalled' | 'auth' | 'queued' | 'starting' | 'running' | 'interrupted' | 'error' | 'stopped' | 'done' | 'exited' | 'terminal' | 'idle'

type StateInput = Pick<Session, 'status' | 'kind'> & Partial<Pick<Session, 'phase' | 'waitingFor' | 'stalled' | 'interrupted' | 'executionQueued' | 'startWait'>>

/** The contract's priority order; fields an older server does not send count as absent. */
export function sessionVisualState(s: StateInput): VisualState {
  if (s.waitingFor === 'answer') return 'waiting_answer'
  if (s.waitingFor === 'permission') return 'waiting_permission'
  if (s.executionQueued || s.startWait) return 'queued'
  if (s.status === 'running' && s.stalled) return 'stalled'
  if (s.phase === 'auth' || s.waitingFor === 'auth') return 'auth'
  if (s.status === 'running' && s.phase === 'starting') return 'starting'
  if (s.status === 'running') return 'running'
  if (s.interrupted) return 'interrupted' // a restart cut its turn: resumable from the recovery dialog
  if (s.status === 'error' || s.status === 'failed') return 'error'
  if (s.status === 'stopped') return 'stopped'
  if (s.status === 'done') return 'done'
  if (s.status === 'exited') return 'exited'
  return s.kind === 'terminal' ? 'terminal' : 'idle'
}

/** A row has one indicator. A mirrored or nonblocking question can coexist with an executing turn. */
export function sessionIndicatorState(s: StateInput & Pick<Partial<Session>, 'openQuestionCount' | 'workerLiveness'>, background = false): VisualState | 'kids' {
  const state = sessionVisualState(s)
  if (state === 'waiting_permission' || state === 'waiting_answer') return state
  if (s.kind === 'chat' && s.openQuestionCount) return 'waiting_answer'
  if (state === 'starting' || state === 'queued') return state
  if (s.workerLiveness?.state === 'lost') return 'interrupted'
  if (s.workerLiveness?.state === 'unverifiable') return 'error'
  if (background && (state === 'idle' || state === 'done' || state === 'stopped')) return 'kids'
  return state
}

export const STATE_LABEL: Record<VisualState, string> = {
  waiting_answer: 'ждёт ответа', waiting_permission: 'ждёт разрешения', stalled: 'нет вывода', auth: 'нужен вход', starting: 'запуск', running: 'работает',
  queued: 'в очереди', interrupted: 'ход прерван', error: 'ошибка', stopped: 'остановлен', done: 'агент завершил работу', exited: 'завершён', terminal: 'запущен', idle: 'ответил',
}

type Workflow = NonNullable<Session['nativeWorkflow']>
const WORKFLOW_PHASE: Record<Workflow['phase'], string> = {
  preparing: 'Разбор задачи', implementing: 'Реализация', verifying: 'Проверка требований',
  verified: 'Требования проверены', reviewing: 'На ревью', done: 'Задача выполнена',
  failed: 'Проверка не пройдена', blocked: 'Заблокировано',
}

export function workflowStage(workflow: Workflow) {
  return workflow.phase === 'implementing' && workflow.openIssues ? 'Исправление замечаний' : WORKFLOW_PHASE[workflow.phase]
}

export const PLAN_STATE: Record<NonNullable<Session['orchestrationPlan']>['nodes'][number]['state'], string> = {
  pending: 'ожидает запуска', dispatching: 'запускается', running: 'в работе', verifying: 'проверяется',
  accepted: 'результат принят', blocked: 'заблокировано', failed: 'ошибка', cancelled: 'остановлено',
}

/** 40 с · 7 мин · 3 ч */
export function dur(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s} с`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m} мин` : `${Math.floor(m / 60)} ч`
}

/** States that need a person come first in summaries. */
const SUMMARY: [VisualState[], (n: number) => string][] = [
  [['waiting_answer'], (n) => (n === 1 ? 'ждёт ответа' : 'ждут ответа')],
  [['waiting_permission'], (n) => (n === 1 ? 'ждёт разрешения' : 'ждут разрешения')],
  [['auth'], () => 'нужен вход'],
  [['stalled'], () => 'без вывода'],
  [['error'], (n) => (n % 10 === 1 && n % 100 !== 11 ? 'ошибка' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'ошибки' : 'ошибок')],
  [['running', 'starting'], (n) => (n === 1 ? 'работает' : 'работают')],
  [['queued'], () => 'в очереди'],
]

/** «1 ждёт ответа · 2 работают» over chat sessions: only non-zero groups, attention first; calm states are not counted. */
export function stateSummary(list: StateInput[]): { state: VisualState; text: string }[] {
  const n = new Map<VisualState, number>()
  for (const s of list) if (s.kind === 'chat') { const v = sessionVisualState(s); n.set(v, (n.get(v) ?? 0) + 1) }
  const out: { state: VisualState; text: string }[] = []
  for (const [states, word] of SUMMARY) {
    const c = states.reduce((a, st) => a + (n.get(st) ?? 0), 0)
    if (c) out.push({ state: states[0], text: `${c} ${word(c)}` })
  }
  return out
}

/** How long after GigaCode last wrote a CLI chat in its own terminal the harness keeps hands off it (server: 3 min). */
export const CLI_LIVE_MS = 180_000

/** A chat taken from the CLI history that GigaCode is writing to right now in a terminal: read-only here until then. */
export const cliLive = (s: Pick<Session, 'status'> & Partial<Pick<Session, 'origin' | 'cliLiveAt'>>, now: number) =>
  s.origin === 'cli' && s.status !== 'running' && !!s.cliLiveAt && now - s.cliLiveAt < CLI_LIVE_MS
