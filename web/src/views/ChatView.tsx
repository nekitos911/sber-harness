import { ExecutionDetails } from '../components/chat/ExecutionDetails'
import { QuoteSelection } from '../components/chat/QuoteSelection'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MessageReply } from '../types'
import { MessageSquareText, Minimize2, ArrowDown, ArrowLeft, Bot, Check, Copy, Ellipsis, ExternalLink, FolderOpen, FolderPlus, LayoutList, Search, KeyRound, Link2, LoaderCircle, ShieldCheck, Square, Wrench, X, GitCompareArrows, MessageSquare, PlugZap, RotateCcw, ScrollText, Trash2, TriangleAlert } from 'lucide-react'
import { api, ApiError, errorText, qs, tryApi } from '../api'
import type { TurnEditRow, TurnEditsPage } from '../../../server/turn-edits.js'
import { desktopPanel, closeSessionTab, getDraftContents, getState, navigate, openDialog, openScreen, openSession, openTask, setDraft, setDraftReply, showPanel, sessionContinuityId, toast, useFeature, useStore } from '../store'
import { fetchMessagePage, loadMessages, loadSubagents, searchTranscript, takeSearchHit } from '../ws'
import { isHistoryAsk, mergePages, pageCapacity, PAGE_SIZE, pendingMessage, prefetchEdge, withLiveTail, type MessagePage } from '../lib/transcriptPages'
import { ago, fullTime, normPath, plural } from '../lib/format'
import { isChatTechnicalNote, safeToolText } from '../lib/toolRun'
import { describeSkillActivity, mergeSkillActivity, skillActivity, skillActivityKey, type SkillActivityPage } from '../lib/skillActivity'
import { HookActivity } from '../components/HookActivity'
import { modeShort } from '../lib/agents'
import { useGit } from '../lib/git'
import { useCliLive, useElapsed } from '../lib/live'
import { planDone, useSdd } from '../lib/sdd'
import { loadDraft, saveDraft } from '../lib/draft'
import { VerdictChip } from '../components/panel/VerdictsTab'
import type { Message, Session } from '../types'
import { Loading, Skeleton, StatusIcon, statusText } from '../components/bits'
import { MenuButton, PointMenu, type MenuItem } from '../components/ui/Menu'
import { openFile, REVEAL } from '../components/WorktreeMenu'
import { isMac } from '../lib/keys'
import { Button, Dialog, IconButton, Popover } from '../components/ui'
import { FolderPicker } from '../components/FolderPicker'
import { ReworkPopover } from '../components/board/Rework'
import { ChatLocation } from '../components/chat/ChatLocation'
import { ChatAppearanceButton } from '../components/chat/ChatAppearanceButton'
import { RequestStarters } from '../components/RequestStarters'
import { McpChip } from '../components/chat/ChatMcpPolicy'
import { ChatFailure, RecoveryCompletion, recoveryInHistory } from '../components/chat/ChatFailure'
import { TurnPulls } from '../components/chat/TurnPulls'
import { ChatManagement } from '../components/chat/ChatManagement'
import { OutputRequest, OutputSettings } from '../components/chat/OutputFolder'
import { groupLauncherErrors } from '../lib/errorDiagnostic'
import { ActiveToolTurnContext, CHAT_MODES, ChatModeContext, type ChatMode, ThoughtBlock } from '../components/chat/ToolSteps'
import { confirmedEdit, indexTurnEdits, liveTurnEdits, localEdit, pendingActivity, supplementEdits, transcriptRunningTurn } from '../components/chat/turnItems'
import { MessageItem, PlanDeliveryStatus, SystemNote } from '../components/chat/MessageItem'
import { MailRun, ParticipantLabel } from '../components/chat/ChatMail'
import { CopyTextButton, MessageActions } from '../components/chat/MessageActions'
import { ActivityLine, buildItems, RecordedTurnFiles, StallBanner, TechnicalEvents, ToolRun, TurnFiles, TurnHead } from '../components/chat/Turn'
import { readTurnEditPages } from '../lib/turnEditPages'
import { changeReviewLabel, failedReviewReason, incompleteState, missingReply, needsPullReview, sessionVisualState, workflowStage } from '../lib/sessionState'
import { archiveSession, CLI_LIVE_TIP, dismissSession, NEW_CLI_SESSION_TIP, newCliSession, reconnectMcp, stopSession, StopSessionButton, tryPatchSession, unseenDone, unseenReply, WorkerCloseNotice } from '../lib/sessionActions'
import { canKeepWorker } from '../lib/finishedSubagents'
import { compactionWaitLabel, compressionDetail, isContextCompacting, quietCompactionTurns } from '../components/chat/contextCompaction'
import { CompressionActivity, ContextCommandStatus } from '../components/chat/ContextDivider'
import { Composer } from '../components/chat/Composer'
import { PastedTextChip } from '../components/chat/PastedTextChip'
import { QuestionDock, questionSettled } from '../components/chat/Attention'
import { builtInLabel, participantName, workerName, workerPlan } from '../lib/workerName'
import { duplicateChatLabels } from '../lib/workContext'
import { BRANCH_CHAT_LABEL, BRANCH_CHAT_TIP, canBranchChat, continueInNewChat } from '../lib/sessionActions'
import { coordinatorPlanStatus } from '../lib/planProgress'
import { WorkersPanel } from '../components/chat/WorkersPanel'
import { FindBar } from '../components/chat/FindBar'
import { MessageNavigator } from '../components/chat/MessageNavigator'
import { Markdown } from '../components/Markdown'
import { arrived, cancelOutgoing, deliveryCancelled, deliveryWaitLabel, dismissOutgoing, outboxSessionId, reconcileOutbox, retryOutgoing, skipUnsent, syncOutbox, useOutbox, waitsForPrevious, watchesRouting, type Outgoing } from '../lib/outbox'
import { alreadyRecorded, pendingQueueSend, queueLocation, withoutHeldCopies } from '../lib/chatQueue'
import { showPastes } from '../lib/pastedText'
import { splitAttachments } from '../lib/attachments'
import { modKey } from '../lib/keys'
import { useCompact } from '../lib/useMedia'
import { chatDisplayTitle, descendants } from '../lib/overview'

type ScrollAnchor = { id: string; offset: number }
const PLACEHOLDER = { status: 'idle', phase: null, lastActivityAt: 0 } as Session // hooks run before the session is known
const EMPTY: Message[] = []


export function ChatView({ id, active }: { id: string; active: boolean }) {
  const rootId = useStore((s) => sessionContinuityId(s.sessions, id))
  return <LogicalChatView key={rootId} id={rootId} active={active} />
}

const NO_EDITS: TurnEditRow[] = []

function useEditPages(scope: string, url: string | null, revision: string, active: boolean, connected: boolean, beforePublish: () => void) {
  const [retry, setRetry] = useState(0)
  const request = JSON.stringify([url, revision, retry])
  const [snapshot, setSnapshot] = useState<{ scope: string; request: string; rows: TurnEditRow[]; failed: boolean }>()
  useEffect(() => {
    if (!active || !connected || !url) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)])
    const publish = (rows?: TurnEditRow[]) => {
      if (controller.signal.aborted) return
      beforePublish()
      setSnapshot(old => ({ scope, request, rows: rows ?? (old?.scope === scope ? old.rows : NO_EDITS), failed: !rows }))
    }
    void readTurnEditPages((offset, snapshot) => api<TurnEditsPage>('GET', url + '&offset=' + offset +
      (snapshot ? '&snapshot=' + encodeURIComponent(snapshot) : ''), undefined,
      { signal, timeoutMs: 20_000 }), signal).then(publish, () => publish())
    return () => controller.abort()
  }, [scope, url, request, active, connected, beforePublish])
  const current = snapshot?.scope === scope && snapshot.request === request
  const failed = !!url && connected && current && snapshot.failed
  const note = !url ? undefined : !connected ? 'Нет связи' : failed ? 'Не удалось обновить список' : !current ? 'Загрузка…' : undefined
  return { rows: snapshot?.scope === scope ? snapshot.rows : NO_EDITS, note, failed, retry: () => setRetry(n => n + 1) }
}

