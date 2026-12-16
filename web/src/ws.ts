import { api, ApiError, errorText, qs, resumeVisibleHistory, wsUrl } from './api'
import { activeTabOfView, batch, closeSessionTab, getState, hasFeature, reconcileTabs, setState, toast, upsert, without, wtKey } from './store'
import { desktopNotify } from './lib/notify'
import { saveDraft } from './lib/draft'
import { StreamBatch } from './lib/streamBatch'
import { stateAgents } from './lib/apiShapes'
import { isHistoryAsk, legacyPage, PAGE_SIZE, pendingMessage, type MessagePage, type PageTarget, type TranscriptMeta, type TranscriptSearch } from './lib/transcriptPages'
import { applyJobEvent } from './lib/jobs'
import { applyAgentCatalog, mergeAgentSnapshot, updateCatalogMeta } from './lib/agents'
import { loadRecovery } from './lib/recovery'
import { normalizePlans, sddKey } from './lib/sdd'
import type { AppState, ClientEvent, Message, ServerEvent, Session, SubAgent, Worktree } from './types'

type TermListener = (data: string, replay: boolean) => void

/** Server lists may be missing or of the wrong shape on version skew: treat anything else as empty. */
const arr = <T,>(v: T[] | null | undefined): T[] => (Array.isArray(v) ? v : [])

let socket: WebSocket | null = null
let streamId: string | null = null
const reloadAfterDisconnect = new Set<string>()
type Frame = ServerEvent & { seq?: number; position?: number }
let retry = 0
let retryTimer = 0
let wasOpen = false // a socket has been open before: the next open is a reconnect
let failed = 0 // connection attempts that never opened since the last open (the server was down, not a dropped socket)
const terms = new Map<string, TermListener>()

// Server events come in bursts (several agents streaming at once): all that came within ~80 ms are applied together —
// one render instead of one per event.
const pending = new StreamBatch()
let timer: number | null = null
let due = 0
function flush() {
  if (timer !== null) window.clearTimeout(timer)
  timer = null
  const evs = pending.drain()
  batch(() => { for (const ev of evs) apply(ev) })
}

/** The chat on screen (its tab is active), or null. */
function visibleSession(): string | null {
  const active = activeTabOfView(getState())
  return active?.startsWith('s:') ? active.slice(2) : null
}
/** What the person watches or waits for right now: the open chat's stream, a terminal, a job, a notification. */
function urgent(ev: ServerEvent): boolean {
  if (ev.t === 'term' || ev.t === 'term.replay' || ev.t === 'job' || ev.t === 'notify') return true
  const open = visibleSession()
  return !!open && ((ev.t === 'msg' && ev.sessionId === open) || (ev.t === 'session' && ev.session.id === open))
}
function queue(ev: Frame) {
  pending.push(ev)
  // the open chat streams at ~12 renders a second; other agents' events (the sidebar, the panels) twice a second — with
  // five agents writing, the page used to redraw for all of them every 80 ms; a hidden tab every 2 s
  const wait = document.visibilityState !== 'visible' ? 2000 : urgent(ev) ? 80 : 500
  const at = Date.now() + wait
  if (timer !== null && due <= at) return
  if (timer !== null) window.clearTimeout(timer)
  due = at
  timer = window.setTimeout(flush, wait)
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && pending.length) flush() })

