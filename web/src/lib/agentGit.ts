import { api, ApiError } from '../api'
import { getState, setState, wtKey } from '../store'
import { runAction, watchJob } from './jobs'
import { refreshGit } from './git'
import { loadPr } from './pr'
import { loadPrsMine } from './prsMine'
import { shortHash } from './format'

export type GitKind = 'commit' | 'push' | 'pr'
export type GitVia = 'agent' | 'harness'

/** A commit / push / PR the agent does (git.via «agent»): its hooks and skills run; the result comes when its turn ends. */
export interface AgentGitJob {
  kind: GitKind
  taskId?: string
  sessionId: string | null
  started: number
  status: 'running' | 'ok' | 'error'
  text?: string // «Коммит a1b2c3d создан» / «Ветка отправлена» / «PR #562 создан»
  url?: string | null
  error?: string
  direct?: () => void // «Сделать напрямую»: the same with via harness
}

/** The server finishes the job with the effect it verified: { ok, hash | url | branch, error } (also accepted at the top level). */
interface JobDone { error?: string; result?: { ok?: boolean; hash?: string; url?: string; branch?: string; index?: number; error?: string }; ok?: boolean; hash?: string; url?: string; branch?: string; index?: number }

const DONE_TEXT: Record<GitKind, (r: NonNullable<JobDone['result']>) => string> = {
  commit: (r) => `Коммит ${r.hash ? shortHash(r.hash) + ' ' : ''}создан${r.branch ? ` и отправлен в ${r.branch}` : ''}`,
  push: (r) => (r.branch ? `Ветка ${r.branch} отправлена` : 'Ветка отправлена'),
  pr: (r) => { const n = r.index ?? Number(/(\d+)\/?$/.exec(r.url ?? '')?.[1] ?? NaN); return Number.isFinite(n) ? `PR #${n} создан` : 'PR создан' },
}

/**
 * POST /git/<kind> with `via`. Direct (harness): resolves to the answer as before. Through the agent: the answer comes at
 * once with the session that does it; the line under the buttons follows the job; `onOk` runs when the effect is there.
 */
export const gitActionKey = (cwd: string) => `git:${wtKey(cwd)}`

export async function gitAction<T>(cwd: string, kind: GitKind, body: Record<string, unknown>, via: GitVia | undefined, onOk?: () => void, onError?: (error: string) => void): Promise<T | 'agent' | undefined> {
  const k = wtKey(cwd)
  const view = getState().view
  const taskId = kind === 'pr' && view.kind === 'screen' && view.detail?.kind === 'task' ? view.detail.id : undefined
  if (getState().agentGit[k]?.status === 'running') {
    onError?.('В этом дереве уже идёт операция Git через агента.')
    return undefined
  }
  const label = kind === 'commit' ? 'Создаём коммит' : kind === 'push' ? 'Отправляем ветку' : 'Создаём PR'
  return runAction(gitActionKey(cwd), label, async (jobId, deferConfirmation) => {
    const request = { cwd, ...body, ...(via ? { via } : {}) }
    const send = (payload: typeof request) => api<T & { via?: string; sessionId?: string; job?: string }>(
      'POST', `/git/${kind}`, payload, { jobId })
    const res = await send(request).catch(error => {
      if (!(error instanceof ApiError) || error.status !== 409 || error.responseLost) throw error
      const details = error.data as { code?: string; execution?: string; publicationApproval?: string; direct?: boolean } | null
      if (details?.code !== 'CONFIRM_PUBLICATION' || details.execution !== 'not_executed' ||
          typeof details.publicationApproval !== 'string' || !details.publicationApproval) throw error
      const action = kind === 'commit' ? 'Создать коммит и отправить' : kind === 'push' ? 'Отправить ветку' : 'Создать PR'
      // The PR and file-selection dialogs must remain mounted if the person cancels.
      if (!window.confirm(`${error.message}\n\n${details.direct ? 'Сделать напрямую · ' : ''}${action}?\nРешение действует только для этой операции.`)) {
        throw new Error('Публикация отменена. Изменения сохранены локально.')
      }
      const confirmed = { ...request, publicationApproval: details.publicationApproval, ...(details.direct && { via: 'harness' as const }) }
      return send(confirmed)
    })
    // a new PR belongs in «Мои» at once, not after «Обновить»
    const fresh = () => { if (kind === 'pr') loadPrsMine('mine', true) }
    if (res?.via !== 'agent') {
      if (res) { clear(cwd); fresh() }
      return res
    }
    const direct = () => void gitAction(cwd, kind, body, 'harness', onOk).then((r) => { if (r && r !== 'agent') { clear(cwd); onOk?.(); refreshGit(cwd); loadPr(cwd, true); settleErrors(res.sessionId) } })
    setState((s) => ({ agentGit: { ...s.agentGit, [k]: { kind, taskId, sessionId: res.sessionId ?? null, started: Date.now(), status: 'running', direct } } }))
    const confirmEffect = deferConfirmation()
    watchJob(typeof res.job === 'string' ? res.job : jobId, (ev: JobDone) => {
      confirmEffect()
      const r = ev.result ?? ev
      const ok = !ev.error && !r.error && r.ok === true
      setState((s) => ({ agentGit: { ...s.agentGit, [k]: { ...s.agentGit[k]!, status: ok ? 'ok' : 'error', text: ok ? DONE_TEXT[kind](r) : undefined, url: r.url ?? null, error: ok ? undefined : ev.error || r.error || 'агент не подтвердил результат' } } }))
      refreshGit(cwd)
      loadPr(cwd, true)
      // the agent's commit may land after its turn's last event: once more a moment later
      window.setTimeout(() => refreshGit(cwd), 1500)
      if (ok) { onOk?.(); fresh() }
    })
    return 'agent'
  }, { inline: !!onError, confirmOutcome: true, onError })
}

/** A direct retry worked: the agent attempt's red line in «Входящие» is settled, not left as an open problem. */
function settleErrors(sid?: string) {
  for (const n of getState().notifications) {
    if (sid && n.sessionId === sid && n.kind === 'error' && !n.read) void api('POST', `/notifications/${encodeURIComponent(n.id)}/read`).catch(() => {})
  }
}

export const clear = (cwd: string) => setState((s) => { const a = { ...s.agentGit }; delete a[wtKey(cwd)]; return { agentGit: a } })

/** git.via from the settings: «agent» unless set otherwise; undefined when this server cannot do it through the agent. */
export const currentVia = (): GitVia | undefined => (getState().features.includes('git-via-agent') ? (getState().settings?.git.via ?? 'agent') : undefined)