function LogicalChatView({ id, active }: { id: string; active: boolean }) {
  const outbox = useOutbox(id)
  const paused = useStore(st => st.executionBudget?.waitReasons?.[id] === 'paused')
  // Keep reconciling pending deliveries even when their tab is hidden.
  const listen = active || outbox.length > 0
  const session = useStore((s) => s.sessions.find((x) => x.id === id), listen)
  const conn = useStore((s) => s.conn)
  const serverBuild = useStore((s) => s.version?.build ?? s.version?.version)
  const compressCommand = useStore((s) => s.agents.find((agent) => agent.id === session?.agent)?.compressCommand) ?? '/compress'
  const messages = useStore((s) => s.messages[id], listen)
  const hasDraft = useStore(s => !!s.drafts[id])
  const repliesOn = useFeature('assistant-reply')
  const excerptsOn = useFeature('reply-excerpt')
  const [reply, setReply] = useState<MessageReply | null>(() => getDraftContents(id).reply)
  const changeReply = useCallback((value: MessageReply | null) => {
    setDraftReply(id, value)
    setReply(value)
    requestAnimationFrame(() => chatRoot.current?.querySelector<HTMLTextAreaElement>('.composer-input')?.focus())
  }, [id])
  const hasTeam = useStore(s => s.sessions.some(child => child.parentId === id && !child.archived), active)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [slowHistory, setSlowHistory] = useState(false)
  const [historyRetry, setHistoryRetry] = useState(0)
  const lastHistoryRetry = useRef(0)
  const meta = useStore((s) => s.transcripts[id], listen)
  const [history, setHistory] = useState<MessagePage | null>(null)
  const [paging, setPaging] = useState(false)
  const [pageError, setPageError] = useState<{ direction: 'before' | 'after'; prefetch: boolean; reason: string } | null>(null)
  const operation = useRef(0)
  const initialScroll = useRef<ScrollAnchor | null | undefined>(undefined)
  if (initialScroll.current === undefined) initialScroll.current = loadDraft<ScrollAnchor>(`scroll:${id}`)
  const [jumpTarget, setJumpTarget] = useState<{ id: string } | null>(null)
  const [log, setLog] = useState<string | null>(null)
  const logPane = useRef<HTMLDivElement>(null)
  const logOpen = log !== null
  useEffect(() => {
    if (!logOpen) return
    const frame = requestAnimationFrame(() => {
      if (logPane.current?.getClientRects().length && !document.querySelector('dialog[open], .popover')) {
        logPane.current.focus({ preventScroll: true })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [logOpen])
  const chatRoot = useRef<HTMLDivElement>(null)
  const focusAfterRecovery = useRef(false)
  const recoveryState = session?.acpRecovery?.state
  useEffect(() => {
    if (!active || recoveryState === 'running' || recoveryState === 'required' || !focusAfterRecovery.current) return
    focusAfterRecovery.current = false
    const target = recoveryState === 'exhausted' ? '[data-recovery-action], .chat-failure-main button' : '.composer-input'
    chatRoot.current?.querySelector<HTMLElement>(target)?.focus()
  }, [active, recoveryState])
  const [find, setFind] = useState(0) // 0: no find bar; each Ctrl+F counts up (the bar's input takes focus again)
  // Ctrl/⌘+F finds in this chat when the focus is in it (or nowhere); elsewhere the key stays the browser's / the panel's
  useEffect(() => {
    if (!active) return
    const on = (e: KeyboardEvent) => {
      if (!modKey(e) || e.code !== 'KeyF' || e.shiftKey || e.altKey) return
      const root = chatRoot.current
      const t = e.target as Node
      if (!root || !(root.contains(t) || (t === document.body && root.getClientRects().length)) || document.querySelector('dialog[open]')) return
      e.preventDefault()
      setFind((n) => n + 1)
    }
    // on document: it runs before the window, where the page-wide find (App) takes what nobody claimed
    document.addEventListener('keydown', on)
    return () => document.removeEventListener('keydown', on)
  }, [active])

  const shownAt = useRef(0) // messages newer than the first render of the transcript fade in; history does not
  if (messages && !shownAt.current) shownAt.current = Date.now()
  const scroller = useRef<HTMLDivElement>(null)
  // Closing an overlay can detach its focused row after the composer has mounted.
  useEffect(() => {
    if (!active) return
    const frame = requestAnimationFrame(() => {
      if (document.activeElement !== document.body || !chatRoot.current?.getClientRects().length) return
      const input = chatRoot.current.querySelector<HTMLTextAreaElement>('.composer-input:not(:disabled)')
      const target = input ?? scroller.current
      target?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [active, id])
  const transcript = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const gesture = useRef(0)
  const scrollPosition = useRef(0)
  const touchY = useRef<number | null>(null)
  const pageRequest = useRef<AbortController | null>(null)
  const cancelPage = useCallback(() => {
    operation.current++
    pageRequest.current?.abort()
    pageRequest.current = null
  }, [])
  const readingDirection = useRef<'before' | 'after'>('before')
  const [atBottom, setAtBottom] = useState(true)
  const [awayFromEnd, setAwayFromEnd] = useState(false)
  const tail = messages ?? EMPTY
  const displayedPage = useMemo(() => history && withLiveTail(history, tail, meta?.refs ?? [], atBottom), [history, tail, meta?.refs, atBottom])
  const list = displayedPage?.items ?? tail
  const before = displayedPage ? displayedPage.before : meta?.before ?? null
  const after = displayedPage?.after ?? null
  const pageRef = useRef<MessagePage>(null)
  pageRef.current = displayedPage ?? { items: list, offset: meta?.offset ?? 0, before, after: null }
  // Capture the current window before the live store can trim its first rows.
  const readHistory = useCallback(() => {
    const page = pageRef.current
    if (page?.items.length) setHistory(old => old ?? page)
    stick.current = false
    setAtBottom(false)
  }, [])
  const placeScroll = useCallback((el: HTMLDivElement, top: number) => {
    el.scrollTop = top
    scrollPosition.current = el.scrollTop
  }, [])
  // Opening (or coming back to) a chat starts at «Новое» when something unread is there, else at the bottom.
  const restored = useRef(false)
  const anchor = useRef<ScrollAnchor | null>(null)
  const viewportAnchor = useRef<ScrollAnchor | null>(null)
  // Keep the summary under the pointer. At the foot reveal just the first lines of the result.
  const expansion = useRef<number | null>(null)
  // Reading history and needing a jump button are different. The button occupies the last 42px.
  const syncEnd = useCallback((el: HTMLDivElement) => {
    const gap = el.scrollHeight - el.clientHeight - el.scrollTop
    setAwayFromEnd(gap > 42)
    if (after || gap > 1 || initialScroll.current) return false
    if (!stick.current) {
      stick.current = true
      viewportAnchor.current = null
      setAtBottom(true)
    }
    return true
  }, [after])
  const seenKey = `seen:${id}`
  // «НОВОЕ» marks what arrived while the chat was not on screen: last read time, taken when it is shown.
  const [mark, setMark] = useState(() => ({ since: loadDraft<number>(seenKey), at: Date.now() }))
  const [wasActive, setWasActive] = useState(active)
  if (active !== wasActive) { // re-shown: a fresh mark, set during render so the first frame already has it
    setWasActive(active)
    if (active) {
      setMark({ since: loadDraft<number>(seenKey), at: Date.now() })
      initialScroll.current ??= viewportAnchor.current
      restored.current = false
    }
  }
  // Folding a tool or resizing the viewport can reveal the last message without firing a scroll event.
  useEffect(() => {
    const el = scroller.current
    if (!active || !el || !transcript.current) return
    let frame = 0
    let scrollbar = -1
    const ro = new ResizeObserver(() => {
      // Changing the composer's width can change the observed viewport height.
      const width = el.offsetWidth - el.clientWidth
      if (width !== scrollbar) {
        scrollbar = width
        cancelAnimationFrame(frame)
        frame = requestAnimationFrame(() => chatRoot.current?.style.setProperty('--chat-scrollbar', scrollbar + 'px'))
      }
      if (expansion.current !== null || !el.clientHeight) return
      if (stick.current && !after && !initialScroll.current) placeScroll(el, el.scrollHeight)
      else if (viewportAnchor.current) {
        const { id, offset } = viewportAnchor.current
        const row = el.querySelector<HTMLElement>(`[data-mid="${CSS.escape(id)}"]`)
        if (row && !row.closest('[inert]')) {
          const delta = row.getBoundingClientRect().top - el.getBoundingClientRect().top - offset
          if (Math.abs(delta) > 1) placeScroll(el, el.scrollTop + delta)
        }
      }
      scrollPosition.current = el.scrollTop
      syncEnd(el)
    })
    ro.observe(el)
    ro.observe(transcript.current)
    return () => { ro.disconnect(); cancelAnimationFrame(frame); expansion.current = null }
  }, [active, session?.id, after, placeScroll, syncEnd])
  // Sending always goes to the bottom, wherever the user had scrolled.
  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== id) return
      const el = scroller.current
      cancelPage()
      viewportAnchor.current = anchor.current = pendingGoto.current = initialScroll.current = null
      expansion.current = null
      setPaging(false)
      if (after) setHistory(null)
      stick.current = true
      setAtBottom(true)
      if (el) placeScroll(el, el.scrollHeight)
    }
    window.addEventListener('harness:sent', on)
    return () => window.removeEventListener('harness:sent', on)
  }, [id, after, placeScroll, cancelPage])

  const subagentsOn = useFeature('subagents')
  const reviveOn = useFeature('revive')
  useEffect(() => { if (active && subagentsOn) void loadSubagents(id) }, [id, active, subagentsOn])

  useEffect(() => {
    if (!active) return
    setLoadError(null)
    setSlowHistory(false)
    if (messages || conn !== 'open') return
    let alive = true
    const restart = historyRetry !== lastHistoryRetry.current
    lastHistoryRetry.current = historyRetry
    // Keep the full cold-read deadline. A slow response is not a failed chat.
    const timer = window.setTimeout(() => setSlowHistory(true), 5000)
    loadMessages(id, { restart }).catch(e => {
      if (alive && !getState().messages[id]) setLoadError(errorText(e))
    }).finally(() => window.clearTimeout(timer))
    return () => { alive = false; window.clearTimeout(timer) }
  }, [id, messages, active, conn, historyRetry])

  const questions = useMemo(() => [...new Map([...(meta?.refs ?? []), ...tail]
    .map((m) => [m.id, m])).values()].filter((m) => m.question?.text && m.question.authority?.kind !== 'coordination' && !questionSettled(m.question)), [meta?.refs, tail])
  // Сотня свёрнутых вызовов может занимать одну строку. Сброс страницы внизу
  // снова показывает верхний маркер и запускает ту же загрузку по кругу.
  useEffect(() => {
    if (!active || !history || !displayedPage || !atBottom || !stick.current || paging) return
    // Сохраняем общую границу с потоком, пока новые сообщения не вытеснили её.
    if (!after && history.items.at(-1)?.id !== list.at(-1)?.id) setHistory(displayedPage)
    else if (after && !history.after) setHistory(null)
  }, [history, displayedPage, list, active, atBottom, after, paging])
  // Keep the composer mounted, but release rendered pages of long transcripts while their tabs are hidden.
  const renderTranscript = active || (!before && !after)
  const idSet = useMemo(() => new Set(list.map((m) => m.id)), [list])
  const detachedRefs = (meta?.refs ?? []).filter((m) => !idSet.has(m.id) &&
    (pendingMessage(m) || (session?.waitingFor === 'answer' && isHistoryAsk(m))))
  useEffect(() => { if (active && conn === 'open') reconcileOutbox(id) }, [id, conn, active])
  const routingPending = outbox.some((o) => outboxSessionId(o) === id && watchesRouting(o))
  useEffect(() => {
    if (!routingPending || !active || conn !== 'open') return
    const timer = window.setInterval(() => reconcileOutbox(id, true), 3500)
    return () => window.clearInterval(timer)
  }, [id, conn, active, routingPending])
  useEffect(() => { if (session) syncOutbox(tail, session) }, [tail, session, outbox])
  // A turn whose answer is complete (turnClosing) reads as finished: no activity line, the header says «Работал».
  const running = session?.status === 'running' && !session.turnClosing
  const compacting = isContextCompacting(session)
  const lastText = list.length ? list[list.length - 1].text.length : 0
  const lastAt = tail.at(-1)?.at ?? 0
  const runningTurn = transcriptRunningTurn(session)
  const activeToolTurn = useMemo(() => runningTurn === null ? null : { sessionId: id, turn: runningTurn }, [id, runningTurn])
  const quietTurns = useMemo(() => {
    const turns = quietCompactionTurns(list, compressCommand)
    // У границы страницы может быть видна только часть хода.
    if (before && list.length) turns.delete(list[0].turn)
    const last = list.at(-1)
    const finished = session?.status === 'idle' || session?.status === 'done'
    if (last && (after || (!finished && !turns.get(last.turn)?.errors.length))) turns.delete(last.turn)
    return turns
  }, [list, compressCommand, before, after, session?.status])
  // Messages that arrive while you watch are not «new»: no mark unless something unread was already there.
  const newSince = mark.since !== null && list.some((m) => m.kind !== 'user' && m.at > mark.since! && m.at <= mark.at) ? mark.since : null
  const [mode, setMode] = useState<ChatMode>(() => {
    const saved = loadDraft<string>(`events:${id}`)
    return saved === 'detailed' || saved === 'diagnostic' ? saved : 'normal'
  })
  const revealError = !!jumpTarget && list.some(m => m.id === jumpTarget.id && m.kind === 'error')
  // During reconciliation the live card already shows the next action.
  // Do not republish every earlier interruption when that check starts.
  const reviewSince = session?.interrupted?.reason === 'unknown_result' ? session.interrupted.at : null
  const visibleQueue = after || session?.archived || session?.continuedTo || session?.userInputRestriction ? undefined : session?.queue
  const displayList = useMemo(() => mode === 'normal' && !revealError
    ? groupLauncherErrors(withoutHeldCopies(list, visibleQueue), reviewSince) : list,
    [list, visibleQueue, mode, revealError, reviewSince])
  const [firstEditTurn, lastEditTurn] = useMemo(() => {
    let first = Infinity, last = -Infinity
    for (const m of list) {
      if (!Number.isSafeInteger(m.turn) || m.turn < 0) continue
      first = Math.min(first, m.turn)
      last = Math.max(last, m.turn)
    }
    return [first, last]
  }, [list])
  const diagnosticEdits = mode === 'diagnostic'
  const editScope = JSON.stringify([id, diagnosticEdits, serverBuild])
  const editAnchor = useRef<ScrollAnchor | null>(null)
  const captureEditAnchor = useRef<() => ScrollAnchor | null>(() => null)
  const beforeEdits = useCallback(() => { editAnchor.current = captureEditAnchor.current() }, [])
  const editUrl = (from: number, to: number, live?: number) =>
    `/sessions/${encodeURIComponent(id)}/turn-edits${qs({ from, to, live, diagnostic: diagnosticEdits ? 1 : undefined })}`
  const historyVersion = useMemo(() => JSON.stringify([runningTurn, session?.turnCount, session?.status, runningTurn === null && meta?.editRevision,
    list.filter(m => m.turn !== runningTurn && confirmedEdit(m)).map(m => [m.sessionId, m.id])]),
    [list, runningTurn, session?.turnCount, session?.status, meta?.editRevision])
  const historyEdits = useEditPages(editScope, Number.isFinite(firstEditTurn) ? editUrl(firstEditTurn, lastEditTurn) : null,
    historyVersion, active, conn === 'open', beforeEdits)
  const live = useMemo(() => liveTurnEdits(tail, id, runningTurn, !!meta?.before, diagnosticEdits, meta?.editRevision),
    [tail, id, runningTurn, meta?.before, diagnosticEdits, meta?.editRevision])
  const liveEdits = useEditPages(editScope, runningTurn !== null && live.cursor ? editUrl(runningTurn, runningTurn, runningTurn) : null,
    live.cursor, active, conn === 'open', beforeEdits)
  // Keep the live snapshot through turn closing until history catches up.
  const liveRows = useMemo(() => liveEdits.rows.filter(r => r.sessionId === id &&
    (r.turn === runningTurn && live.cursor || runningTurn === null && !!historyEdits.note && r.turn === lastEditTurn)),
    [liveEdits.rows, id, runningTurn, live.cursor, historyEdits.note, lastEditTurn])
  const liveFiles = useMemo(() => live.cursor && liveRows.length ? supplementEdits(liveRows, live.msgs) : liveRows,
    [liveRows, live])
  const liveBehind = !!live.cursor && !liveEdits.note && (liveFiles !== liveRows || !liveRows.length && live.msgs.some(localEdit))
  const liveNote = liveBehind ? 'Список ещё не подтверждён' : liveEdits.note
  const projectedEdits = useMemo(() => indexTurnEdits(historyEdits.rows.filter(r => r.turn >= firstEditTurn && r.turn <= lastEditTurn), liveRows, runningTurn),
    [historyEdits.rows, firstEditTurn, lastEditTurn, liveRows, runningTurn])
  const activitySession = active && running && conn === 'open' && !after && !compacting && !session.stalled &&
    !session.stopping && !session.waitingFor && !session.executionQueued && !session.startWait &&
    session.workerLiveness?.state !== 'lost' && session.workerLiveness?.state !== 'unverifiable' ? id : undefined
  const [pollTick, refreshPolls] = useState(0)
  const pending = useMemo(() => activitySession && mode === 'normal' && runningTurn !== null
    ? pendingActivity(displayList, activitySession, runningTurn, Date.now(), !session?.parentId) : null,
    [displayList, activitySession, runningTurn, mode, pollTick, session?.parentId])
  const releaseAt = pending?.releaseAt
  useEffect(() => {
    if (!releaseAt) return
    const timer = window.setTimeout(() => refreshPolls(n => n + 1), Math.max(0, releaseAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [releaseAt, pollTick])
  const items = useMemo(() => buildItems(displayList, runningTurn, newSince, session?.lastActivityAt, quietTurns, session?.compression, mode, projectedEdits, pending?.held),
    [displayList, runningTurn, newSince, session?.lastActivityAt, quietTurns, session?.compression, mode, projectedEdits, pending])
  const latestTurn = tail.at(-1)?.turn
  const waitingTeam = coordinatorPlanStatus(session ?? undefined)
  const cliLive = useCliLive(session ?? PLACEHOLDER) && !!session
  const questionDock = useRef<((messageId: string) => void) | null>(null)
  const showQuestions = !!session && !session.continuedTo && !session.archived && !session.virtual && !cliLive
  const dockedQuestions = useMemo(() => new Set(showQuestions ? questions.map((m) => m.id) : []), [questions, showQuestions])
  const retryPending = !!(session?.startRetryAt || session?.revive?.due)
  // The reader can be on an older page when an unrelated live turn fails.
  // The dock describes that live turn, never an old error from the viewport.
  const lastError = session?.status === 'error' ? (after ? tail : displayList).findLast((m) => m.kind === 'error') : null
  const compactError = !after && !!lastError && quietTurns.has(lastError.turn) && !lastError.action && !lastError.link
    && !session?.acpRecovery && !session?.interrupted && !session?.continuedTo && !retryPending
  const errorToDisplay = lastError && !after ? quietTurns.get(lastError.turn)?.repeats.get(lastError.id) ?? lastError : lastError
  const dockedError = !compactError && (!session?.interrupted?.dismissedAt || session.interrupted.reason === 'unknown_result') && errorToDisplay && jumpTarget?.id !== errorToDisplay.id && !errorToDisplay.action && !errorToDisplay.link ? errorToDisplay : null
  const reconnectOn = useFeature('agent-reconnect')
  const closeFind = useCallback(() => {
    setFind(0)
    chatRoot.current?.querySelector<HTMLTextAreaElement>('.composer-input')?.focus()
  }, [])

  // its answer is seen once the chat is on screen: out of «Ждут вас» (now, or when the browser tab comes back)
  const unseen = !!session && (unseenReply(session) || unseenDone(session))
  useEffect(() => {
    if (!active || !unseen) return
    const look = () => { if (document.visibilityState === 'visible') { const s = getState().sessions.find((x) => x.id === id); if (s) void dismissSession(s) } }
    look()
    document.addEventListener('visibilitychange', look)
    return () => document.removeEventListener('visibilitychange', look)
  }, [active, unseen, id])
  // Read up to here: remembered for the next «НОВОЕ» mark.
  useEffect(() => {
    if (!active || after || !atBottom || !lastAt) return
    const seen = () => { if (stick.current && !document.hidden) saveDraft(seenKey, lastAt) }
    seen()
    document.addEventListener('visibilitychange', seen)
    return () => document.removeEventListener('visibilitychange', seen)
  }, [active, after, atBottom, lastAt, seenKey])
  const divider = items.find(it => it.kind === 'new')?.key
  useEffect(() => {
    const root = scroller.current
    const line = root?.querySelector<HTMLElement>('.new-divider')
    if (!active || !divider || !root || !line) return
    let timer: number | undefined
    const clear = () => {
      window.clearTimeout(timer)
      timer = undefined
      delete line.dataset.read
    }
    const observe = () => {
      if (document.hidden) return clear()
      if (timer !== undefined || !root.clientHeight || line.getBoundingClientRect().top >= root.getBoundingClientRect().bottom) return
      timer = window.setTimeout(() => {
        line.dataset.read = 'true'
        timer = window.setTimeout(() => setMark(old => ({ ...old, since: null })), 380)
      }, 2000)
    }
    const observer = new IntersectionObserver(observe, { root })
    observer.observe(line)
    // A scroll jump can cross the whole marker without producing an intersecting frame.
    root.addEventListener('scroll', observe, { passive: true })
    document.addEventListener('visibilitychange', observe)
    return () => { clear(); observer.disconnect(); root.removeEventListener('scroll', observe); document.removeEventListener('visibilitychange', observe) }
  }, [active, divider])
  // Keep the first visible message in place even if live output changes below it while a page is in flight.
  const readAnchor = (el: HTMLDivElement, inset = 0): ScrollAnchor | null => {
    const top = el.getBoundingClientRect().top + inset
    // The column is in document order. Reading every nested step forces layout of skipped blocks.
    const rows = transcript.current?.children
    if (!rows) return null
    let lo = 0, hi = rows.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (rows[mid].getBoundingClientRect().bottom <= top) lo = mid + 1
      else hi = mid
    }
    for (let i = lo; i < rows.length; i++) {
      const row = rows[i] as HTMLElement
      if (row.dataset.mid) return { id: row.dataset.mid, offset: row.getBoundingClientRect().top - top }
    }
    return null
  }
  captureEditAnchor.current = () => {
    const el = scroller.current
    return el && !stick.current && restored.current && !initialScroll.current ? readAnchor(el) : null
  }
  useLayoutEffect(() => {
    const el = scroller.current
    const saved = editAnchor.current
    editAnchor.current = null
    if (!el || !active || !restored.current || initialScroll.current) return
    if (saved) {
      const element = transcript.current?.querySelector<HTMLElement>(`[data-mid="${CSS.escape(saved.id)}"]`)
      if (element) placeScroll(el, el.scrollTop + element.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.offset)
    } else if (stick.current && !after && expansion.current === null) placeScroll(el, el.scrollHeight)
  }, [projectedEdits, active, after, placeScroll])
  const pendingGoto = useRef<{ id: string; offset?: number } | null>(null)
  const showMsg = (mid: string, offset?: number) => {
    viewportAnchor.current = null
    const el = scroller.current
    const col = transcript.current
    if (!el || !col) return
    let target: HTMLElement | null = null
    for (let i = list.findIndex((m) => m.id === mid); i >= 0 && !target; i--) {
      const row = col.querySelector<HTMLElement>(`[data-mid="${CSS.escape(list[i].id)}"]`)
      if (row && !row.closest('[inert]')) target = row
    }
    if (!target) { placeScroll(el, 0); return }
    const t = target
    const token = operation.current
    const input = gesture.current
    const move = () => {
      if (token !== operation.current || input !== gesture.current || !el.contains(t)) return
      if (t.closest('.tool-steps')) t.scrollIntoView({ block: 'nearest' })
      placeScroll(el, el.scrollTop + t.getBoundingClientRect().top - el.getBoundingClientRect().top - (offset ?? (find ? 54 : 14)))
      viewportAnchor.current = readAnchor(el)
    }
    move()
    // Off-screen message blocks replace their estimated height on the next layout.
    requestAnimationFrame(() => { move(); requestAnimationFrame(move) })
    if (offset === undefined) {
      t.dataset.flash = ''
      window.setTimeout(() => { delete t.dataset.flash }, 1200)
    }
  }
  const jump = async (mid: string, offset?: number) => {
    if (offset === undefined && dockedQuestions.has(mid) && questionDock.current) {
      questionDock.current(mid)
      return
    }
    readHistory()
    restored.current = true
    cancelPage()
    const token = operation.current
    if (list.some((m) => m.id === mid)) {
      setPaging(false)
      pendingGoto.current = { id: mid, offset }
      setJumpTarget({ id: mid })
      return
    }
    setPaging(true)
    setPageError(null)
    const controller = new AbortController()
    pageRequest.current = controller
    try {
      const page = await fetchMessagePage(id, { around: mid }, controller.signal)
      if (token !== operation.current) return
      pendingGoto.current = { id: mid, offset }
      setJumpTarget({ id: mid })
      setHistory(page)
    } catch (e) {
      if (token === operation.current && offset === undefined) toast(errorText(e), 'error')
      if (token === operation.current && offset !== undefined) {
        setHistory(null)
        stick.current = true
        setAtBottom(true)
        if (scroller.current) placeScroll(scroller.current, scroller.current.scrollHeight)
      }
    } finally {
      if (controller === pageRequest.current) pageRequest.current = null
      if (token === operation.current) setPaging(false)
    }
  }
  const jumpRef = useRef(jump)
  jumpRef.current = jump
  const jumpToMessage = useCallback((mid: string) => { void jumpRef.current(mid) }, [])
  const findInHistory = useCallback((query: string, offset: number, signal: AbortSignal) =>
    searchTranscript(id, query, offset, signal), [id])
  useLayoutEffect(() => {
    const target = pendingGoto.current
    const saved = anchor.current
    pendingGoto.current = null
    anchor.current = null
    if (target) showMsg(target.id, target.offset)
    else if (saved) showMsg(saved.id, saved.offset)
  }, [history, jumpTarget]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ sessionId: string; messageId: string }>).detail
      if (d?.sessionId === id) jumpToMessage(d.messageId)
    }
    window.addEventListener('harness:goto', on)
    return () => { cancelPage(); window.removeEventListener('harness:goto', on) }
  }, [id, jumpToMessage, cancelPage])

  useEffect(() => {
    if (active) return
    cancelPage()
    setPageError(null)
    if (history) {
      initialScroll.current = viewportAnchor.current ?? loadDraft<ScrollAnchor>(`scroll:${id}`)
      setHistory(null)
    }
    setPaging(false)
  }, [active, history, id, cancelPage])

  useLayoutEffect(() => {
    if (!active || !messages) return
    const hit = takeSearchHit(id)
    if (hit) {
      initialScroll.current = null
      jumpToMessage(hit)
      return
    }
    if (!initialScroll.current) return
    const saved = initialScroll.current
    initialScroll.current = null
    if (typeof saved.id !== 'string') return
    // On return the anchor is usually already on the page. Restore it before paint without
    // rebuilding the transcript for a jump or marking the last message as read.
    const row = transcript.current?.querySelector<HTMLElement>(`[data-mid="${CSS.escape(saved.id)}"]`)
    if (row && !row.closest('[inert]')) {
      restored.current = true
      readHistory()
      showMsg(saved.id, saved.offset)
      viewportAnchor.current = saved
    } else void jumpRef.current(saved.id, saved.offset)
  }, [active, messages, id, jumpToMessage])

  const persistScroll = (el: HTMLDivElement) => {
    if (el.clientHeight && !initialScroll.current) {
      saveDraft(`scroll:${id}`, stick.current && !after ? null : readAnchor(el))
    }
  }
  const persistRef = useRef(persistScroll)
  persistRef.current = persistScroll
  const scrollTimer = useRef(0)
  useEffect(() => {
    if (!active) return
    const pagehide = () => { if (scroller.current) persistRef.current(scroller.current) }
    window.addEventListener('pagehide', pagehide)
    return () => {
      if (scrollTimer.current) {
        window.clearTimeout(scrollTimer.current)
        scrollTimer.current = 0
        if (active && !initialScroll.current) saveDraft(`scroll:${id}`, viewportAnchor.current)
      }
      window.removeEventListener('pagehide', pagehide)
    }
  }, [active])

  // Follow new output unless the user scrolled up to read.
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || !active || initialScroll.current || after) return
    if (!restored.current && list.length) {
      restored.current = true
      const mark = el.querySelector<HTMLElement>('.new-divider')
      const markTop = mark && el.scrollTop + mark.getBoundingClientRect().top - el.getBoundingClientRect().top
      if (markTop !== null && markTop < el.scrollHeight - el.clientHeight) {
        readHistory()
        placeScroll(el, markTop - 48)
        viewportAnchor.current = readAnchor(el)
        return
      }
      stick.current = true
    }
    if (stick.current && expansion.current === null) placeScroll(el, el.scrollHeight)
  }, [list.length, lastAt, lastText, active, running, id, newSince, after, placeScroll, readHistory])

  // Recheck the next edge when a page loads or a group collapses, even if
  // the viewport no longer has enough content to emit a scroll event.
  const loadEdge = useRef<(direction: 'before' | 'after') => void>(() => {})
  useEffect(() => {
    const root = scroller.current
    const col = transcript.current
    if (!active || (!before && !after) || paging || pageError || !col || !root) return
    const observer = new ResizeObserver(() => {
      const current = pageRef.current
      if (!restored.current || !current || current.after !== after || current.before !== before) return
      const direction = prefetchEdge(current, readingDirection.current, root.scrollHeight, root.clientHeight, root.scrollTop)
      if (direction) loadEdge.current(direction)
    })
    observer.observe(root)
    observer.observe(col)
    return () => observer.disconnect()
  }, [active, before, after, paging, pageError, list.length, session?.id])

  // the chat's right-click menu (hooks before the early return below)
  const [menuAt, setMenuAt] = useState<{ x: number; y: number; messageId?: string } | null>(null)
  const openOn = useFeature('open-file')

  if (!session) return <Loading label="Загрузка сессии…" />
  const canReply = repliesOn && !session.archived && !session.virtual && !session.continuedTo && !session.userInputRestriction
  // Keep the pending submission on the same surface as its server receipt.
  const outgoing = outbox.filter((o) => outboxSessionId(o) === id && (o.cancelling || !arrived(o, tail, session)))
  const pendingQueue = outgoing.filter(o => pendingQueueSend(session, o))

  const toBottom = () => {
    const el = scroller.current
    if (!el) return
    cancelPage()
    pendingGoto.current = anchor.current = initialScroll.current = null
    restored.current = true
    expansion.current = null
    viewportAnchor.current = null
    setPaging(false)
    if (after) setHistory(null)
    setPageError(null)
    stick.current = true
    setAtBottom(true)
    placeScroll(el, el.scrollHeight)
  }

  const showLog = async () => {
    try {
      const res = await api<{ text: string }>('GET', `/sessions/${id}/log`)
      setLog(res.text || 'Лог пуст.')
    } catch (e) {
      setLog(`Не удалось получить лог: ${errorText(e)}`)
    }
  }
  const closeLog = () => {
    setLog(null)
    chatRoot.current?.querySelector<HTMLElement>('.chat-commands [aria-haspopup="menu"]')?.focus({ preventScroll: true })
  }
  const reset = () => newCliSession(session)
  const reconnect = reconnectOn ? () => void reconnectMcp(session) : undefined
  const chatMenu = (): MenuItem[] => {
    const picked = window.getSelection()?.toString() ?? ''
    const message = menuAt?.messageId && messages?.find(m => m.id === menuAt.messageId)
    const body = message && (message.kind === 'assistant' || message.kind === 'user')
      ? splitAttachments(showPastes(message.displayText ?? message.text).text).text : ''
    return [
      ...(picked.trim() ? [{ label: 'Копировать', icon: <Copy />, onSelect: () => copyText(picked, 'выделенное') }] : []),
      ...(body.trim() ? [{ label: 'Копировать сообщение', icon: <Copy />, onSelect: () => copyText(safeToolText(body), 'сообщение') }] : []),
      { label: 'Найти в чате', icon: <Search />, hint: `${isMac ? '⌘' : 'Ctrl'}+F`, onSelect: () => setFind((n) => n + 1) },
      { label: 'Обзор чата', icon: <LayoutList />, onSelect: () => showPanel('overview') },
      { label: 'Изменения', icon: <GitCompareArrows />, onSelect: () => showPanel('changes') },
      ...(reconnect ? [{ label: 'Переподключить MCP', icon: <PlugZap />, divider: true, tip: 'Перезапустить процесс агента: MCP-серверы подключатся заново, контекст чата сохранится', onSelect: reconnect }] : []),
      { label: 'Лог агента', icon: <ScrollText />, divider: !reconnect, onSelect: showLog },
      { label: 'Копировать ID сессии', icon: <Copy />, divider: true, onSelect: () => copyText(session.id, session.id) },
      { label: 'Копировать путь папки', icon: <Copy />, onSelect: () => copyText(session.cwd, session.cwd) },
      ...(openOn ? [{ label: REVEAL, icon: <FolderOpen />, onSelect: () => openFile(session.cwd, 'reveal') }] : []),
      { label: 'Закрыть вкладку', icon: <X />, danger: true, divider: true, hint: `${isMac ? '⌘' : 'Ctrl'}+W`, onSelect: () => closeSessionTab(session.id) },
    ]
  }
  const branchCli = async () => {
    const branch = await tryApi<{ id: string }>('POST', `/sessions/${session.id}/continue-in-new-chat`, { branch: true })
    if (branch?.id) openSession(branch.id)
  }

  const showPage = async (direction: 'before' | 'after', automatic = false, fill = false) => {
    const edge = pageRef.current?.[direction]
    if (!edge || paging || pageRequest.current) return
    const token = ++operation.current
    const controller = new AbortController()
    pageRequest.current = controller
    setPaging(true)
    setPageError(null)
    try {
      const read = () => fetchMessagePage(id, { [direction]: edge }, controller.signal)
      const page = await read().catch(async (err: unknown) => {
        if (controller.signal.aborted || !(err instanceof ApiError && err.responseLost)) throw err
        await new Promise(resolve => setTimeout(resolve, 350))
        if (operation.current !== token || pageRef.current?.[direction] !== edge ||
            getState().conn !== 'open' || getState().authExpired) throw err
        return read()
      })
      const current = pageRef.current
      if (token !== operation.current || !current || current[direction] !== edge) return
      if (direction === 'after' && !page.items.length && !page.after) {
        toBottom()
        return
      }
      const el = scroller.current
      if (!el || !el.clientHeight) return
      const group = readAnchor(el, direction === 'after' ? -el.clientHeight * .5 : el.clientHeight * 1.5)
      const boundary = group ? current.items.findIndex(m => m.id === group.id) : -1
      // Protect the displayed rows, plus a buffer. A page may end halfway
      // through a folded group, so keep its leading id as well.
      const count = current.items.length
      const keep = fill || boundary < 0 ? count : direction === 'after' ? count - boundary : boundary + PAGE_SIZE
      const capacity = pageCapacity(count, page.items.length, el.scrollHeight, el.clientHeight, keep)
      const merged = mergePages(current, page, direction, capacity)
      if (merged[direction] === edge) throw new Error('Не удалось загрузить продолжение истории.')
      const follow = !merged.after && (automatic ? stick.current : direction === 'after')
      const previous = !follow && el ? readAnchor(el) : null
      // When the window rolls forward its old first row may have been
      // evicted. Jumping to that missing row would reload the previous page.
      anchor.current = !follow && direction === 'after' && (!automatic || !merged.items.some(m => m.id === previous?.id))
        ? { id: page.items[0].id, offset: 14 } : previous
      stick.current = follow
      setAtBottom(follow)
      setHistory(merged)
    } catch (e) {
      if (token === operation.current && pageRef.current?.[direction] === edge) {
        setPageError({ direction, prefetch: fill, reason: errorText(e) })
      }
    } finally {
      if (pageRequest.current === controller) pageRequest.current = null
      if (token === operation.current) setPaging(false)
    }
  }

  loadEdge.current = direction => { void showPage(direction, true, true) }

  // Some pages contain only a few collapsed groups. At either edge a wheel
  // gesture can be the only event: the browser has no scroll distance left.
  const browse = (el: HTMLDivElement, delta: number, target?: EventTarget | null) => {
    if (!active || !delta || !el.clientHeight) return
    for (let node = target instanceof Element ? target : null; node && node !== el; node = node.parentElement) {
      if (node.scrollHeight <= node.clientHeight || !['auto', 'scroll'].includes(getComputedStyle(node).overflowY)) continue
      if (delta < 0 ? node.scrollTop > 0 : node.scrollHeight - node.clientHeight - node.scrollTop > 1) return
      if (getComputedStyle(node).overscrollBehaviorY !== 'auto') return
    }
    gesture.current++
    readingDirection.current = delta < 0 ? 'before' : 'after'
    expansion.current = null
    const remaining = el.scrollHeight - el.clientHeight - el.scrollTop
    const preload = Math.min(el.clientHeight * .6, 750)
    if (delta < 0) {
      if (!before && el.scrollHeight <= el.clientHeight) return
      if (stick.current) {
        readHistory()
        viewportAnchor.current = readAnchor(el)
      }
      if (before && el.scrollTop <= preload && !pageError) void showPage('before', true)
    } else if (after) {
      if (remaining <= preload && !pageError) void showPage('after', true)
    } else if (remaining <= 1 && !stick.current) {
      toBottom()
    }
  }

  const fresh = !hasTeam && !loadError && !session.externalSessionId && !list.length && !session.turnCount && !session.queued && session.status === 'idle' &&
    !session.parentId && !session.virtual && !session.archived && !cliLive && !session.continuedTo && !session.taskId &&
    !session.userInputRestriction && !session.orchestrationPlan && !session.interrupted && !session.waitingFor && !session.workRoute
  const historyRecovery = recoveryInHistory(session)
  const reviewFailure = active && failedReviewReason(session)
  const noticeOnly = session.interrupted?.noticeOnly
  const modelActionVisible = !after && session.modelBlocked && lastError?.action === 'pick-model' &&
    !session.acpRecovery && !session.interrupted && !session.continuedTo && !retryPending
  const failure = noticeOnly || modelActionVisible ? null : <ChatFailure key={['failure', id, session.acpRecovery?.attemptId, session.acpRecovery?.state, session.interrupted?.at].join(':')}
    session={session} active={active} summary={dockedError ? errorLine(session, [dockedError]) : lastError ? 'Причина сбоя указана в истории чата.' : errorLine(session, tail)} errorMessage={dockedError}
    reviveOn={reviveOn} reconnect={reconnect} reset={reset} onRecoveryStart={() => { focusAfterRecovery.current = true }} />
  return (
    <ChatModeContext.Provider value={mode}><ActiveToolTurnContext.Provider value={activeToolTurn}><div className="chat" ref={chatRoot} data-new={fresh || undefined} data-find={find > 0 || undefined}>
      <ChatHeader active={active} mode={mode} onMode={(value) => { setMode(value); saveDraft(`events:${id}`, value) }} session={session} cliLive={cliLive} showStop={!!session.continuedTo || !!session.archived || !!session.virtual || cliLive}
        onLog={showLog} onReset={reset} onReconnect={reconnect} onDelete={() => openDialog({ kind: 'session-delete', id })} />
      {reviewFailure && <div className="worker-close-notice" role="status">
        <span><strong>Ревью не принято.</strong> {safeToolText(reviewFailure)}</span>
      </div>}
      {active && canKeepWorker(session) && <WorkerCloseNotice session={session} hasDraft={hasDraft || !!reply} />}
      <SddStrip cwd={session.cwd} sessionId={session.id} />
      {session.workRoute?.state === 'selection_required' && !session.workRoute.questionId && <ResumeChoices route={session.workRoute} />}
      {session.workRoute?.targetId && <button type="button" className="btn btn-ghost"
        onClick={() => { if (session.workRoute?.targetId) openSession(session.workRoute.targetId) }}>
        {session.workRoute.completed ? 'Открыть принятый результат' : 'Открыть продолженную работу'}
      </button>}
      {log !== null && (
        <div className="chat-log" ref={logPane} tabIndex={0} role="region" aria-label="Лог агента"
          onKeyDown={e => {
            if (e.key !== 'Escape') return
            e.stopPropagation()
            e.preventDefault()
            closeLog()
          }}>
          <div className="row"><strong>Лог агента (stderr)</strong><span className="grow" /><button type="button" className="btn btn-ghost btn-sm" onClick={closeLog}>Скрыть</button></div>
          <pre>{log}</pre>
        </div>
      )}

      {/* its own row above the find bar's anchor: the bar never covers the find bar or the messages */}
      {active && find > 0 && <FindBar root={transcript} focusKey={find} search={findInHistory} jump={jumpToMessage} onClose={closeFind} />}
      <PointMenu at={menuAt} onClose={() => setMenuAt(null)} items={menuAt ? chatMenu() : []} label="Чат" />
      {active && canReply && excerptsOn && !menuAt && <QuoteSelection root={transcript} messages={list} onReply={changeReply} />}
      {/* right click in the chat (as in Orca): an inner card with its own menu (a file) has handled it already */}
      <div className="chat-scroll" ref={scroller} tabIndex={-1}
        onWheelCapture={e => { if (!e.ctrlKey && !e.shiftKey) browse(e.currentTarget, e.deltaY, e.target) }}
        onTouchStartCapture={e => { touchY.current = e.touches.length === 1 ? e.touches[0].clientY : null }}
        onTouchMoveCapture={e => {
          const y = e.touches.length === 1 ? e.touches[0].clientY : null
          if (y !== null && touchY.current !== null) browse(e.currentTarget, touchY.current - y, e.target)
          touchY.current = y
        }}
        onKeyDown={e => {
          if (e.defaultPrevented || (e.target as Element).closest('input, textarea, [contenteditable]')) return
          if (['ArrowUp', 'PageUp', 'Home'].includes(e.key)) browse(e.currentTarget, -1, e.target)
          if (['ArrowDown', 'PageDown', 'End'].includes(e.key)) browse(e.currentTarget, 1, e.target)
        }}
        onPointerDownCapture={() => { gesture.current++ }}
        onClickCapture={e => {
          const el = e.currentTarget
          expansion.current = null
          const button = (e.target as Element).closest<HTMLElement>('.disclosure-toggle, .technical-plan-head, .turn-files-head, .chat-recovery-disclosure, .chat-mail-toggle, summary')
          if (!button || !el.contains(button)) return
          const rect = button.getBoundingClientRect()
          const box = el.getBoundingClientRect()
          const opening = button.tagName === 'SUMMARY' ? !button.closest('details')?.open : button.ariaExpanded === 'false'
          const reading = button.closest('.turn-files, .ask-history')
          // A plan only needs room for its first step. Keep the header under
          // the pointer when the step is already going to fit.
          const preview = button.matches('.technical-plan-head') ? 48 : 96
          const room = reading ? Math.min(350, el.clientHeight * .65) : Math.min(preview, el.clientHeight * .25)
          const reveal = opening && !after && (reading || stick.current)
            ? Math.max(0, room - (box.bottom - rect.bottom)) : 0
          const offset = rect.top - box.top - reveal
          const top = el.scrollTop
          // Measure the final layout once, including folds that do not resize a short chat.
          // A newer gesture, another disclosure or a tab change takes precedence.
          const frame = requestAnimationFrame(() => {
            if (expansion.current !== frame) return
            expansion.current = null
            if (!el.isConnected || !el.clientHeight) return
            if (el.contains(button) && el.scrollTop === top) {
              const delta = button.getBoundingClientRect().top - el.getBoundingClientRect().top - offset
              if (Math.abs(delta) > 1) placeScroll(el, top + delta)
            }
            scrollPosition.current = el.scrollTop
            if (!syncEnd(el) && stick.current) readHistory()
            viewportAnchor.current = stick.current && !after ? null : readAnchor(el)
          })
          expansion.current = frame
        }}
        onScroll={(e) => {
        const el = e.currentTarget
        if (!active || !el.clientHeight || expansion.current !== null) return
        const delta = el.scrollTop - scrollPosition.current
        scrollPosition.current = el.scrollTop
        if (delta) browse(el, delta)
        syncEnd(el)
        viewportAnchor.current = stick.current && !after ? null : readAnchor(el)
        window.clearTimeout(scrollTimer.current)
        scrollTimer.current = window.setTimeout(() => {
          scrollTimer.current = 0
          if (el.isConnected) persistRef.current(el)
        }, 180)
      }}
        onContextMenu={(e) => {
          const target = e.target as HTMLElement
          if (e.defaultPrevented || target.closest('a, input, textarea')) return
          e.preventDefault()
          setMenuAt({ x: e.clientX, y: e.clientY, messageId: target.closest<HTMLElement>('.msg-wrap[data-mid]')?.dataset.mid })
        }}>
        <div className="chat-col" ref={transcript} role="log" aria-live="polite" aria-relevant="additions">
          {!messages && !fresh && (conn !== 'open'
            ? <p className="muted" role="status">Загрузим историю после восстановления связи.</p>
            : loadError || slowHistory
              ? <div className="empty chat-history-load">
                <p role="status">{loadError ? 'Не удалось загрузить историю: ' + loadError
                  : 'История загружается дольше обычного. Можно подождать или запросить её снова.'}</p>
                <button type="button" className="btn" onClick={() => setHistoryRetry(n => n + 1)}>Повторить загрузку</button>
              </div>
              : <Skeleton key={id} rows={6} label="Загрузка истории…" />)}

          {messages && !list.length && hasTeam && !session.orchestrationPlan && <div className="chat-team-start">
            <Bot aria-hidden /><span>Исполнители запущены без сообщения в этом чате.</span>
            <button type="button" className="link-btn" onClick={() => showPanel('overview')}>Открыть команду</button>
          </div>}
          {messages && !list.length && (session.virtual || session.archived || cliLive) &&
            <div className="empty chat-empty"><h2>Сообщений пока нет</h2></div>}
          {detachedRefs.filter((m) => !dockedQuestions.has(m.id)).map((m) => <MessageItem key={m.id} m={m} />)}
          {before && (
            <button type="button" className="btn btn-ghost btn-sm chat-older" disabled={paging}
              data-tip={pageError?.direction === 'before' ? pageError.reason : undefined}
              onClick={() => void showPage('before')}>
              {paging ? 'Загрузка…' : pageError?.direction === 'before' && !pageError.prefetch
                ? 'Повторить загрузку ранних сообщений' : 'Показать ранее'}
            </button>
          )}
          {renderTranscript && items.map((it) => {
            switch (it.kind) {
              case 'mail': return <MailRun key={it.key} target={it.target} msgs={it.msgs}
                reveal={it.msgs.some(m => m.id === jumpTarget?.id) ? jumpTarget?.id : undefined}>
                {it.msgs.map(m => <MessageItem key={m.id} m={m} fresh={m.at > shownAt.current} reply={canReply ? changeReply : undefined} />)}
              </MailRun>
              case 'msg': return dockedError?.id === it.m.id || dockedQuestions.has(it.m.id) ? null :
                <MessageItem key={it.key} m={it.m} stopDetails={it.stopDetails}
                  reply={canReply ? changeReply : undefined} until={it.until} count={it.count}
                  fresh={it.m.at > shownAt.current && !(it.m.kind === 'user' && it.m.clientMessageId)} />
              case 'technical': return <TechnicalEvents key={it.key} msgs={it.msgs} diagnostic={mode === 'diagnostic'}
                reveal={it.msgs.some((m) => m.id === jumpTarget?.id) ? jumpTarget?.id : undefined} />
              case 'thoughts': return <div key={it.key} className="thought-run" data-mid={it.key}>
                <ThoughtBlock m={it.msgs[0]} continuation={it.msgs.length > 1 ? it.msgs.slice(1) : undefined} until={it.until}
                  reveal={it.msgs.some((message) => message.id === jumpTarget?.id) ? jumpTarget?.id : undefined} />
              </div>
              case 'tools': return <ToolRun key={`${it.key}:${mode}`} anchor={it.anchor} msgs={it.msgs} cwd={session.cwd}
                live={it.msgs[0].sessionId === session.id && it.msgs[0].turn === runningTurn}
                growing={it.growing && !after && it.msgs[0].sessionId === session.id}
                fresh={it.msgs[0].at > shownAt.current} reveal={jumpTarget && it.msgs.some((m) => m.id === jumpTarget.id) ? jumpTarget : null} />
              case 'head': return <TurnHead key={it.key} start={it.start} end={it.end} />
              case 'files': return it.turn === runningTurn && it.msgs.at(-1)?.sessionId === id ? null :
                <div key={it.key} className={!after && it.turn === latestTurn ? 'latest-turn-files' : undefined}>
                <TurnFiles msgs={it.msgs} cwd={session.cwd} scopeNote={historyEdits.note} /></div>
              case 'recorded-files': return it.turn === runningTurn && it.rows[0]?.sessionId === id ? null :
                <div key={it.key} className={!after && it.turn === latestTurn ? 'latest-turn-files' : undefined}>
                <RecordedTurnFiles rows={it.rows} cwd={session.cwd} sessionId={id} scopeNote={historyEdits.note} /></div>
              case 'new': return <div key={it.key} className="new-divider" role="separator" aria-label="Новые сообщения"><span>Новое</span></div>
              case 'compacted': return <ContextCommandStatus key={it.key} id={it.id} result={it.result} />
              case 'recovery': return <RecoveryCompletion key={it.key} message={it.m} />
            }
          })}
          {renderTranscript && (historyEdits.failed || historyEdits.note && conn !== 'open') && <small className="muted" role="status">
            {conn !== 'open' ? 'Обновим список изменений после подключения.' : <>
              Не удалось загрузить список изменений.{' '}
              <button type="button" className="link" onClick={historyEdits.retry}>Повторить</button>
            </>}
          </small>}
          {after && pageError?.direction === 'after' && <div className="chat-older">
            <button type="button" className="btn btn-ghost btn-sm" disabled={paging}
              data-tip={pageError.reason}
              onClick={() => void showPage('after')}>
              Повторить загрузку следующих сообщений
            </button>
          </div>}
          {!after && !compacting && session.queue?.filter(q => queueLocation(session, q, paused) === 'chat' &&
            !alreadyRecorded(q, tail)).map(q =>
            <MessageItem key={q.id} m={{ ...q, kind: 'user', sessionId: session.id, turn: session.turnCount ?? 0, tool: null, deliveryState: 'queued' }} />)}
          {!after && outgoing.filter(o => !pendingQueue.includes(o)).map((o) => <OutgoingItem key={o.id} o={o} cwd={session.cwd} compacting={compacting} />)}
          {!after && compacting && !session.stopping && <div className="chat-compacting" role="status">
            <Minimize2 aria-hidden /><CompressionActivity session={session} />
          </div>}
          {running && session.phase === 'auth' && <AuthCard session={session} messages={tail} />}
          {!after && historyRecovery && failure}
          {!after && noticeOnly && messages && !list.some(m => m.turn === session.turnCount && m.systemInfo === 'operation-review') &&
            <SystemNote text="⚠ Результат действия не подтверждён. Перед повтором проверьте, что успело выполниться." />}
        </div>
      </div>

      {active && !find && messages && <MessageNavigator key={id} id={id} scroller={scroller} list={list} tail={tail} latest={!after} jump={jumpToMessage} />}
      <div className="chat-bottom">
        {(after || !atBottom && awayFromEnd) && (
          <button type="button" className="to-bottom" aria-label="К последнему сообщению" data-tip="К последнему сообщению" onClick={toBottom}>
            <ArrowDown aria-hidden />
          </button>
        )}
        <div className="chat-col">
          {sessionVisualState(session) === 'stalled' && <StallBanner session={session} />}
          {session.nativeWorkflow?.missingResource && session.nativeWorkflow.warning && <div className="chat-alert chat-stall" role="status">
            <TriangleAlert aria-hidden /><span>{session.nativeWorkflow.warning} Проверьте установку команд в настройках инструментов.</span>
            <button type="button" className="link-btn" onClick={() => openScreen('settings')}>Настройки</button>
          </div>}
          <SlowStartHint session={session} />
          {active && runningTurn !== null && <div key={runningTurn} className="latest-turn-files live-turn-files">
            {liveRows.length ? <RecordedTurnFiles rows={liveFiles} cwd={session.cwd} sessionId={id} scopeNote={liveNote} /> :
              live.msgs.length ? <TurnFiles msgs={live.msgs} cwd={session.cwd} scopeNote={liveNote} /> : null}
            {(liveEdits.failed || liveBehind) && <small role="status" className="muted">Не удалось сверить изменения за ход.{' '}
              <button type="button" className="link" onClick={liveEdits.retry}>Повторить</button>
            </small>}
          </div>}
          {!historyRecovery && ((session.continuedTo || session.acpRecovery || session.startBlocked === 'reconciliation' || retryPending ||
            (session.interrupted && (!session.interrupted.dismissedAt || session.interrupted.reason === 'unknown_result') && !running) ||
            (session.status === 'error' && !session.interrupted && !compactError)) ? (
            failure
          ) : active && (!compacting || session.stopping || session.waitingFor || after) && !(session.executionQueued && session.queue?.some(q => queueLocation(session, q, paused) === 'queue')) && (running || session.turnClosing || session.executionQueued || session.startWait || session.waitingFor ||
            session.stopping || !!session.bgShells?.length || waitingTeam)
            ? <div className="chat-activity-slot"><ActivityLine session={session} list={tail} runningTurn={runningTurn} waitingTeam={waitingTeam} /></div> : null)}
          {(noticeOnly || !needsPullReview(session) || historyRecovery && !!after) && <TurnPulls session={session} active={active} />}
          {showQuestions && <QuestionDock key={id} ref={questionDock} sessionId={id} questions={questions} />}
          {session.chatManagement?.state === 'pending' && !session.archived &&
            <ChatManagement key={session.chatManagement.id} sessionId={id} proposal={session.chatManagement} />}
          {session.outputProposal && !session.archived && <OutputRequest key={session.outputProposal.id} session={session} />}
          {active && <WorkersPanel sessionId={id} chatRoot={chatRoot} />}
          {session.continuedTo ? null : session.virtual ? (
            <VirtualChatContact session={session} />
          ) : session.archived ? (
            <div className="virtual-bar">
              <span>Чат в архиве: только чтение.</span>
              <button type="button" className="btn btn-sm" onClick={() => void archiveSession(session, false)}>Вернуть из архива</button>
            </div>
          ) : session.userInputRestriction ? (
            <div className="virtual-bar" role="status">{session.userInputRestriction}</div>
          ) : <>
            {cliLive && <div className="virtual-bar" role="status">
              <span>История внешнего CLI. Состояние его процесса неизвестно. Сообщения сохраняются в очереди до передачи управления.</span>
              <button type="button" className="btn btn-sm" onClick={() => void branchCli()}>Ответвить чат</button>
            </div>}
            {fresh && !hasDraft && !outgoing.length && <div className="chat-starters"><RequestStarters choose={text => {
              if (getState().drafts[id]) return
              setDraft(id, text)
              requestAnimationFrame(() => {
                const field = chatRoot.current?.querySelector<HTMLTextAreaElement>('.composer-input')
                field?.focus()
                field?.setSelectionRange(text.length, text.length)
              })
            }} /></div>}
            <Composer session={session} active={active} reply={repliesOn ? reply : null} onReply={changeReply} pendingQueue={pendingQueue} />
          </>}

          <ChatLocation session={session} />
        </div>
      </div>
    </div></ActiveToolTurnContext.Provider></ChatModeContext.Provider>
  )
}