export function connect() {
  window.clearTimeout(retryTimer)
  if (getState().authExpired) return
  setState({ conn: 'connecting' })
  const url = new URL(wsUrl())
  url.searchParams.set('streams', '1')
  const ws = new WebSocket(url)
  socket = ws
  let opened = false
  let duringSnapshot: Frame[] | null = []
  ws.onopen = () => {
    opened = true
    const restored = wasOpen && failed > 0
    wasOpen = true
    failed = 0
    setState({ conn: 'open' })
    void refreshState(ws).then((cursor) => {
      if (socket !== ws) return
      if (cursor < 0) { ws.close(4101, 'state unavailable'); return }
      retry = 0
      if (getState().connectionAttempt) setState({ connectionAttempt: 0 })
      for (const ev of duringSnapshot ?? []) {
        if (ev.t === 'agent.models') apply(ev)
        else if (ev.seq === undefined || ev.seq > cursor) queue(ev)
      }
      duringSnapshot = null
      if (cursor >= 0 && restored) toast('Связь с Harness восстановлена', 'ok')
      if (cursor >= 0) void loadRecovery()
    })
    for (const id of terms.keys()) send({ t: 'term.attach', id })
  }
  ws.onmessage = (e) => {
    if (socket !== ws) return
    let ev: Frame | { t: 'streams.ready'; id: string }
    try { ev = JSON.parse(String(e.data)) } catch { return }
    if (ev.t === 'streams.ready') {
      streamId = ev.id
      send({ t: 'streams.limit', ids: [...new Set([...Object.keys(getState().messages), ...loading.keys()])] })
      return
    }
    if (duringSnapshot && ['task', 'task.del', 'session', 'session.del', 'notify', 'workspaces', 'tracker.sync', 'agent.models'].includes(ev.t)) {
      if (duringSnapshot.length >= 4096) { ws.close(4102, 'state resync'); return }
      duringSnapshot.push(ev)
      return
    }
    if (ev.t === 'agent.models') apply(ev)
    else queue(ev)
  }
  ws.onclose = () => {
    if (socket !== ws) return
    flush()
    socket = null
    streamId = null
    for (const id of loading.keys()) reloadAfterDisconnect.add(id)
    loading.clear()
    messageCursors.clear()
    if (!opened) failed++
    setState({ conn: 'closed', connectionAttempt: retry + 1 })
    if (getState().authExpired) return
    // A restarted server rejects our old token: the probe flips authExpired and reconnecting stops making sense.
    if (!opened) api('GET', '/state', undefined, { timeoutMs: 8000 }).catch((e) => { if (e instanceof ApiError && e.status === 401) window.clearTimeout(retryTimer) })
    const delay = Math.min(15000, 500 * 2 ** retry++) * (0.8 + Math.random() * 0.4)
    retryTimer = window.setTimeout(connect, delay)
  }
}

export function reconnectNow() {
  if (socket) return
  retry = 0
  connect()
}

export function send(ev: ClientEvent) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(ev))
}

/** One live view per terminal session. Re-attached automatically after reconnect. */
export function attachTerm(id: string, listener: TermListener) {
  terms.set(id, listener)
  send({ t: 'term.attach', id })
  return () => {
    if (terms.get(id) === listener) terms.delete(id)
    send({ t: 'term.detach', id })
  }
}

/** Restore the snapshot for this socket and return its event cursor, or -1 on failure. */
async function refreshState(ws: WebSocket): Promise<number> {
  try {
    const st = await api<AppState>('GET', '/state', undefined, { timeoutMs: 20_000 })
    if (socket !== ws) return -1
    const sessions = arr(st.sessions)
    const liveIds = new Set(sessions.map((s) => s.id))
    const workspaces = arr(st.workspaces)
    setState((s) => {
      const agents = mergeAgentSnapshot(s.agents, stateAgents(st.agents))
      const agentMeta = { ...s.agentMeta }
      for (const agent of agents) {
        const saved = agentMeta[agent.id]
        if (saved) agentMeta[agent.id] = updateCatalogMeta(saved, agent)
      }
      return {
        loaded: true, executionBudget: st.executionBudget,
        defaultProjectsDir: st.defaultProjectsDir,
        tasks: arr(st.tasks), sessions, workspaces, notifications: arr(st.notifications),
        agents, agentMeta, defaultAgent: st.defaultAgent ?? null,
        shell: st.shell?.command ?? '', shellProfiles: st.shell?.profiles ?? [], integrations: st.integrations ?? { tasks: false, pr: false },
        demo: st.demo === true,
        features: Array.isArray(st.features) ? st.features : [],
        version: st.version ?? null,
        recentFolders: arr(st.recentFolders),
        messages: Object.fromEntries(Object.entries(s.messages).filter(([id]) => liveIds.has(id))),
        transcripts: Object.fromEntries(Object.entries(s.transcripts).filter(([id]) => liveIds.has(id))),
        ...reconcileTabs({ ...s, workspaces }, sessions),
      }
    })
    // Messages may have been missed while disconnected: reload the transcripts we hold.
    for (const id of recentTranscripts) if (!liveIds.has(id)) recentTranscripts.delete(id)
    const reload = new Set([...Object.keys(getState().messages), ...reloadAfterDisconnect])
    reloadAfterDisconnect.clear()
    // Let the visible history use a connection before the inactive tabs do.
    const open = visibleSession()
    if (open && liveIds.has(open) && reload.delete(open)) ensureReload(open)
    for (const id of reload) {
      if (!liveIds.has(id)) continue
      ensureReload(id)
    }
    for (const s of arr(st.sessions)) if (s.kind === 'chat' && s.status === 'running') void loadSubagents(s.id)
    return st.cursor ?? 0
  } catch (e) {
    if (socket === ws) toast(`Не удалось загрузить состояние: ${errorText(e)}`, 'error')
    return -1
  }
}

