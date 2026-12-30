import { api } from '../api'
import { runAction } from './jobs'
import { newChatDirectory } from './workContext'
import { expectedBinding, settleTask } from './tasks'
import { containingWorktree, getState, openSession, setState, toast, upsert, upsertSession, wtKey } from '../store'
import type { Session, Task, TaskStatus, Workspace } from '../types'

export interface Where { workspaceId?: string | null; cwd?: string | null }

export function moveTask(task: Task, status: TaskStatus) {
  if (task.status === status) return
  return runAction(`move-task:${task.id}`, 'Меняем статус задачи', async () => {
    const saved = await api<Task>('POST', `/tasks/${encodeURIComponent(task.id)}/move`, { status, beforeId: null, ...expectedBinding(task) })
    setState((s) => ({ tasks: settleTask(s.tasks, task, saved) }))
  })
}

/** Keep the session we just got from the API (the WS echo may arrive later) and open its tab in its worktree. */
export function adoptSession(s: Session, activate = true) {
  setState((st) => ({ sessions: upsertSession(st.sessions, s) }))
  openSession(s.id, activate)
}

export function sessionActionKey(kind: 'chat' | 'terminal', where: Where) {
  const cwd = where.cwd ?? getState().workspaces.find((w) => w.id === where.workspaceId)?.path
  return `new-${kind}:${cwd ? wtKey(cwd) : where.workspaceId ?? ''}`
}

const pendingChats = new Map<string, Promise<void | undefined>>()
let lastChatIntent = 0

function startChat(where: Where, fn: (activate: () => boolean, jobId: string) => Promise<void>) {
  const key = sessionActionKey('chat', where)
  const pending = pendingChats.get(key)
  if (pending) return pending
  const request = runAction(key, 'Создаём чат', (jobId) => {
    const view = getState().view
    const intent = ++lastChatIntent
    return fn(() => getState().view === view && lastChatIntent === intent, jobId)
  }, { confirmOutcome: true }).finally(() => pendingChats.delete(key))
  pendingChats.set(key, request)
  return request
}

type ChatChoice = { agent: string; model?: string; onCreated?: (session: Session) => void }

/** Quick choices apply only to this session. */
export function newChat(where: Where = {}, prompt?: string, choice?: ChatChoice) {
  return startChat(where, (activate, jobId) => createChat(where, activate, jobId, prompt, choice))
}

async function createChat(where: Where, activate: () => boolean, jobId: string, prompt?: string, choice?: ChatChoice) {
  const st = getState()
  const enabled = st.agents.filter((a) => a.enabled)
  const agent = choice ? enabled.find(a => a.id === choice.agent)?.id
    : enabled.find((a) => a.id === st.defaultAgent)?.id ?? enabled[0]?.id
  if (!agent) {
    toast(choice ? 'Выбранный агент больше недоступен' : 'Нет включённых агентов — проверьте настройки', 'error')
    return
  }
  const s = await api<Session>('POST', '/sessions', {
    kind: 'chat', agent, model: choice?.model, cwd: where.cwd ?? undefined, workspaceId: where.workspaceId ?? undefined, prompt,
  }, { jobId })
  if (s) {
    adoptSession(s, activate())
    choice?.onCreated?.(s)
  }
}

/** «Новый терминал» without a form: the default shell in the given folder. */
export function newTerminal(where: Where, shellProfile?: string, agent = 'shell') {
  return runAction(sessionActionKey('terminal', where), 'Открываем терминал', async () => {
    const s = await api<Session>('POST', '/sessions', {
      kind: 'terminal', agent, shellProfile, cwd: where.cwd ?? undefined, workspaceId: where.workspaceId ?? undefined,
    })
    if (s) adoptSession(s)
  }, { confirmOutcome: true })
}

/** The most specific workspace containing a folder (the projects folder contains every project). */
export function ownerWorkspace<W extends { path: string }>(workspaces: W[], cwd: string): W | undefined {
  const path = containingWorktree(cwd, workspaces.map((w) => w.path))
  return workspaces.find((w) => w.path === path)
}

/** Project a folder belongs to: a known worktree of it, a session there, or the path prefix. */
export function workspaceFor(cwd: string): string | null {
  const st = getState()
  const p = wtKey(cwd)
  for (const [id, list] of Object.entries(st.worktrees)) if (list.some((w) => wtKey(w.path) === p)) return id
  const s = st.sessions.find((x) => x.workspaceId && wtKey(x.worktreePath || x.cwd) === p)
  if (s) return s.workspaceId
  return ownerWorkspace(st.workspaces, cwd)?.id ?? null
}

/** Folder for «new chat here»: the worktree or folder on screen, else the projects folder (when the server has one). */
export function currentWhere(view = getState().view): { workspaceId: string | null; cwd: string | null } {
  const root = getState().workspaces.find((w) => w.kind === 'root')
  const cwd = newChatDirectory(view.kind === 'wt' ? view.cwd : null, root)
  const workspaceId = cwd && root && wtKey(cwd) === wtKey(root.path) ? root.id : cwd && workspaceFor(cwd)
  return { workspaceId, cwd }
}

/** «Новый чат в папке…»: register the folder (non-git is fine) and start an instant chat there. */
export function newChatInFolder(path: string) {
  return startChat({ cwd: path }, async (activate, jobId) => {
    const ws = await api<Workspace>('POST', '/workspaces', { path, kind: 'folder' }, { jobId })
    if (!ws) return
    setState((st) => ({ workspaces: upsert(st.workspaces, ws) }))
    await createChat({ workspaceId: ws.id, cwd: ws.path }, activate, jobId)
  })
}