/** Above the transcript: the chat's original task in one line; unfolded (remembered per chat) its whole text. */
function FirstMessage({ sessionId }: { sessionId: string }) {
  const first = useStore(s => s.transcripts[sessionId]?.first)
  const cwd = useStore(s => s.sessions.find(session => session.id === sessionId)?.cwd ?? '')
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  if (!first) return null
  const body = open && splitAttachments(showPastes(first.displayText ?? first.text).text)
  return <>
    <IconButton ref={button} size="sm" label="Первое сообщение" icon={<MessageSquareText />}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)} />
    {body && <Popover anchor={button} open onClose={() => setOpen(false)} placement="bottom-start" role="dialog" label="Первое сообщение" className="chat-first">
      <header><strong>Первое сообщение</strong><span className="grow" /><CopyTextButton text={first.displayText ?? first.text} /><IconButton size="sm" label="Закрыть" icon={<X />} onClick={() => setOpen(false)} /></header>
      <div className="chat-first-text" tabIndex={0}><Markdown text={body.text} files={{ cwd, paths: body.paths }} /></div>
    </Popover>}
  </>
}

function ResumeChoices({ route }: { route: NonNullable<Session['workRoute']> }) {
  const available = useStore((s) => s.sessions)
  const rows = route.candidates ?? []
  if (!rows.length) return null // the server's note already explains the unmatched query
  return (
    <section className="resume-choices" aria-label="Варианты продолжения">
      <strong>Варианты продолжения</strong>
      {rows.map((choice) => {
        const sessionId = sessionContinuityId(available, choice.sessionId)
        const session = available.find((entry) => entry.id === sessionId)
        const context = [choice.workspaces.map((ws) => ws.name).join(', '),
          choice.lastActivityAt ? ago(choice.lastActivityAt) : '', choice.confirmed === false ? 'Область Git не подтверждена' : ''].filter(Boolean).join(' · ')
        return (
          <button type="button" className="btn btn-ghost resume-choice" disabled={!session || session.archived} key={choice.sessionId}
            onClick={() => openSession(sessionId)}>
            <MessageSquare aria-hidden />
            <span className="resume-choice-content">
              <span>{choice.title}</span>
              {context && <small className="muted">{context}</small>}
            </span>
          </button>
        )
      })}
    </section>
  )
}