type MessageFrame = { msg: Message; seq?: number; position?: number }
type LegacyTranscript = Message[] | { items: Message[]; cursor: number }
type PagedTranscript = MessagePage & TranscriptMeta & { cursor: number }
type TranscriptReply = LegacyTranscript | PagedTranscript
const loading = new Map<string, { updates: MessageFrame[]; promise?: Promise<void> }>()
const messageCursors = new Map<string, number>()
const recentTranscripts = new Set<string>()
const TRANSCRIPT_LIMIT = 20
const PAGE_TIMEOUT_MS = 30_000 // cold project histories can take longer than the small receipt reads
const ensureReload = (id: string) => { void loadMessages(id).catch(() => undefined) }

const endpoint = (id: string) => `/sessions/${encodeURIComponent(id)}/messages`
const itemsOf = (value: TranscriptReply) => arr(Array.isArray(value) ? value : value.items)
const isPaged = (value: TranscriptReply): value is PagedTranscript => !Array.isArray(value) && 'offset' in value

export async function fetchMessagePage(id: string, target: PageTarget, signal?: AbortSignal) {
  const snapshot = await api<TranscriptReply>('GET', endpoint(id) + qs({ view: 'page', preview: 1, limit: PAGE_SIZE, ...target }),
    undefined, { timeoutMs: PAGE_TIMEOUT_MS, signal })
  const page = isPaged(snapshot) ? snapshot : legacyPage(itemsOf(snapshot), target)
  if (!page) throw new Error('Сообщение для перехода не найдено.')
  return page
}

export async function searchTranscript(id: string, q: string): Promise<TranscriptSearch> {
  const snapshot = await api<TranscriptSearch | LegacyTranscript>('GET', endpoint(id) + qs({ view: 'search', q }))
  if (!Array.isArray(snapshot) && 'ids' in snapshot) return snapshot
  const needle = q.trim().toLowerCase()
  const matching = itemsOf(snapshot).filter((m) =>
    [m.text, m.question?.text, m.tool?.name].some((text) => text?.toLowerCase().includes(needle)),
  )
  return { ids: matching.slice(0, 500).map((m) => m.id), total: matching.length }
}

export async function loadTranscriptContext(id: string) {
  const snapshot = await api<Message[] | { items: Message[] }>('GET', endpoint(id) + qs({ view: 'context' }))
  if (!Array.isArray(snapshot)) return arr(snapshot.items)
  return snapshot.flatMap((m) => {
    if (m.kind === 'tool' && m.tool) return [{ ...m, tool: { ...m.tool, output: null, progress: undefined, bgShell: undefined } }]
    return ['user', 'error', 'question', 'permission'].includes(m.kind) || m.options?.length ? [m] : []
  })
}

function touchTranscript(id: string) {
  recentTranscripts.delete(id)
  recentTranscripts.add(id)
}

function legacyRefs(items: Message[], id: string) {
  const session = getState().sessions.find((s) => s.id === id)
  const refs = items.filter((m) => pendingMessage(m) || m.tool?.bgShell?.state === 'running')
  if (session?.waitingFor === 'answer') {
    for (let i = items.length - 1; i >= 0; i--) {
      const m = items[i]
      if (m.kind === 'user' && (!m.from || m.from === 'user' || m.from === session.parentId)) break
      if (isHistoryAsk(m)) { refs.push(m); break }
    }
  }
  return refs
}

function acceptMessage(page: Pick<TranscriptMeta, 'first' | 'refs' | 'offset' | 'before'> & { items: Message[] }, ev: MessageFrame) {
  const { msg, position } = ev
  if (page.refs.some((m) => m.id === msg.id) || pendingMessage(msg) || msg.tool?.bgShell?.state === 'running' || isHistoryAsk(msg)) {
    const refs = upsert(page.refs, msg)
    const pinned = (m: Message) => pendingMessage(m) || m.tool?.bgShell?.state === 'running'
    const settled = new Set(refs.filter((m) => !pinned(m)).slice(-20).map((m) => m.id))
    page.refs = refs.filter((m) => pinned(m) || settled.has(m.id))
  }
  if (msg.id === page.first?.id || (!page.first && msg.kind === 'user')) page.first = msg
  if (position !== undefined ? position < page.offset : !!page.before && msg.at < (page.items[0]?.at ?? 0)) return
  const updated = upsert(page.items, msg)
  const trim = Math.max(0, updated.length - PAGE_SIZE)
  page.items = trim ? updated.slice(trim) : updated
  page.offset += trim
  if (trim) page.before = page.items[0].id
}

export function loadMessages(sessionId: string): Promise<void> {
  const previous = loading.get(sessionId)?.promise
  if (previous) {
    if (visibleSession() === sessionId) resumeVisibleHistory()
    return previous
  }
  const request: { updates: MessageFrame[]; promise?: Promise<void> } = { updates: [] }
  loading.set(sessionId, request)
  request.promise = (async () => {
    try {
      const query = qs({ stream: streamId, withCursor: 1, view: 'page', preview: 1, limit: PAGE_SIZE })
      const readPage = () => api<TranscriptReply>('GET', endpoint(sessionId) + query, undefined,
        { timeoutMs: PAGE_TIMEOUT_MS, visibleHistory: () => visibleSession() === sessionId && loading.get(sessionId) === request })
      const snapshot = await readPage().catch(async (err: unknown) => {
        if (!(err instanceof ApiError && err.responseLost)) throw err
        // Keep the stream cursor and pending updates on the original request.
        // A missing history response must never replay a user's message.
        await new Promise(resolve => setTimeout(resolve, 300))
        if (loading.get(sessionId) !== request || visibleSession() !== sessionId ||
            getState().conn !== 'open' || getState().authExpired) throw err
        return readPage()
      })
      if (loading.get(sessionId) !== request) return
      const cursor = Array.isArray(snapshot) ? 0 : snapshot.cursor
      const full = itemsOf(snapshot)
      const window = isPaged(snapshot) ? snapshot : legacyPage(full)!
      const page = {
        items: window.items, offset: window.offset, before: window.before,
        first: isPaged(snapshot) ? snapshot.first : full.find((m) => m.kind === 'user') ?? null,
        refs: isPaged(snapshot) ? snapshot.refs : legacyRefs(full, sessionId),
      }
      for (const ev of request.updates) if (ev.seq === undefined || ev.seq > cursor) acceptMessage(page, ev)
      messageCursors.set(sessionId, cursor)
      touchTranscript(sessionId)
      setState((s) => {
        const { items, ...meta } = page
        const messages = { ...s.messages, [sessionId]: items }
        const transcripts = { ...s.transcripts, [sessionId]: meta }
        while (recentTranscripts.size > TRANSCRIPT_LIMIT) {
          const oldest = [...recentTranscripts].find((id) => id !== visibleSession())
          if (!oldest) break
          recentTranscripts.delete(oldest)
          loading.delete(oldest)
          reloadAfterDisconnect.delete(oldest)
          if (streamId) send({ t: 'streams.unwatch', id: oldest })
          messageCursors.delete(oldest)
          delete messages[oldest]
          delete transcripts[oldest]
        }
        return { messages, transcripts }
      })
    } finally {
      if (loading.get(sessionId) === request) loading.delete(sessionId)
    }
  })()
  return request.promise
}