/** A message on its way (or refused): the person's bubble at once, «Отправляется…», else the error and «Повторить». */
function OutgoingItem({ o, compacting, cwd }: { o: Outgoing; compacting: boolean; cwd: string }) {
  const pasted = showPastes(o.text)
  const { text: raw, paths } = splitAttachments(pasted.text)
  const text = pasted.refs.length && raw.trim() === '«Вставленный текст»' ? '' : raw
  const attachments = !!(paths.length || pasted.refs.length)
  const routedDelivery = useStore((s) => s.features.includes('routed-delivery'))
  const target = useStore((s) => o.targetId && s.sessions.find((session) => session.id === sessionContinuityId(s.sessions, o.targetId!)))
  const elsewhere = target && target.id !== outboxSessionId(o)
  const waitsForCompaction = target ? isContextCompacting(target) : compacting
  const stopped = o.receipt?.turnOutcome === 'stopped_by_user' && o.routingStatus !== 'unknown_delivery'
  const routingText = stopped ? 'Сообщение принято · ход остановлен пользователем'
    : o.routingStatus === 'pending' ? 'Принимаем сообщение…'
    : o.routingStatus === 'selection_required' ? o.routingReason ?? 'Уточните, какую работу продолжить'
      : o.routingStatus === 'interrupted' ? 'Выбор чата прервался до отправки'
        : o.routingStatus === 'rejected' ? 'Маршрут отклонён'
          : o.routingStatus === 'unknown_delivery' ? 'Исход передачи по маршруту неизвестен · требуется сверка'
            : o.routingStatus === 'routed' && !o.receipt ? 'Обработан выбор чата'
              : o.legacyAccepted ? 'Сервер принял запрос' : null
  const verifying = o.checking === 'receipt' && !o.receipt && !o.routingStatus
  const restoredAt = o.restored && o.createdAt && Number.isFinite(new Date(o.createdAt).getTime())
    ? fullTime(o.createdAt) : null
  const canRepeat = routedDelivery && !o.routingStatus && !o.receipt
  const behind = waitsForPrevious(o)
  const checkLabel = o.localOnly ? 'Отправить' : canRepeat ? 'Проверить и повторить' : 'Проверить приём'
  const notReceived = o.receipt?.state === 'not_received'
  const savedNote = o.receipt?.planDelivery === 'note'
  const needsCheck = !stopped && !notReceived && !savedNote && (!!o.error || o.receipt?.state === 'unknown_delivery' || o.routingStatus === 'unknown_delivery')
  const viaMcp = o.receipt?.via === 'mcp'
  const cancelled = deliveryCancelled(o)
  const canCancel = !cancelled && !viaMcp && !elsewhere && !o.legacyAccepted && o.routingStatus !== 'unknown_delivery' &&
    o.receipt?.state === 'queued' && !o.receipt.coordinatorAccepted
  return (
    <div className="msg-wrap msg-out" data-kind="user" data-failed={!!o.error || undefined}>
      <div className="msg msg-user">
        {pasted.refs.map((clip) => <PastedTextChip key={clip.owner + ':' + clip.id} clip={clip} />)}
        {(text || paths.length > 0) && <Markdown text={text} files={paths.length ? { cwd, paths } : undefined} />}
      </div>
      {o.receipt && <PlanDeliveryStatus {...o.receipt} />}
      {!notReceived && !savedNote && (o.localOnly || o.checking || o.cancelling || cancelled || o.error || routingText || o.receipt?.state === 'unknown_delivery' || o.receipt?.state === 'queued' && o.wait) && <div className="msg-out-state">
        {o.checking || o.cancelling ? <LoaderCircle className="spinner" aria-hidden /> : o.error && <TriangleAlert aria-hidden />}
        <span role="status">{restoredAt && !cancelled && <>Сообщение от {restoredAt}. </>}
          {o.cancelling ? 'Проверяем отмену…' : cancelled ? 'Сообщение отменено до передачи'
          : o.localOnly ? (behind ? 'Ждёт предыдущего сообщения' : 'Сохранено в этом окне')
          : o.error ?? routingText ?? (o.receipt
          ? o.receipt.state === 'queued' ? (waitsForCompaction ? compactionWaitLabel : deliveryWaitLabel(o.wait))
            : o.receipt.state === 'unknown_delivery' ? 'Исход передачи неизвестен · требуется сверка'
              : o.receipt.state === 'dispatching' ? (viaMcp ? 'Ждём подтверждения доставки через инструмент Harness' : 'Принято сервером · готовится передача')
                : o.receipt.state === 'completed' ? (viaMcp ? 'Доставлено в текущем ходе' : 'Ход с сообщением завершён') : 'CLI начал обработку'
          : verifying ? 'Проверяем приём сообщения…' : 'Отправляем…')}</span>
      </div>}
      <MessageActions at={o.createdAt}>
        {text.trim() && <CopyTextButton text={text} what={attachments ? 'текст без вложений' : undefined}
          label={attachments ? 'Скопировать текст без вложений' : undefined} />}
        {elsewhere && <IconButton size="sm" label="Открыть чат назначения" icon={<ExternalLink />} onClick={() => openSession(target.id)} />}
        {!cancelled && !behind && (o.localOnly || needsCheck) && !o.legacyAccepted && !o.checking && !o.cancelling && (
          <button type="button" className="btn btn-sm msg-check" aria-label={checkLabel} onClick={() => void retryOutgoing(o.id)}
            data-tip={o.localOnly ? 'Отправить сохранённое сообщение' : canRepeat ? 'Повтор с тем же ID только при подтверждённом отсутствии сообщения на сервере' : 'Проверить доставку без повторной отправки'}>
            <RotateCcw aria-hidden />{checkLabel}
          </button>
        )}
        {!cancelled && !o.checking && (o.localOnly || o.error && !o.receipt && !o.routingStatus && !o.legacyAccepted) && (
          <IconButton size="sm" label={o.localOnly ? 'Отменить отправку' : 'Проверить и снять с отправки, если сообщение не принято'} icon={<X />} onClick={() => void skipUnsent(o.id)} />
        )}
        {(stopped || cancelled || o.legacyAccepted || notReceived || o.receipt?.state === 'completed' ||
          o.routingStatus === 'routed' && !o.receipt && !o.checking) && (
          <IconButton size="sm" label="Скрыть статус доставки" icon={<X />} onClick={() => dismissOutgoing(o.id)} />
        )}
        {canCancel && <IconButton size="sm" label="Отменить до передачи" icon={<X />} disabled={o.cancelling} onClick={() => void cancelOutgoing(o.id)} />}
      </MessageActions>
    </div>
  )
}