/** A bounded live tail for chat and status readers. Panels can explicitly request old context. */
export function ensureMessages(sessionId: string) {
  if (getState().messages[sessionId]) { touchTranscript(sessionId); return }
  ensureReload(sessionId)
}

/** Agent-internal sub-agents of a session (read-only registry); live updates come over WS. */
export async function loadSubagents(sessionId: string) {
  if (!hasFeature('subagents')) return
  try {
    const r = await api<{ items: SubAgent[]; problems: string[] }>('GET', `/sessions/${encodeURIComponent(sessionId)}/subagents`)
    setState((s) => ({ subagents: { ...s.subagents, [sessionId]: { items: arr(r?.items), problems: arr(r?.problems) } } }))
  } catch { /* older server or no registry: nothing to show */ }
}

/** A project's worktrees; `enrich` adds dirty/ahead (a git call per worktree, cached on the server) — only for open projects. */
/** Several repositories' worktree lists in one state change (each change redraws the sidebar). */
const worktreeRequests = new Map<string, symbol>()

export async function loadWorktreesOf(workspaceIds: string[], enrich = false) {
  if (!workspaceIds.length) return
  const responses = await Promise.all([...new Set(workspaceIds)].map(async id => {
    const ticket = Symbol()
    worktreeRequests.set(id, ticket)
    try {
      const list = await api<Worktree[]>('GET', '/workspaces/' + encodeURIComponent(id) + '/worktrees' + (enrich ? '?enrich=1' : ''))
      return { id, ticket, list: arr(list) }
    } catch { return { id, ticket, list: null } }
  }))
  const changes: Record<string, Worktree[]> = {}
  for (const { id, ticket, list } of responses) {
    if (worktreeRequests.get(id) !== ticket) continue
    worktreeRequests.delete(id)
    if (!list) continue
    const previous = getState().worktrees[id]
    const byPath = new Map((previous ?? []).map(w => [wtKey(w.path), w]))
    const next = enrich ? list : list.map(w => {
      const old = byPath.get(wtKey(w.path))
      return old && old.head === w.head && old.branch === w.branch && old.available !== false && w.available !== false && w.dirty == null
        ? { ...w, dirty: old.dirty, ahead: old.ahead } : w
    })
    if (!sameJson(previous, next)) changes[id] = next
  }
  if (Object.keys(changes).length) setState(s => ({ worktrees: { ...s.worktrees, ...changes } }))
}

/** A reload equal to what is held changes nothing: a new worktrees object rebuilt the whole sidebar tree on every turn. */
export const sameJson = (a: unknown, b: unknown) => a !== undefined && JSON.stringify(a) === JSON.stringify(b)

export const loadWorktrees = (workspaceId: string, enrich = false) => loadWorktreesOf([workspaceId], enrich)

const startingSince = new Map<string, number>()

/** How long each turn sat in phase «starting» (CLI + MCP cold start); the last three per session are kept. */
function noteStart(s: Session) {
  const was = startingSince.get(s.id)
  if (s.status === 'running' && s.phase === 'starting') { if (!was) startingSince.set(s.id, Date.now()); return }
  if (!was) return
  startingSince.delete(s.id)
  const ms = Date.now() - was
  setState((st) => ({ slowStarts: { ...st.slowStarts, [s.id]: [...(st.slowStarts[s.id] ?? []), ms].slice(-3) } }))
}

function apply(ev: Frame) {
  switch (ev.t) {
    case 'setup.changed':
      setState(s => ({ defaultAgent: ev.defaultAgent, ...(s.settings && { settings: {
        ...s.settings, defaultAgent: ev.defaultAgent, user: { ...s.settings.user, setupDone: ev.done },
      } }) }))
      break
    case 'tracker.sync':
      setState((s) => ({ integrations: { ...s.integrations, ...ev.status } }))
      break
    case 'job':
      applyJobEvent(ev)
      break
    case 'task': {
      setState((s) => ({ tasks: upsert(s.tasks, ev.task) }))
      break
    }
    case 'task.del':
      for (const f of ['title', 'branch', 'description']) saveDraft(`task:${ev.id}:${f}`, null)
      setState((s) => ({ tasks: without(s.tasks, ev.id) }))
      break
    case 'execution.budget':
      setState({ executionBudget: ev.budget })
      break
    case 'session':
      noteStart(ev.session)
      setState((s) => {
        const previous = s.sessions.find((session) => session.id === ev.session.id)
        const sessions = upsert(s.sessions, ev.session)
        return (previous && (previous.cwd !== ev.session.cwd || previous.worktreePath !== ev.session.worktreePath)) || ev.session.continuityRootId
          ? { sessions, ...reconcileTabs(s, sessions) }
          : { sessions }
      })
      if (ev.session.continuityRootId) void loadMessages(ev.session.continuityRootId).catch(() => undefined)
      break
    case 'session.del':
      loading.delete(ev.id)
      reloadAfterDisconnect.delete(ev.id)
      messageCursors.delete(ev.id)
      recentTranscripts.delete(ev.id)
      closeSessionTab(ev.id)
      saveDraft(`scroll:${ev.id}`, null)
      saveDraft(`seen:${ev.id}`, null)
      setState((s) => {
        const messages = { ...s.messages }
        const transcripts = { ...s.transcripts }
        delete transcripts[ev.id]
        const subagents = { ...s.subagents }
        const drafts = { ...s.drafts }
        delete messages[ev.id]
        delete subagents[ev.id]
        delete drafts[ev.id]
        return { sessions: without(s.sessions, ev.id), messages, transcripts, subagents, drafts }
      })
      break
    case 'msg': {
      if (ev.seq !== undefined && ev.seq <= (messageCursors.get(ev.sessionId) ?? 0)) break
      // Keep the live cache current while a refresh is pending. The buffer
      // also lets a successful snapshot replay only frames newer than its cursor.
      loading.get(ev.sessionId)?.updates.push(ev)
      if (getState().messages[ev.sessionId]) {
        setState((s) => {
          const page = { ...s.transcripts[ev.sessionId], items: s.messages[ev.sessionId] }
          acceptMessage(page, ev)
          const { items, ...meta } = page
          return { messages: { ...s.messages, [ev.sessionId]: items }, transcripts: { ...s.transcripts, [ev.sessionId]: meta } }
        })
      }
      break
    }
    case 'notify':
      if (!getState().notifications.some((n) => n.id === ev.n.id)) desktopNotify(ev.n)
      setState((s) => ({ notifications: upsert(s.notifications, ev.n) }))
      break
    case 'agent.models':
      applyAgentCatalog(ev.agent, ev)
      break
    case 'workspaces':
      setState({ workspaces: ev.workspaces })
      break
    case 'subagents':
      setState((s) => ({
        subagents: { ...s.subagents, [ev.sessionId]: { items: ev.items, problems: s.subagents[ev.sessionId]?.problems ?? [] } },
      }))
      break
    case 'worktree.meta': {
      // label, pinned, sleeping, lastError, createdBy…: the full meta of one worktree, in place
      const key = wtKey(ev.path)
      setState((s) => ({
        worktrees: Object.fromEntries(Object.entries(s.worktrees).map(([id, list]) =>
          [id, list.some((w) => wtKey(w.path) === key) ? list.map((w) => (wtKey(w.path) === key ? { ...w, meta: ev.meta } : w)) : list])),
      }))
      break
    }
    case 'sdd':
      // with sessionId: only that chat's plans (the server filters them); without: the whole folder
      setState((s) => ({ sdd: { ...s.sdd, [sddKey(ev.cwd, ev.sessionId)]: normalizePlans(ev.plans) } }))
      break
    case 'term':
    case 'term.replay':
      terms.get(ev.id)?.(ev.data, ev.t === 'term.replay')
      break
  }
}