const copyText = (text: string, what: string) => void navigator.clipboard.writeText(text).then(() => toast(`Скопировано: ${what}`, 'ok'), () => toast('Буфер обмена недоступен', 'error'))

function ChatHeader({ active, mode, onMode, session, cliLive, showStop, onLog, onReset, onReconnect, onDelete }: {
  active: boolean
  mode: ChatMode; onMode: (mode: ChatMode) => void; session: Session; cliLive: boolean; showStop: boolean; onLog: () => void; onReset: () => void; onReconnect?: () => void; onDelete: () => void
}) {
  const changed = useGit(session.cwd)?.status?.files.filter((f) => !f.service).length ?? 0
  const compact = useCompact()
  const panelOpen = useStore((s) => compact ? s.panelOverlay : desktopPanel(s))
  const dirsOn = useFeature('include-dirs')
  const reworkOn = useFeature('rework')
  const bindOn = useFeature('bind-task')
  const [reworkOpen, setReworkOpen] = useState(false)
  const [dirsOpen, setDirsOpen] = useState(false)
  const [outputOpen, setOutputOpen] = useState(false)
  const [techOpen, setTechOpen] = useState(false)
  const moreAnchor = useRef<HTMLDivElement>(null)
  const task = useStore((s) => (session.taskId ? s.tasks.find((t) => t.id === session.taskId) : undefined))
  // who started it: a sub-agent's chat says whose it is (a re-tasked reviewer once read as «исполнитель» from nowhere)
  const parent = useStore((s) => (session.parentId ? s.sessions.find((x) => x.id === session.parentId) : undefined))
  const sessions = useStore(s => s.sessions, active)
  const { kids, activeKids } = useMemo(() => {
    const team = descendants(sessions, session.id)
    return { kids: team.length, activeKids: team.filter(({ s }) => s.status === 'running' || s.executionQueued).length }
  }, [sessions, session.id])
  const [title, setTitle] = useState(session.title)
  const [editing, setEditing] = useState(false)
  const [titleSaves, setTitleSaves] = useState(0)
  const cancelTitle = useRef(false)
  useEffect(() => setTitle(session.title), [session.title])

  const stopAction = {
    label: session.executionQueued ? 'Отменить запуск этого агента' : session.role === 'coordinator' ? 'Остановить ход координатора' : 'Остановить ход этого агента',
    icon: <Square />, actionKey: `stop:${session.id}`, onSelect: () => void stopSession(session),
    hint: 'Очередь сообщений сохранится',
    tip: 'Остановка относится к этому чату и встроенным субагентам его CLI. У исполнителей Harness свои чаты.',
  }
  const chooseWorker = { label: 'Выбрать исполнителя', icon: <Bot />, hint: 'Открыть команду', onSelect: () => showPanel('overview') }

  const plan = useStore(st => workerPlan(session, st.sessions))
  const name = workerName(session, plan)
  const mailFrom = useStore(st => st.mailLink?.to === session.id ? st.mailLink.from : undefined)
  const previous = (mailFrom && sessions.find(s => s.id === mailFrom)) || parent
  const role = session.virtual ? builtInLabel(session) : name.teamRole || (session.role === 'reviewer' ? 'Ревьюер'
    : session.role === 'coordinator' || session.orchestrationPlan ? 'Координатор' : session.parentId ? 'Исполнитель' : 'Агент')
  const goBack = () => {
    if (!previous) return
    const last = getState().back.at(-1)
    if (last && 'tab' in last && last.tab === 's:' + previous.id) navigate('back')
    else openSession(previous.id)
  }
  const duplicate = useMemo(() => duplicateChatLabels(sessions).get(session.id), [sessions, session.id])
  const displayTitle = duplicate ?? (plan ? name.primary : chatDisplayTitle(title, task))
  const recorded = useStore(st => !!st.messages[session.id]?.length)
  const turnStatus = statusText(session, activeKids, recorded)
  const visibleState = missingReply(session) || incompleteState(sessionVisualState(session)) ? turnStatus : coordinatorPlanStatus(session) || (activeKids && !session.waitingFor && ['idle', 'done'].includes(session.status)
    ? 'Ожидает исполнителей' : !session.waitingFor && session.nativeWorkflow ? workflowStage(session.nativeWorkflow) : turnStatus)

  const saveTitle = async () => {
    setEditing(false)
    if (cancelTitle.current) {
      cancelTitle.current = false
      setTitle(session.title)
      return
    }
    const t = title.trim()
    if (!t || t === session.title) { setTitle(session.title); return }
    setTitleSaves(count => count + 1)
    try {
      await tryPatchSession(session.id, { title: t })
    } finally { setTitleSaves(count => count - 1) }
  }

  return (
    <header className="chat-head chat-session-head">
      {previous && <div className="chat-lineage">
        <button type="button" className="btn btn-ghost btn-sm" onClick={goBack} data-tip={previous.title}
          aria-label={(mailFrom ? 'Вернуться к переписке' : 'К родительскому чату') + ' · ' + previous.title}>
          <ArrowLeft aria-hidden /><span className="ellipsis"><ParticipantLabel text={participantName(previous, sessions)} /></span>
        </button>
        <span className="chat-lineage-role ellipsis" data-tip={name.details}><ParticipantLabel text={role} /></span>
      </div>}
      <div className="chat-identity">
        <StatusIcon session={session} kidsWorking={activeKids} hasMessages={recorded} />
        <FirstMessage sessionId={session.id} />
        {session.virtual ? <span className="chat-read-title ellipsis" data-tip={displayTitle}>{displayTitle}</span> : <input
          className="chat-title"
          aria-label="Название чата"
          data-saved-chat-title={editing ? session.title : displayTitle}
          data-unsent-input={titleSaves || title !== session.title ? 'true' : undefined}
          data-tip={name.details}
          value={editing ? title : displayTitle}
          onFocus={() => setEditing(true)}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => void saveTitle()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
            if (e.key === 'Escape') {
              e.stopPropagation()
              cancelTitle.current = true
              e.currentTarget.blur()
            }
          }}
        />}
      </div>
      <div className="chat-context" role="group" aria-label="Состояние чата">
        <span className="chat-head-state ellipsis" data-tip={visibleState}>{visibleState}</span>
        {kids > 0 && <button type="button" className="btn btn-ghost btn-sm chat-kids" onClick={() => showPanel('overview')}
          aria-label={`Исполнители: ${kids}, в работе: ${activeKids}`} data-tip={`Исполнители: ${kids}, в работе: ${activeKids}`}><Bot aria-hidden />{kids}</button>}
        <ExecutionDetails session={session} />
        <McpChip sessionId={session.id} reconnect={!cliLive && !session.virtual ? onReconnect : undefined} />
      </div>
      <div className="chat-commands" role="group" aria-label="Действия с чатом">
        {showStop && !session.virtual && (session.status === 'running' || session.executionQueued) && (
          <StopSessionButton sessionId={session.id} />
        )}
        {!panelOpen && !session.workRoute && <Button size="sm" variant="ghost" className="chat-open-changes" icon={<GitCompareArrows />}
          aria-label="Открыть изменения" onClick={() => showPanel('changes')} tip="Открыть изменения в правой панели">
          <span>Изменения</span>{changed > 0 && <span className="count count-run">{changed}</span>}
        </Button>}
        <ChatAppearanceButton />
        <div ref={moreAnchor}>
          <MenuButton
            label="Ещё действия"
            icon={<Ellipsis />}
            align="right"
            items={[
              ...(!showStop && (session.status === 'running' || session.executionQueued || session.waitingFor)
                ? [activeKids ? { label: 'Управление остановкой', icon: <Square />, children: [stopAction, chooseWorker] } : stopAction]
                : activeKids ? [chooseWorker] : []),
              ...(dirsOn && !session.virtual ? [{ label: 'Подключить папку к чату…', icon: <FolderPlus />,
                hint: session.includeDirs?.length ? `Подключено: ${session.includeDirs.length}` : undefined, onSelect: () => setDirsOpen(true) }] : []),
              ...((session.outputFolder || session.canSelectOutput) ? [{ label: 'Папка результатов…', icon: <FolderOpen />,
                  hint: session.outputFolder ? 'Подключена' : undefined, onSelect: () => setOutputOpen(true) }] : []),
              ...(session.allowedTools !== undefined ? [{ label: 'Разрешения этого чата…', icon: <ShieldCheck />, onSelect: () => openDialog({ kind: 'session-perms', id: session.id }) }] : []),
              ...(bindOn && session.kind === 'chat' && !session.taskId && !session.virtual ? [{ label: 'Привязать задачу…', icon: <Link2 />, onSelect: () => openDialog({ kind: 'bind-task', id: session.id }) }] : []),
              ...(task ? [{ label: 'Открыть задачу', icon: <Link2 />, hint: task.externalId ?? task.title, onSelect: () => openTask(task.id) }] : []),
              ...(parent ? [{ label: 'К родительскому чату', icon: <MessageSquare />, hint: parent.title, onSelect: () => openSession(parent.id) }] : []),
              ...(reworkOn && task && session.status !== 'running' && session.role !== 'reviewer' && !session.virtual
                ? [{ label: 'Доработать', icon: <Wrench />, onSelect: () => setReworkOpen(true) }] : []),
              { label: `Вид событий · ${CHAT_MODES[mode]}`, children: (Object.keys(CHAT_MODES) as ChatMode[]).map((value) => ({
                label: CHAT_MODES[value], icon: mode === value ? <Check /> : undefined, onSelect: () => onMode(value),
              })) },
              { label: 'Технические сведения', icon: <LayoutList />, onSelect: () => setTechOpen(true) },
              { label: 'Лог агента', icon: <ScrollText />, onSelect: onLog },
              ...(onReconnect && !cliLive && !session.virtual ? [{ label: 'Переподключить MCP', icon: <PlugZap />, actionKey: `restart:${session.id}`, tip: 'Перезапустить процесс агента: MCP-серверы подключатся заново, контекст чата сохранится', onSelect: onReconnect }] : []),
              ...(!cliLive && session.externalSessionId && !session.parentId && !session.virtual && !session.archived && session.status !== 'running'
                ? [{ label: 'Передать в CLI', icon: <Link2 />, onSelect: () => openDialog({
                    kind: 'confirm', title: 'Передать сессию в CLI?', ok: 'Передать', wait: true,
                    text: 'Harness закроет свой простаивающий процесс. Неотправленные сообщения сохранятся в очереди этого чата.',
                    onConfirm: async () => {
                      const result = await tryApi<{ nativeSessionId: string }>('POST', `/sessions/${session.id}/release-to-cli`)
                      if (result) copyText(`--resume ${result.nativeSessionId}`, 'аргументы CLI')
                      return !!result
                    },
                  }) }] : []),
              ...(canBranchChat(session) ? [{ label: BRANCH_CHAT_LABEL, tip: BRANCH_CHAT_TIP, icon: <MessageSquareText />,
                actionKey: `continue:${session.id}:true`, onSelect: () => void continueInNewChat(session, true) }] : []),
              ...(!session.virtual ? [{ label: 'Новая сессия CLI', icon: <RotateCcw />, actionKey: `restart:${session.id}`,
                disabled: cliLive || session.status === 'running', tip: cliLive ? CLI_LIVE_TIP : session.status === 'running' ? 'Дождитесь конца хода' : NEW_CLI_SESSION_TIP, onSelect: onReset },
              { label: 'Удалить сессию', icon: <Trash2 />, danger: true, divider: true, onSelect: onDelete, ...(cliLive ? { disabled: true, tip: CLI_LIVE_TIP } : {}) }] : []),
            ]}
          />
          {reworkOpen && task && <ReworkPopover task={task} anchor={moreAnchor} open onClose={() => {
            setReworkOpen(false); moreAnchor.current?.querySelector('button')?.focus()
          }} />}
          {active && techOpen && <Popover anchor={moreAnchor} open placement="bottom-end" label="Технические сведения" className="chat-tech-info"
            onClose={() => { setTechOpen(false); moreAnchor.current?.querySelector('button')?.focus() }}>
            <ChatTechnicalInfo key={session.id} session={session} onClose={() => { setTechOpen(false); moreAnchor.current?.querySelector('button')?.focus() }} />
          </Popover>}
        </div>
      </div>
      {outputOpen && <OutputSettings session={session} onClose={() => setOutputOpen(false)} />}
      {dirsOpen && <IncludeDirs session={session} title={displayTitle} onClose={() => {
        setDirsOpen(false)
        requestAnimationFrame(() => moreAnchor.current?.querySelector('button')?.focus())
      }} />}
    </header>
  )
}

/**
 * «MCP 4/5»: the MCP servers the agent of this chat has (as its CLI reported them at the turn's start), the list on click.
 * A built-in sub-agent of GigaCode runs in its parent's process: its chat shows the parent's servers.
 */
function VirtualChatContact({ session }: { session: Session }) {
  return <div className="virtual-bar" role="note">{builtInLabel(session)} · только чтение</div>
}

/** The CLI takes the new directory list on its next turn. */
function IncludeDirs({ session, title, onClose }: { session: Session; title: string; onClose: () => void }) {
  const agent = useStore((s) => s.agents.find((a) => a.id === session.agent)?.label) ?? session.agent
  const dirs = session.includeDirs ?? []
  const [picking, setPicking] = useState(false)
  const [busy, setBusy] = useState(false)
  const save = async (next: string[]) => {
    if (busy) return
    setBusy(true)
    try {
      await tryPatchSession(session.id, { includeDirs: next })
    } finally { setBusy(false) }
  }
  if (picking) return <FolderPicker title="Подключить папку к чату" initial={session.cwd} submitLabel="Подключить папку"
    onClose={() => setPicking(false)}
    onPick={(path) => {
      setPicking(false)
      if (![session.cwd, ...dirs].some((d) => normPath(d) === normPath(path))) void save([...dirs, path])
    }} />
  return (
    <Dialog title="Папки этого чата" submitLabel="Подключить папку" cancelLabel="Закрыть" onClose={onClose} onSubmit={() => setPicking(true)}
      focusSubmit busy={busy} progress="Сохраняем…">
      <div className="chat-dirs">
        <p><strong>{title}</strong><br /><span className="muted">{agent}</span></p>
        <div><h3>Рабочая папка</h3><span className="mono">{session.cwd}</span></div>
        <div>
          <h3>Подключённые папки</h3>
          {dirs.length ? <ul>
            {dirs.map((dir) => <li key={dir}><span className="mono">{dir}</span>
              <IconButton label={`Убрать папку ${dir}`} icon={<X />} disabled={busy} onClick={(event) => {
                const dialog = event.currentTarget.closest('dialog')
                void save(dirs.filter((d) => d !== dir)).then(() => dialog?.querySelector<HTMLButtonElement>('.dialog-head button')?.focus())
              }} />
            </li>)}
          </ul> : <p className="muted">Дополнительных папок пока нет.</p>}
        </div>
        <p className="field-hint">Папки доступны агенту только в этом чате. Изменения вступят в силу со следующего сообщения.</p>
      </div>
    </Dialog>
  )
}

/**
 * A suggestion for a new chat requires observed ACP success for this installation.
 */
function SlowStartHint({ session }: { session: Session }) {
  const acpOn = useFeature('acp')
  const starts = useStore((s) => s.slowStarts[session.id])
  const configured = useStore((s) => s.settings?.agents[session.agent]?.transport ?? 'headless')
  const acpObserved = useStore((s) => {
    const observed = s.agentMeta[session.agent]?.connection?.transports.acp
    return observed?.state === 'working' && observed.auth === 'ok'
  })
  const [hidden, setHidden] = useState(() => !!loadDraft<boolean>('hint:acp'))
  if (!acpOn || !acpObserved || hidden || configured === 'acp' || session.transport === 'acp' ||
      !starts || starts.length < 3 || starts.some((ms) => ms <= 10_000)) return null
  const close = () => { saveDraft('hint:acp', true); setHidden(true) }
  return (
    <div className="chat-hint" role="note">
      <span>В этом чате CLI запускается на каждое сообщение. Для новых чатов можно выбрать ACP, который уже завершил ход с этим CLI.</span>
      <span className="grow" />
      <button type="button" className="btn btn-sm" onClick={() => { close(); openScreen('settings') }}>Открыть настройки</button>
      <IconButton size="sm" label="Больше не показывать" icon={<X />} onClick={close} />
    </div>
  )
}

function acpResultLabel(result: Session['lastAcpTurn']) {
  if (!result) return null
  const reason = result.stopReason === 'max_turn_requests' ? 'Лимит запросов модели за ход (max_turn_requests)'
    : result.stopReason === 'max_tokens' ? 'Лимит токенов (max_tokens)'
    : result.stopReason === 'cancelled' ? 'Остановлен (cancelled)'
    : result.stopReason === 'refusal' ? 'Отказ агента (refusal)'
    : result.stopReason === 'end_turn' ? 'Штатное завершение (end_turn)' : 'Причина не подтверждена'
  return [`Ход ${result.turn}`, reason, result.httpStatus && 'HTTP ' + result.httpStatus,
    `вызовов инструментов ${result.toolCalls}`, result.repeatAdvice && 'была подсказка о повторе'].filter(Boolean).join(' · ')
}

function ChatTechnicalInfo({ session, onClose }: { session: Session; onClose: () => void }) {
  const messages = useStore(st => st.messages[session.id])
  const notes = messages?.filter(isChatTechnicalNote)
  const offset = useStore(st => st.transcripts[session.id]?.offset ?? 0)
  const [skillRead, setSkillRead] = useState<{ sessionId: string; history?: SkillActivityPage; failed?: boolean }>()
  const skillSnapshot = skillRead?.sessionId === session.id ? skillRead : undefined
  const skillHistory = skillSnapshot?.history
  const skillWindow = Math.floor(offset / PAGE_SIZE)
  // A new receipt can be appended to an earlier prompt, outside the visible
  // tail. Only listen to receipt changes while the details panel is open.
  const deliveryRevision = useMemo(() => messages?.flatMap(m => m.kind === 'user' && m.runInfo?.skillEvents?.length
    ? [m.id + ':' + m.runInfo.skillEvents.length] : []).join('|'), [messages])
  // Refresh the full count as the live window advances and when a turn settles.
  useEffect(() => {
    const controller = new AbortController()
    // StrictMode can clean up the first effect before an actual request is needed.
    queueMicrotask(() => {
      if (controller.signal.aborted) return
      void api<SkillActivityPage>('GET', `/sessions/${session.id}/skill-activity`, undefined,
        { signal: controller.signal, timeoutMs: 8000 }).then(result => {
        if (!controller.signal.aborted) setSkillRead({ sessionId: session.id, history: result })
      }, () => {
        if (!controller.signal.aborted) setSkillRead(current => ({
          sessionId: session.id,
          history: current?.sessionId === session.id ? current.history : undefined,
          failed: true,
        }))
      })
    })
    return () => controller.abort()
  }, [session.id, session.turnCount, session.status, skillWindow, deliveryRevision])
  const skills = useMemo(() => mergeSkillActivity(skillHistory, skillActivity(messages, offset, session.id)),
    [skillHistory, messages, offset, session.id])
  const run = messages?.findLast(m => m.kind === 'user' && m.runInfo)?.runInfo
  const autoSkills = messages?.findLast(m => m.sessionId === session.id && !m.imported && m.kind === 'user' && m.runInfo)?.runInfo?.autoSkills
  const requested = session.approvalPolicy?.requested ?? session.approvalMode
  const payload = session.lastAcpPayload
  const requestedModel = session.modelSelection?.requested ?? session.model
  const launchModel = session.modelSelection?.chosen
  const primaryModel = session.modelSelection?.primary
  const sameModel = !!session.cliModel && [requestedModel, launchModel, primaryModel].every(value => !value || value === session.cliModel)
  const size = (n: number) => n < 1024 ? n + ' Б' : (n / 1024).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' КиБ'
  const rows = [
    ['Агент', session.agent], ['Сессия Harness', session.id], ['WorkRun', session.routingId],
    ['Маршрут', session.workRoute?.reason],
    ['Транспорт чата', session.transport === 'acp' ? 'ACP' : session.transport === 'headless' ? 'Headless' : null],
    ['Доступ в Harness', requested ? modeShort(requested) : null],
    ['Режим CLI при запуске', run?.cliMode ?? session.effectiveApprovalMode],
    ['Запрошенная модель', sameModel ? null : requestedModel],
    ['Основная модель уровня', sameModel ? null : primaryModel],
    ['Модель для запуска', sameModel ? null : launchModel],
    [sameModel ? 'Модель · подтверждена CLI' : 'Подтверждена CLI', session.cliModel],
    ['Причина выбора модели', session.modelSelection?.reason],
    ['Ревью этой рабочей копии', changeReviewLabel(session)],
    ['Последний ход ACP', missingReply(session) && session.lastAcpTurn?.turn === session.turnCount
      ? acpResultLabel(session.lastAcpTurn) + ' · нет итогового ответа' : acpResultLabel(session.lastAcpTurn)],
    ['Последний лимит хода', session.lastAcpLimit?.turn !== session.lastAcpTurn?.turn ? acpResultLabel(session.lastAcpLimit) : null],
    ['Запросы Harness', payload ? size(payload.promptBytes) + (payload.omittedHintBytes
      ? ' · исключено повторов на ' + size(payload.omittedHintBytes) : '') : null],
    ['Вывод инструментов', payload?.toolBytes ? size(payload.toolBytes) + ' · крупнейший ответ ' + size(payload.largestToolBytes) : null],
    ['Повторные ответы', payload?.repeatedToolBytes ? size(payload.repeatedToolBytes) + ' · совпадения от 4 КиБ' : null],
    ['Повторное сжатие', compressionDetail(session.lastCompression)],
    ['Терминал агента', run?.rootShell == null ? null : run.rootShell ? 'Доступен' : 'Недоступен на этом ходе'],
    ['Разрешённые редакторы', run?.rootEditors?.length ? run.rootEditors.join(', ') : null],
    ['Настройка автоподбора навыков', autoSkills == null ? null : autoSkills ? 'Включён' : 'Выключен'],
    ['Хуки CLI', run?.hooksDisabled == null ? null : run.hooksDisabled ? 'Отключены по настройкам' : 'Запрет не зафиксирован'],
    ['Песочница запуска', run?.sandbox ?? (run?.sandbox === null ? 'Не запрошена Harness' : null)],
  ]
  return <>
    <header><strong>Технические сведения</strong><IconButton icon={<X />} label="Закрыть" onClick={onClose} /></header>
    <dl>{rows.filter(([, value]) => value).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {(!skillHistory || skillSnapshot?.failed) && <small className="muted" role="status">{skillSnapshot?.failed
      ? 'Не удалось обновить историю навыков.' : 'Загружается история навыков…'}</small>}
    <HookActivity session={session} />
    {!!skills.items.length && <details className="chat-skill-activity" open>
      <summary>Навыки{skillHistory ? '' : ' в загруженной истории'} · {skills.items.length}
        {skills.total > skills.items.length ? ' из ' + skills.total : ''}</summary>
      <ul>{skills.items.map(row => <li key={skillActivityKey(row)}><strong>{row.name}</strong> · ход {row.turn}
        <div className="muted">{describeSkillActivity(row)}</div></li>)}</ul>
    </details>}
    {skillHistory && !skills.items.length && <small className="muted">В истории нет записей о навыках.</small>}
    {!!notes?.length && <details><summary>Служебные записи загруженной истории</summary>
      <ul>{notes.map(m => <li key={m.id}>{m.text}</li>)}</ul></details>}
  </>
}

/** Under the composer: where this chat runs. */

/** Files the agent edited in its last turn, with line counts; click opens the diff. */
/** GigaCode opened a browser login: the link, a copy button and a timer; the run continues by itself after login. */
function AuthCard({ session, messages }: { session: Session; messages: Message[] }) {
  const link = [...messages].reverse().find((m) => m.link)?.link ?? null
  const sec = useElapsed(session.lastActivityAt, true)
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    if (!link) return
    try { await navigator.clipboard.writeText(link); setCopied(true); window.setTimeout(() => setCopied(false), 1500) } catch { /* blocked */ }
  }
  return (
    <div className="auth-wait" role="status">
      <div className="auth-wait-head">
        <KeyRound aria-hidden />
        <strong>GigaCode ждёт авторизацию</strong>
        <span className="muted num">{Math.floor(sec / 60)}:{String(sec % 60).padStart(2, '0')}</span>
      </div>
      <p className="muted">Войдите по ссылке в браузере: после входа запуск продолжится сам.</p>
      {link ? (
        <div className="auth-wait-actions">
          <a className="btn btn-primary" href={link} target="_blank" rel="noreferrer noopener"><ExternalLink />Открыть ссылку</a>
          <button type="button" className="btn" onClick={() => void copy()}>{copied ? <Check /> : <Copy />}{copied ? 'Скопировано' : 'Скопировать'}</button>
          <span className="mono muted ellipsis auth-link" data-tip={link}>{link}</span>
        </div>
      ) : <p className="muted">Ссылка появится, как только CLI её выведет.</p>}
    </div>
  )
}

/** /full-task in this worktree: plan, progress and the latest step verdict; click opens «Вердикты». */
function SddStrip({ cwd, sessionId }: { cwd: string; sessionId: string }) {
  const plans = useSdd(cwd, sessionId) // only the plans of this chat (its task, the files it changed)
  const p = plans?.[plans.length - 1]
  if (!p) return null
  const done = planDone(p)
  const last = p.verdicts[p.verdicts.length - 1]
  return (
    <button type="button" className="sdd-strip" onClick={() => showPanel('verdicts')} data-tip="Открыть вердикты">
      <span className="sdd-plan ellipsis">{p.name}</span>
      {p.progress.items.length > 0 && <span className="muted num">{done === null ? `${p.progress.items.length} ${plural(p.progress.items.length, 'пункт', 'пункта', 'пунктов')}` : `${done}/${p.progress.items.length} шагов`}</span>}
      {last && <><span className="muted">шаг {last.n}</span><VerdictChip status={last.status} /></>}
    </button>
  )
}

/**
 * Why the chat stopped: only a session that never produced output «не запустился» (check the command); a failed turn
 * says what happened (no first event in time, a stall, a forced exit, a crash) in the words of its error message.
 */
function errorLine(s: Session, list: Message[]): string {
  if (s.errorKind === 'not_started') return 'Агент не запустился. Проверьте команду агента в конфигурации и лог.'
  // «Агент завершился с ошибкой (код 1):» is followed by the CLI's own words on the next line
  const last = [...list].reverse().find((m) => m.kind === 'error')?.text.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' ').slice(0, 240)
  return last ? `Ход прервался: ${last}` : 'Ход завершился с ошибкой. Подробности в логе.'
}
