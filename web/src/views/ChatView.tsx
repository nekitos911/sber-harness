import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, Bot, Check, Copy, Ellipsis, ExternalLink, FolderOpen, FolderPlus, LayoutList, Search, KeyRound, Link2, LoaderCircle, Circle, ShieldCheck, Square, Wrench, X, GitCompareArrows, MessageSquare, PlugZap, RotateCcw, ScrollText, Trash2, TriangleAlert } from 'lucide-react'
import { api, errorText, tryApi } from '../api'
import { closeSessionTab, getState, openDialog, openScreen, openSession, openTask, openWorktreeOverview, setState, showPanel, sessionContinuityId, toast, useFeature, useStore, upsertSession } from '../store'
import { fetchMessagePage, loadMessages, loadSubagents, searchTranscript } from '../ws'
import { isHistoryAsk, mergePages, pendingMessage, type MessagePage } from '../lib/transcriptPages'
import { ago, basename, normPath, plural } from '../lib/format'
import { isChatTechnicalNote } from '../lib/toolRun'
import { useGit } from '../lib/git'
import { useCliLive, useCountdown, useElapsed, useStartingLabel } from '../lib/live'
import { planDone, useSdd } from '../lib/sdd'
import { loadDraft, saveDraft } from '../lib/draft'
import { VerdictChip } from '../components/panel/VerdictsTab'
import type { Message, Session } from '../types'
import { Branch, Loading, Skeleton, StatusIcon, statusText } from '../components/bits'
import { MenuButton, PointMenu, type MenuItem } from '../components/ui/Menu'
import { openFile, REVEAL } from '../components/WorktreeMenu'
import { isMac } from '../lib/keys'
import { Button, Dialog, IconButton, Popover } from '../components/ui'
import { FolderPicker } from '../components/FolderPicker'
import { ReworkPopover } from '../components/board/Rework'
import { BranchPicker } from '../components/pickers/BranchPicker'
import { ChatFailure } from '../components/chat/ChatFailure'
import { MessageItem } from '../components/chat/MessageItem'
import { ActivityLine, buildItems, StallBanner, ToolRun, TurnFiles, TurnHead } from '../components/chat/Turn'
import { isMcpStatus, mcpServers } from '../lib/toolRun'
import { sessionVisualState, workflowStage } from '../lib/sessionState'
import { ownerWorkspace } from '../lib/actions'
import { archiveSession, CLI_LIVE_TIP, dismissSession, NEW_CLI_SESSION_TIP, newCliSession, reconnectMcp, stopSession, StopSessionButton, unseenDone, unseenReply } from '../lib/sessionActions'
import { compactionWaitLabel, isContextCompacting, quietCompactionTurns } from '../components/chat/contextCompaction'
import { Composer } from '../components/chat/Composer'
import { QuestionDock, questionSettled } from '../components/chat/Attention'
import { WorkersPanel } from '../components/chat/WorkersPanel'
import { FindBar } from '../components/chat/FindBar'
import { Markdown } from '../components/Markdown'
import { arrived, cancelOutgoing, deliveryWaitLabel, dismissOutgoing, outboxSessionId, reconcileOutbox, retryOutgoing, syncOutbox, useOutbox, watchesRouting, type Outgoing } from '../lib/outbox'
import { showPastes } from '../lib/pastedText'
import { splitAttachments } from '../lib/attachments'
import { modKey } from '../lib/keys'
import { useCompact } from '../lib/useMedia'
import { chatDisplayTitle, descendants } from '../lib/overview'
import { chatTask, TaskFold } from '../components/panel/OverviewTab'

type ScrollAnchor = { id: string; offset: number }
const PLACEHOLDER = { status: 'idle', phase: null, lastActivityAt: 0 } as Session // hooks run before the session is known
const EMPTY: Message[] = []

/**
 * A restart cut this chat's turn: continue it here, or let it go («Не нужно») — either way it leaves «Ждут вас»; the
 * «Восстановление сессий» window does the same for many at once.
 */
function InterruptedBar({ session }: { session: Session }) {
  const [busy, setBusy] = useState(false)
  const act = async (what: 'resume' | 'dismiss') => {
    setBusy(true)
    await tryApi('POST', `/recovery/${what}`, { sessionIds: [session.id] })
    setBusy(false)
  }
  return (
    <div className="chat-alert chat-alert-soft" role="status">
      <span>Ход прервал перезапуск harness{session.interrupted?.lastActivity ? <> на шаге <span className="mono">{session.interrupted.lastActivity}</span></> : null}. Продолжить с того же места?</span>
      <span className="grow" />
      <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void act('resume')}>Продолжить</button>
      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void act('dismiss')}>Не нужно</button>
    </div>
  )
}

export function ChatView({ id, active }: { id: string; active: boolean }) {
  const rootId = useStore((s) => sessionContinuityId(s.sessions, id))
  return <LogicalChatView key={rootId} id={rootId} active={active} />
}

function LogicalChatView({ id, active }: { id: string; active: boolean }) {
  const session = useStore((s) => s.sessions.find((x) => x.id === id))
  const conn = useStore((s) => s.conn)
  const compressCommand = useStore((s) => s.agents.find((agent) => agent.id === session?.agent)?.compressCommand) ?? '/compress'
  const messages = useStore((s) => s.messages[id])
  const [loadError, setLoadError] = useState<string | null>(null)
  const meta = useStore((s) => s.transcripts[id])
  const [history, setHistory] = useState<MessagePage | null>(null)
  const [paging, setPaging] = useState(false)
  const [pageError, setPageError] = useState<string | null>(null)
  const operation = useRef(0)
  const initialScroll = useRef<ScrollAnchor | null | undefined>(undefined)
  if (initialScroll.current === undefined) initialScroll.current = loadDraft<ScrollAnchor>(`scroll:${id}`)
  const [jumpTarget, setJumpTarget] = useState<{ id: string } | null>(null)
  const [log, setLog] = useState<string | null>(null)
  const outbox = useOutbox()
  const chatRoot = useRef<HTMLDivElement>(null)
  const focusAfterRecovery = useRef(false)
  const recoveryState = session?.acpRecovery?.state
  useEffect(() => {
    if (!active || recoveryState === 'running' || recoveryState === 'required' || !focusAfterRecovery.current) return
    focusAfterRecovery.current = false
    const target = recoveryState === 'exhausted' ? '.chat-failure-main button' : '.composer-input'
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
  const transcript = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [atBottom, setAtBottom] = useState(true)
  const syncBottom = useCallback((el: HTMLDivElement) => {
    if (!el.clientHeight) return
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
    stick.current = bottom
    setAtBottom(bottom)
  }, [])
  // Opening (or coming back to) a chat starts at «Новое» when something unread is there, else at the bottom.
  const restored = useRef(false)
  const anchor = useRef<ScrollAnchor | null>(null)
  const seenKey = `seen:${id}`
  // «НОВОЕ» marks what arrived while the chat was not on screen: last read time, taken when it is shown.
  const [mark, setMark] = useState(() => ({ since: loadDraft<number>(seenKey), at: Date.now() }))
  const [wasActive, setWasActive] = useState(active)
  if (active !== wasActive) { // re-shown: a fresh mark, set during render so the first frame already has it
    setWasActive(active)
    if (active) { setMark({ since: loadDraft<number>(seenKey), at: Date.now() }); restored.current = false }
  }
  // Folding a tool or resizing the viewport can reveal the last message without firing a scroll event.
  useEffect(() => {
    const el = scroller.current
    if (!active || !el || !transcript.current) return
    const ro = new ResizeObserver(() => {
      if (stick.current && !history && !initialScroll.current) el.scrollTop = el.scrollHeight
      syncBottom(el)
    })
    ro.observe(el)
    ro.observe(transcript.current)
    return () => ro.disconnect()
  }, [active, session?.id, history, syncBottom])
  // Sending always goes to the bottom, wherever the user had scrolled.
  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== id) return
      const el = scroller.current
      operation.current++
      setPaging(false)
      setHistory(null)
      stick.current = true
      setAtBottom(true)
      if (el) el.scrollTop = el.scrollHeight
    }
    window.addEventListener('harness:sent', on)
    return () => window.removeEventListener('harness:sent', on)
  }, [id])

  const subagentsOn = useFeature('subagents')
  const reviveOn = useFeature('revive')
  useEffect(() => { if (subagentsOn) void loadSubagents(id) }, [id, subagentsOn])

  useEffect(() => {
    if (messages || !active) return
    setLoadError(null)
    loadMessages(id).catch((e) => setLoadError(errorText(e)))
  }, [id, messages, active])

  const tail = messages ?? EMPTY
  const list = useMemo(() => {
    if (!history) return tail
    const live = new Map([...(meta?.refs ?? []), ...tail].map((m) => [m.id, m]))
    return history.items.map((m) => live.get(m.id) ?? m)
  }, [tail, history, meta?.refs])
  const questions = useMemo(() => [...new Map([...(meta?.refs ?? []), ...tail]
    .map((m) => [m.id, m])).values()].filter((m) => m.question?.text && !questionSettled(m.question)), [meta?.refs, tail])
  const before = history ? history.before : meta?.before ?? null
  const after = history && (history.after ?? (history.items.at(-1)?.id !== tail.at(-1)?.id ? history.items.at(-1)?.id : null))
  const idSet = useMemo(() => new Set(list.map((m) => m.id)), [list])
  const detachedRefs = (meta?.refs ?? []).filter((m) => !idSet.has(m.id) &&
    (pendingMessage(m) || (session?.waitingFor === 'answer' && isHistoryAsk(m))))
  useEffect(() => { if (active && conn === 'open') reconcileOutbox(id) }, [id, conn, active])
  const routingPending = outbox.some((o) => outboxSessionId(o) === id && watchesRouting(o))
  useEffect(() => {
    if (!routingPending || !active || conn !== 'open') return
    const timer = window.setInterval(() => reconcileOutbox(id), 3500)
    return () => window.clearInterval(timer)
  }, [id, conn, active, routingPending])
  useEffect(() => { if (session) syncOutbox(tail, session) }, [tail, session, outbox])
  // A turn whose answer is complete (turnClosing) reads as finished: no activity line, the header says «Работал».
  const running = session?.status === 'running' && !session.turnClosing
  const compacting = isContextCompacting(session)
  const starting = useStartingLabel(session ?? PLACEHOLDER)
  const lastText = list.length ? list[list.length - 1].text.length : 0
  const lastAt = tail.at(-1)?.at ?? 0
  const runningTurn = compacting ? session?.compression?.turn ?? tail.at(-1)?.turn ?? null : running ? tail.at(-1)?.turn ?? null : null
  const quietTurns = useMemo(() => quietCompactionTurns(list, compressCommand), [list, compressCommand])
  // Messages that arrive while you watch are not «new»: no mark unless something unread was already there.
  const newSince = mark.since !== null && list.some((m) => m.kind !== 'user' && m.at > mark.since! && m.at <= mark.at) ? mark.since : null
  const items = useMemo(() => buildItems(list, runningTurn, newSince, session?.lastActivityAt, quietTurns, session?.compression), [list, runningTurn, newSince, session?.lastActivityAt, quietTurns, session?.compression])
  const cliLive = useCliLive(session ?? PLACEHOLDER) && !!session
  const [takenOver, setTakenOver] = useState(false) // «Перехватить» confirmed: this chat's messages go with force
  const questionDock = useRef<((messageId: string) => void) | null>(null)
  const showQuestions = !!session && !session.continuedTo && !session.archived && !session.virtual && (!cliLive || takenOver)
  const dockedQuestions = useMemo(() => new Set(showQuestions ? questions.map((m) => m.id) : []), [questions, showQuestions])
  if (takenOver && !cliLive) setTakenOver(false) // the terminal let go: next time it takes the chat, ask again
  const retryIn = useCountdown(session?.startRetryAt ?? session?.revive?.due)
  const lastError = !history && session?.status === 'error' ? tail.findLast((m) => m.kind === 'error') : null
  const compactError = !!lastError && quietTurns.has(lastError.turn) && !lastError.action && !lastError.link
    && !session?.acpRecovery && !session?.interrupted && !session?.continuedTo && !retryIn
  const errorToDisplay = lastError && (quietTurns.get(lastError.turn)?.repeats.get(lastError.id) ?? lastError)
  const dockedError = !compactError && !jumpTarget && errorToDisplay && !errorToDisplay.action && !errorToDisplay.link ? errorToDisplay : null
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
  useEffect(() => { if (active && !history && atBottom && stick.current && lastAt) saveDraft(seenKey, lastAt) }, [active, history, atBottom, lastAt, seenKey])
  // Keep the first visible message in place even if live output changes below it while a page is in flight.
  const readAnchor = (el: HTMLDivElement): ScrollAnchor | null => {
    const top = el.getBoundingClientRect().top
    const node = [...el.querySelectorAll<HTMLElement>('[data-mid]')].find((item) => !item.closest('[inert]') && item.getBoundingClientRect().bottom > top)
    return node?.dataset.mid ? { id: node.dataset.mid, offset: node.getBoundingClientRect().top - top } : null
  }
  const pendingGoto = useRef<{ id: string; offset?: number } | null>(null)
  const showMsg = (mid: string, offset?: number) => {
    const el = scroller.current
    const col = transcript.current
    if (!el || !col) return
    let target: HTMLElement | null = null
    for (let i = list.findIndex((m) => m.id === mid); i >= 0 && !target; i--) {
      const row = col.querySelector<HTMLElement>(`[data-mid="${CSS.escape(list[i].id)}"]`)
      if (row && !row.closest('[inert]')) target = row
    }
    if (!target) { el.scrollTop = 0; return }
    const t = target
    const token = operation.current
    const move = () => {
      if (token !== operation.current || !el.contains(t)) return
      if (t.closest('.tool-steps')) t.scrollIntoView({ block: 'nearest' })
      el.scrollTop += t.getBoundingClientRect().top - el.getBoundingClientRect().top - (offset ?? 0)
      syncBottom(el)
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
    stick.current = false
    setAtBottom(false)
    restored.current = true
    const token = ++operation.current
    if (list.some((m) => m.id === mid)) {
      setPaging(false)
      pendingGoto.current = { id: mid, offset }
      setJumpTarget({ id: mid })
      return
    }
    setPaging(true)
    setPageError(null)
    try {
      const page = await fetchMessagePage(id, { around: mid })
      if (token !== operation.current) return
      pendingGoto.current = { id: mid, offset }
      setJumpTarget({ id: mid })
      setHistory(page)
    } catch (e) {
      if (token === operation.current && offset === undefined) toast(errorText(e), 'error')
      if (token === operation.current && offset !== undefined) {
        setHistory(null)
        stick.current = true
        if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight
      }
    } finally {
      if (token === operation.current) setPaging(false)
    }
  }
  const jumpRef = useRef(jump)
  jumpRef.current = jump
  const jumpToMessage = useCallback((mid: string) => { void jumpRef.current(mid) }, [])
  const findInHistory = useCallback((query: string) => searchTranscript(id, query), [id])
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
    return () => { operation.current++; window.removeEventListener('harness:goto', on) }
  }, [id, jumpToMessage])

  useEffect(() => {
    if (active) return
    operation.current++
    if (history) {
      initialScroll.current = loadDraft<ScrollAnchor>(`scroll:${id}`)
      setHistory(null)
    }
    setPaging(false)
  }, [active, history, id])

  useEffect(() => {
    if (!active || !messages || !initialScroll.current) return
    const saved = initialScroll.current
    initialScroll.current = null
    if (typeof saved.id === 'string') void jumpRef.current(saved.id, saved.offset)
  }, [active, messages])

  const persistScroll = (el: HTMLDivElement) => {
    if (el.clientHeight && !initialScroll.current) {
      saveDraft(`scroll:${id}`, stick.current && !after ? null : readAnchor(el))
    }
  }
  const persistRef = useRef(persistScroll)
  persistRef.current = persistScroll
  const scrollTimer = useRef(0)
  useEffect(() => {
    const pagehide = () => { if (active && scroller.current) persistRef.current(scroller.current) }
    window.addEventListener('pagehide', pagehide)
    return () => { window.clearTimeout(scrollTimer.current); window.removeEventListener('pagehide', pagehide) }
  }, [active])

  // Follow new output unless the user scrolled up to read.
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || !active || initialScroll.current || history) return
    if (!restored.current && list.length) {
      restored.current = true
      const mark = el.querySelector<HTMLElement>('.new-divider')
      const markTop = mark && el.scrollTop + mark.getBoundingClientRect().top - el.getBoundingClientRect().top
      if (markTop !== null && markTop < el.scrollHeight - el.clientHeight) {
        el.scrollTop = markTop - 48
        syncBottom(el)
        return
      }
      stick.current = true
    }
    if (stick.current) el.scrollTop = el.scrollHeight
  }, [list.length, lastText, active, running, id, newSince, history, syncBottom])

  // scrolled near the top: the next page comes by itself (the button stays for the keyboard and screen readers)
  const olderBtn = useRef<HTMLButtonElement>(null)
  const more = !!before
  useEffect(() => {
    const el = olderBtn.current
    const root = scroller.current
    if (!active || !more || paging || pageError || !el || !root) return
    const io = new IntersectionObserver((es) => { if (restored.current && es.some((e) => e.isIntersecting)) olderBtn.current?.click() }, { root, rootMargin: '400px 0px 0px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [active, more, before, paging, pageError])

  // the chat's right-click menu (hooks before the early return below)
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null)
  const openOn = useFeature('open-file')

  if (!session) return <Loading label="Загрузка сессии…" />
  // sent from this chat and not in it yet (or refused): shown at the end at once
  const outgoing = outbox.filter((o) => outboxSessionId(o) === id && (o.cancelling || !arrived(o, tail, session)))

  const toBottom = () => {
    const el = scroller.current
    if (!el) return
    operation.current++
    setPaging(false)
    setHistory(null)
    setPageError(null)
    stick.current = true
    setAtBottom(true)
    el.scrollTop = el.scrollHeight
  }

  const showLog = async () => {
    try {
      const res = await api<{ text: string }>('GET', `/sessions/${id}/log`)
      setLog(res.text || 'Лог пуст.')
    } catch (e) {
      setLog(`Не удалось получить лог: ${errorText(e)}`)
    }
  }
  const reset = () => newCliSession(session)
  const reconnect = reconnectOn ? () => void reconnectMcp(session) : undefined
  const chatMenu = (): MenuItem[] => {
    const picked = window.getSelection()?.toString() ?? ''
    const copyText = (text: string, what: string) => void navigator.clipboard.writeText(text).then(() => toast(`Скопировано: ${what}`, 'ok'), () => toast('Буфер обмена недоступен', 'error'))
    return [
      ...(picked.trim() ? [{ label: 'Копировать', icon: <Copy />, onSelect: () => copyText(picked, 'выделенное') }] : []),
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
  const takeOver = () => openDialog({
    kind: 'confirm', title: 'Перехватить чат у терминала?', ok: 'Перехватить',
    text: 'GigaCode сейчас ведёт этот чат в терминале. Сообщение отсюда пойдёт в ту же сессию CLI и может помешать его работе. Лучше дождаться, пока он закончит.',
    onConfirm: () => setTakenOver(true),
  })

  const showPage = async (direction: 'before' | 'after') => {
    const edge = direction === 'before' ? before : after
    if (!edge || paging) return
    const token = ++operation.current
    setPaging(true)
    setPageError(null)
    try {
      const page = await fetchMessagePage(id, { [direction]: edge })
      if (token !== operation.current) return
      const el = scroller.current
      anchor.current = el ? readAnchor(el) : null
      stick.current = false
      setAtBottom(false)
      setHistory(mergePages(history ?? { items: list, offset: meta?.offset ?? 0, before, after: null }, page, direction))
    } catch (e) {
      if (token === operation.current) setPageError(errorText(e))
    } finally {
      if (token === operation.current) setPaging(false)
    }
  }

  return (
    <div className="chat" ref={chatRoot} data-find={find > 0 || undefined}>
      <ChatHeader session={session} cliLive={cliLive} showStop={!!session.continuedTo || !!session.archived || !!session.virtual || (cliLive && !takenOver)}
        onLog={showLog} onReset={reset} onReconnect={reconnect} onDelete={() => openDialog({ kind: 'session-delete', id })} />
      <SddStrip cwd={session.cwd} sessionId={session.id} />
      {session.workRoute?.state === 'selection_required' && !session.workRoute.questionId && <ResumeChoices route={session.workRoute} />}
      {session.workRoute?.targetId && <button type="button" className="btn btn-ghost"
        onClick={() => { if (session.workRoute?.targetId) openSession(session.workRoute.targetId) }}>
        {session.workRoute.completed ? 'Открыть принятый результат' : 'Открыть продолженную работу'}
      </button>}
      {log !== null && (
        <div className="chat-log">
          <div className="row"><strong>Лог агента (stderr)</strong><span className="grow" /><button type="button" className="btn btn-ghost btn-sm" onClick={() => setLog(null)}>Скрыть</button></div>
          <pre>{log}</pre>
        </div>
      )}

      {/* its own row above the find bar's anchor: the bar never covers the find bar or the messages */}
      <TaskBar session={session} first={meta?.first ?? null} onTop={() => meta?.first && jumpToMessage(meta.first.id)} />
      {active && find > 0 && <FindBar root={transcript} focusKey={find} search={findInHistory} jump={jumpToMessage} onClose={closeFind} />}
      <PointMenu at={menuAt} onClose={() => setMenuAt(null)} items={menuAt ? chatMenu() : []} label="Чат" />
      {/* right click in the chat (as in Orca): an inner card with its own menu (a file) has handled it already */}
      <div className="chat-scroll" ref={scroller} tabIndex={-1} onScroll={(e) => {
        const el = e.currentTarget
        syncBottom(el)
        window.clearTimeout(scrollTimer.current)
        scrollTimer.current = window.setTimeout(() => { if (el.isConnected) persistRef.current(el) }, 180)
      }}
        onContextMenu={(e) => { if (e.defaultPrevented || (e.target as HTMLElement).closest('a, input, textarea')) return; e.preventDefault(); setMenuAt({ x: e.clientX, y: e.clientY }) }}>
        <div className="chat-col" ref={transcript} role="log" aria-live="polite" aria-relevant="additions">
          {!messages && !loadError && <Skeleton rows={6} label="Загрузка истории…" />}
          {loadError && (
            <div className="empty">
              <p>Не удалось загрузить историю: {loadError}</p>
              <button type="button" className="btn" onClick={() => { setLoadError(null); loadMessages(id).catch((e) => setLoadError(errorText(e))) }}>Повторить</button>
            </div>
          )}
          {messages && list.length === 0 && (
            <div className="empty chat-empty">
              <h2>{session.virtual ? 'Сообщений пока нет' : 'Опишите задачу агенту'}</h2>
              {!session.virtual && (!cliLive || takenOver) && (
                <Button size="sm" onClick={() => chatRoot.current?.querySelector<HTMLTextAreaElement>('.composer-input')?.focus()}>
                  Написать сообщение
                </Button>
              )}
            </div>
          )}
          {detachedRefs.filter((m) => !dockedQuestions.has(m.id)).map((m) => <MessageItem key={m.id} m={m} />)}
          {pageError && <p className="muted" role="status">{pageError}</p>}
          {before && (
            <button ref={olderBtn} type="button" className="btn btn-ghost btn-sm chat-older" disabled={paging} onClick={() => void showPage('before')}>
              {paging ? 'Загрузка…' : 'Показать ранее'}
            </button>
          )}
          {items.map((it) => {
            switch (it.kind) {
              case 'msg': return dockedError?.id === it.m.id || dockedQuestions.has(it.m.id) ? null :
                <MessageItem key={it.key} m={it.m} until={it.until} count={it.count} fresh={it.m.at > shownAt.current} />
              case 'tools': return <ToolRun key={it.key} msgs={it.msgs} cwd={session.cwd} live={running} fresh={it.msgs[0].at > shownAt.current} reveal={jumpTarget && it.msgs.some((m) => m.id === jumpTarget.id) ? jumpTarget : null} />
              case 'head': return <TurnHead key={it.key} start={it.start} end={it.end} />
              case 'files': return <TurnFiles key={it.key} msgs={it.msgs} cwd={session.cwd} />
              case 'new': return <div key={it.key} className="new-divider" role="separator" aria-label="Новые сообщения"><span>Новое</span></div>
              case 'compacted': return <div key={it.key} className="chat-compacted">Команда сжатия завершена</div>
            }
          })}
          {after && <button type="button" className="btn btn-ghost btn-sm chat-older" disabled={paging} onClick={() => void showPage('after')}>Показать следующие</button>}
          {!after && outgoing.map((o) => <OutgoingItem key={o.id} o={o} compacting={compacting} />)}
          {running && session.phase === 'auth' ? <AuthCard session={session} messages={tail} />
            : compacting ? <div className="chat-compacting" role="status"><LoaderCircle className="spinner" aria-hidden />Сжимаем контекст…</div>
              : running && <ActivityLine session={session} list={tail} starting={starting} onCurrentPage={!history} />}
        </div>
      </div>

      <div className="chat-bottom">
        {(!atBottom || after) && (
          <button type="button" className="btn to-bottom" onClick={toBottom}>
            <ArrowDown />
            к последнему
          </button>
        )}
        <div className="chat-col">
          {sessionVisualState(session) === 'stalled' && <StallBanner session={session} />}
          <SlowStartHint session={session} />
          {session.interrupted && session.status !== 'running' && <InterruptedBar session={session} />}
          {(session.continuedTo || session.acpRecovery || (session.status === 'error' && !compactError) || retryIn > 0) && (
            <ChatFailure key={'failure:' + session.id} session={session} summary={dockedError ? errorLine(session, [dockedError]) : lastError ? 'Причина сбоя указана в истории чата.' : errorLine(session, list)} errorMessage={dockedError} retryIn={retryIn}
              reviveOn={reviveOn} reconnect={reconnect} reset={reset} onRecoveryStart={() => { focusAfterRecovery.current = true }} />
          )}
          {showQuestions && <QuestionDock key={id} ref={questionDock} sessionId={id} questions={questions} />}
          {active && <WorkersPanel sessionId={id} />}
          {session.continuedTo ? null : session.archived ? (
            <div className="virtual-bar">
              <span>Чат в архиве: только чтение.</span>
              <button type="button" className="btn btn-sm" onClick={() => void archiveSession(session, false)}>Вернуть из архива</button>
            </div>
          ) : session.virtual ? (
            <div className="virtual-bar">
              <span>Внутренний субагент GigaCode: писать можно в родительский чат.</span>
              {session.parentId && <button type="button" className="btn btn-sm" onClick={() => openSession(session.parentId!)}>Открыть родительский чат</button>}
            </div>
          ) : cliLive && !takenOver ? (
            <div className="virtual-bar" role="status">
              <span>Этот чат сейчас ведёт GigaCode в терминале. Чтобы не помешать, пишите сюда, когда он закончит.</span>
              <button type="button" className="btn btn-sm" onClick={takeOver} data-tip="Писать отсюда, не дожидаясь терминала">Перехватить</button>
            </div>
          ) : <Composer session={session} active={active} force={cliLive} />}
          <WhereLine session={session} />
        </div>
      </div>
    </div>
  )
}

/** Above the transcript: the chat's original task in one line; unfolded (remembered per chat) its whole text. */
function TaskBar({ session, first, onTop }: { session: Session; first: Message | null; onTop: () => void }) {
  const task = useStore((s) => (session.taskId ? s.tasks.find((t) => t.id === session.taskId) : undefined))
  const key = `taskbar:${session.id}`
  const [open, setOpen] = useState(() => !!loadDraft<boolean>(key))
  const t = useMemo(() => {
    if (!first) return null
    const text = first.displayText ? showPastes(first.displayText).text : first.text
    return chatTask({ ...first, text }, task)
  }, [first, task])
  if (!t?.head) return null
  return (
    <div className="task-bar">
      <TaskFold head={t.head} full={t.full} onTop={onTop} open={open} onToggle={(o) => { saveDraft(key, o || null); setOpen(o) }} />
    </div>
  )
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
function OutgoingItem({ o, compacting }: { o: Outgoing; compacting: boolean }) {
  const { text, paths } = splitAttachments(showPastes(o.text).text)
  const routedDelivery = useStore((s) => s.features.includes('routed-delivery'))
  const target = useStore((s) => o.targetId && s.sessions.find((session) => session.id === sessionContinuityId(s.sessions, o.targetId!)))
  const elsewhere = target && target.id !== outboxSessionId(o)
  const waitsForCompaction = target ? isContextCompacting(target) : compacting
  const routingText = o.routingStatus === 'pending' ? 'Выбираем чат для сообщения'
    : o.routingStatus === 'selection_required' ? o.routingReason ?? 'Уточните, какую работу продолжить'
      : o.routingStatus === 'interrupted' ? 'Выбор чата прервался до отправки'
        : o.routingStatus === 'rejected' ? 'Маршрут отклонён'
          : o.routingStatus === 'unknown_delivery' ? 'Исход передачи по маршруту неизвестен · требуется сверка'
            : o.legacyAccepted ? 'Сервер принял запрос' : null
  const viaMcp = o.receipt?.via === 'mcp'
  const canCancel = !viaMcp && !o.legacyAccepted && o.routingStatus !== 'unknown_delivery' &&
    (!o.receipt || ['queued', 'dispatching'].includes(o.receipt.state))
  return (
    <div className="msg-wrap msg-out" data-kind="user" data-enter data-failed={!!o.error || undefined}>
      <div className="msg msg-user">
        {paths.length > 0 && <div className="msg-from">Вложений: {paths.length}</div>}
        {text && <Markdown text={text} />}
      </div>
      <div className="msg-out-state">
        {o.checking || o.cancelling ? <LoaderCircle className="spinner" aria-hidden /> : o.error && <TriangleAlert aria-hidden />}
        <span role="status">{o.cancelling ? 'Проверяем отмену…' : o.error ?? routingText ?? (o.receipt
          ? o.receipt.state === 'queued' ? (waitsForCompaction ? compactionWaitLabel : deliveryWaitLabel(o.wait))
            : o.receipt.state === 'unknown_delivery' ? 'Исход передачи неизвестен · требуется сверка'
              : o.receipt.state === 'dispatching' ? (viaMcp ? 'Ждём подтверждения доставки через инструмент Harness' : 'Принято сервером · готовится передача')
                : o.receipt.state === 'completed' ? (viaMcp ? 'Доставлено в текущем ходе' : 'Ход с сообщением завершён') : 'CLI начал обработку'
          : 'Проверяем приём сообщения…')}</span>
        {elsewhere && <button type="button" className="btn btn-sm" onClick={() => openSession(target.id)}>Открыть чат назначения</button>}
        {o.error && !o.legacyAccepted && !o.checking && !o.cancelling && (
          <button type="button" className="btn btn-sm" onClick={() => void retryOutgoing(o.id)}><RotateCcw />
            {routedDelivery && !o.routingStatus && !o.receipt ? 'Проверить и повторить приём' : 'Проверить приём'}
          </button>
        )}
        {(o.legacyAccepted || o.receipt?.state === 'completed') && (
          <IconButton size="sm" label="Скрыть квитанцию" icon={<X />} onClick={() => dismissOutgoing(o.id)} />
        )}
        {canCancel && (
          <IconButton size="sm" label="Отменить сообщение" icon={<X />} disabled={o.cancelling} onClick={() => void cancelOutgoing(o.id)} />
        )}
      </div>
    </div>
  )
}

function ChatHeader({ session, cliLive, showStop, onLog, onReset, onReconnect, onDelete }: {
  session: Session; cliLive: boolean; showStop: boolean; onLog: () => void; onReset: () => void; onReconnect?: () => void; onDelete: () => void
}) {
  const changed = useGit(session.cwd)?.status?.files.filter((f) => !f.service).length ?? 0
  const compact = useCompact()
  const panelOpen = useStore((s) => compact ? s.panelOverlay : s.panel)
  const dirsOn = useFeature('include-dirs')
  const reworkOn = useFeature('rework')
  const bindOn = useFeature('bind-task')
  const [reworkOpen, setReworkOpen] = useState(false)
  const [dirsOpen, setDirsOpen] = useState(false)
  const [techOpen, setTechOpen] = useState(false)
  const moreAnchor = useRef<HTMLDivElement>(null)
  const task = useStore((s) => (session.taskId ? s.tasks.find((t) => t.id === session.taskId) : undefined))
  // who started it: a sub-agent's chat says whose it is (a re-tasked reviewer once read as «исполнитель» from nowhere)
  const parent = useStore((s) => (session.parentId ? s.sessions.find((x) => x.id === session.parentId) : undefined))
  const kids = useStore((s) => descendants(s.sessions, session.id).length)
  const activeKids = useStore((s) => descendants(s.sessions, session.id).filter(({ s: child }) =>
    child.status === 'running' || child.executionQueued).length)
  const [title, setTitle] = useState(session.title)
  const [editing, setEditing] = useState(false)
  const cancelTitle = useRef(false)
  useEffect(() => setTitle(session.title), [session.title])

  const displayTitle = chatDisplayTitle(title, task)

  const saveTitle = async () => {
    setEditing(false)
    if (cancelTitle.current) {
      cancelTitle.current = false
      setTitle(session.title)
      return
    }
    const t = title.trim()
    if (!t || t === session.title) { setTitle(session.title); return }
    const s = await tryApi<Session>('PATCH', `/sessions/${session.id}`, { title: t })
    if (s) setState((st) => ({ sessions: upsertSession(st.sessions, s) }))
  }

  return (
    <header className="chat-head chat-session-head">
      <div className="chat-identity">
        <StatusIcon session={session} />
        <input
          className="chat-title"
          aria-label="Название чата"
          data-tip={title}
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
        />
      </div>
      <div className="chat-context" role="group" aria-label="Состояние чата">
        <span className="chat-head-state ellipsis" title={statusText(session)}>{!session.waitingFor && session.nativeWorkflow ? workflowStage(session.nativeWorkflow) : statusText(session)}</span>
        {kids > 0 && <button type="button" className="btn btn-ghost btn-sm chat-kids" onClick={() => showPanel('overview')}
          aria-label={`Исполнители: ${kids}, в работе: ${activeKids}`} data-tip={`Исполнители: ${kids}, в работе: ${activeKids}`}><Bot aria-hidden />{kids}</button>}
        <McpChip sessionId={session.id} />
      </div>
      <div className="chat-commands" role="group" aria-label="Действия с чатом">
        {showStop && !session.virtual && (session.status === 'running' || session.executionQueued) && (
          <StopSessionButton sessionId={session.id} />
        )}
        {!panelOpen && <Button size="sm" variant="ghost" className="chat-open-changes" icon={<GitCompareArrows />}
          aria-label="Открыть изменения" onClick={() => showPanel('changes')} tip="Открыть изменения в правой панели">
          <span>Изменения</span>{changed > 0 && <span className="count count-run">{changed}</span>}
        </Button>}
        <div ref={moreAnchor}>
          <MenuButton
            label="Ещё действия"
            icon={<Ellipsis />}
            align="right"
            items={[
              ...(!showStop && (session.status === 'running' || session.executionQueued || session.waitingFor)
                ? [{ label: 'Остановить без отправки', icon: <Square />, hint: 'Черновик сохранится', actionKey: `stop:${session.id}`, onSelect: () => void stopSession(session) }]
                : []),
              ...(dirsOn && !session.virtual ? [{ label: 'Подключить папку к чату…', icon: <FolderPlus />,
                hint: session.includeDirs?.length ? `Подключено: ${session.includeDirs.length}` : undefined, onSelect: () => setDirsOpen(true) }] : []),
              ...(session.allowedTools !== undefined ? [{ label: 'Разрешения этого чата…', icon: <ShieldCheck />, onSelect: () => openDialog({ kind: 'session-perms', id: session.id }) }] : []),
              ...(bindOn && session.kind === 'chat' && !session.taskId && !session.virtual ? [{ label: 'Привязать задачу…', icon: <Link2 />, onSelect: () => openDialog({ kind: 'bind-task', id: session.id }) }] : []),
              ...(task ? [{ label: 'Открыть задачу', icon: <Link2 />, hint: task.externalId ?? task.title, onSelect: () => openTask(task.id) }] : []),
              ...(parent ? [{ label: 'К родительскому чату', icon: <MessageSquare />, hint: parent.title, onSelect: () => openSession(parent.id) }] : []),
              ...(reworkOn && task && session.status !== 'running' && session.role !== 'reviewer' && !session.virtual
                ? [{ label: 'Доработать', icon: <Wrench />, onSelect: () => setReworkOpen(true) }] : []),
              { label: 'Технические сведения', icon: <LayoutList />, onSelect: () => setTechOpen(true) },
              { label: 'Лог агента', icon: <ScrollText />, onSelect: onLog },
              ...(onReconnect ? [{ label: 'Переподключить MCP', icon: <PlugZap />, actionKey: `restart:${session.id}`, tip: 'Перезапустить процесс агента: MCP-серверы подключатся заново, контекст чата сохранится', onSelect: onReconnect }] : []),
              { label: 'Новая сессия CLI', icon: <RotateCcw />, actionKey: `restart:${session.id}`,
                disabled: session.status === 'running', tip: session.status === 'running' ? 'Дождитесь конца хода' : NEW_CLI_SESSION_TIP, onSelect: onReset },
              { label: 'Удалить сессию', icon: <Trash2 />, onSelect: onDelete, ...(cliLive ? { disabled: true, tip: CLI_LIVE_TIP } : {}) },
            ]}
          />
          {reworkOpen && task && <ReworkPopover task={task} anchor={moreAnchor} open onClose={() => {
            setReworkOpen(false); moreAnchor.current?.querySelector('button')?.focus()
          }} />}
          {techOpen && <Popover anchor={moreAnchor} open placement="bottom-end" label="Технические сведения" className="chat-tech-info"
            onClose={() => { setTechOpen(false); moreAnchor.current?.querySelector('button')?.focus() }}>
            <ChatTechnicalInfo session={session} onClose={() => { setTechOpen(false); moreAnchor.current?.querySelector('button')?.focus() }} />
          </Popover>}
        </div>
      </div>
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
function McpChip({ sessionId }: { sessionId: string }) {
  const parentId = useStore((s) => { const x = s.sessions.find((y) => y.id === sessionId); return x?.virtual ? x.parentId ?? null : null })
  const ownId = parentId ?? sessionId
  const status = useStore((s) => s.sessions.find((x) => x.id === ownId)?.mcpStatus)
  const link = useStore((s) => s.sessions.find((x) => x.id === ownId)?.harnessLink)
  const line = useStore((s) => {
    const list = s.messages[ownId] ?? []
    for (let i = list.length - 1; i >= 0; i--) if (list[i].kind === 'system' && isMcpStatus(list[i].text)) return list[i].text
    return null
  })
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  // session.mcpStatus from newer servers; older ones only wrote the «MCP: …» line into the chat
  // «configured» (ACP: the CLI reports no status): given to the agent, not seen in use yet — neither ✓ nor ✗
  const servers: { name: string; ok: boolean | null; reason?: string | null }[] = status?.map((m) => ({ name: m.name, ok: m.status === 'configured' ? null : /^connected$/i.test(m.status), reason: m.status })) ?? (line ? mcpServers(line) : [])
  const ok = servers.filter((x) => x.ok).length
  const bad = servers.some((x) => x.ok === false)
  const unknown = servers.some((x) => x.ok === null)
  if (!servers.length && !link) return null
  const whose = parentId ? 'MCP-серверы процесса родительского чата: встроенный субагент работает в нём' : 'MCP-серверы этого агента'
  return (
    <>
      <button ref={anchor} type="button" className="btn btn-sm btn-ghost mcp-chip" data-bad={bad || undefined} aria-expanded={open} aria-haspopup="dialog"
        aria-label={unknown ? `MCP-серверы чата, настроено: ${servers.length}` : `MCP-серверы чата, подключено ${ok} из ${servers.length}`} onClick={() => setOpen(!open)}
        data-tip={bad ? `Не все MCP-серверы запустились. ${whose}` : whose}>
        MCP {unknown ? servers.length : `${ok}/${servers.length}`}
      </button>
      <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} placement="bottom-end" role="dialog" label="MCP-серверы чата" className="mcp-pop">
        <p className="field-hint">{parentId ? 'Как у родительского чата: встроенный субагент работает в его процессе.' : unknown ? 'Эти серверы переданы агенту. В режиме ACP GigaCode не сообщает, какие из них запустились, поэтому ✓ ставится, когда сервер ответил агенту; серая точка значит «ещё не пользовался», а не «не подключён».' : 'Как их сообщил CLI в начале последнего хода.'}</p>
        {link && link.state !== 'connected' && <p className="field-hint" role="status">{link.state === 'unavailable' ? 'MCP харнесса недоступен.' : 'Связь с MCP харнесса не подтверждена.'} Запущенные исполнители сохраняются.</p>}
        <ul className="mcp-pop-list" tabIndex={0}>
          {servers.map((x) => (
            <li key={x.name} data-bad={x.ok === false || undefined} data-unknown={x.ok === null || undefined}>
              {x.ok ? <Check aria-hidden /> : x.ok === null ? <Circle aria-hidden /> : <X aria-hidden />}
              <span className="mono">{x.name}</span>
              {x.ok === false && <span className="muted">{x.reason ?? 'не запустился'}</span>}
            </li>
          ))}
        </ul>
      </Popover>
    </>
  )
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
      const updated = await tryApi<Session>('PATCH', `/sessions/${session.id}`, { includeDirs: next })
      if (updated) setState((st) => ({ sessions: upsertSession(st.sessions, updated) }))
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

function ChatTechnicalInfo({ session, onClose }: { session: Session; onClose: () => void }) {
  const messages = useStore(st => st.messages[session.id])
  const notes = messages?.filter(isChatTechnicalNote)
  const run = messages?.findLast(m => m.kind === 'user' && m.runInfo)?.runInfo
  const rows = [
    ['Агент', session.agent], ['Сессия Harness', session.id], ['WorkRun', session.routingId],
    ['Маршрут', session.workRoute?.reason], ['Модель CLI', session.cliModel],
    ['Запрошенная модель', session.model !== session.cliModel ? session.model : null],
    ['Транспорт чата', session.transport === 'acp' ? 'ACP' : session.transport === 'headless' ? 'Headless' : null],
    ['Режим последнего запуска', run?.cliMode ?? session.effectiveApprovalMode],
    ['Песочница запуска', run?.sandbox ?? (run?.sandbox === null ? 'Не запрошена Harness' : null)],
  ]
  return <>
    <header><strong>Технические сведения</strong><IconButton icon={<X />} label="Закрыть" onClick={onClose} /></header>
    <dl>{rows.filter(([, value]) => value).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {!!notes?.length && <details><summary>Служебные записи загруженной истории</summary>
      <ul>{notes.map(m => <li key={m.id}>{m.text}</li>)}</ul></details>}
  </>
}

/** Under the composer: where this chat runs. */
function WhereLine({ session }: { session: Session }) {
  // The project is the one whose worktree the chat runs in (a folder workspace may contain other projects' worktrees).
  const ws = useStore((s) => {
    const byWt = Object.entries(s.worktrees).find(([, list]) => list.some((w) => normPath(w.path) === normPath(session.cwd)))?.[0]
    return s.workspaces.find((w) => w.id === byWt) ?? s.workspaces.find((w) => w.id === session.workspaceId) ?? ownerWorkspace(s.workspaces, session.cwd)
  })
  const agent = useStore((s) => s.agents.find((a) => a.id === session.agent))
  const tree = useStore(st => ws && st.worktrees[ws.id]?.find(w => normPath(w.path) === normPath(session.cwd)))
  const origin = tree?.meta?.createdFrom
  const base = origin?.ref.replace(/^refs\/(?:heads|remotes|tags)\//, '')
  const label = base && /^[a-f0-9]{40,64}$/i.test(base) ? base.slice(0, 7) : base
  const parts: string[] = [agent?.label ?? session.agent]
  if (ws?.kind === 'root') parts.push(basename(ws.path) || ws.path)
  else if (ws) parts.push(ws.name)
  const here = basename(session.cwd)
  const showFolder = !session.branch && ws?.kind !== 'root' && !parts.includes(here) && (!ws || normPath(ws.path) !== normPath(session.cwd))
  return (
    <div className="chat-meta" data-tip={session.cwd}>
      {parts.map((p) => <span key={p}>{p}</span>)}
      {session.transport && <span aria-label="Транспорт этого чата">{session.transport === 'acp' ? 'ACP' : 'Headless'}</span>}
      {showFolder && <span className="mono">{here}</span>}
      {(session.branch || tree && !tree.main) && <div className="chat-ref-pair">
        {session.branch && <BranchPicker cwd={session.cwd} branch={session.branch}><Branch name={session.branch} /></BranchPicker>}
        {tree && !tree.main && <button type="button" className="chat-tree-base"
          data-tip={origin ? `Дерево создано от ${base} · ${origin.commit}. Открыть сведения` : 'Исходная ветка этого рабочего дерева не записана. Открыть сведения'}
          onClick={() => openWorktreeOverview(tree.path)}>
          {label ? <><span className="chat-ref-from">от</span>{' '}<span className="chat-base-name">{label}</span></> : 'База неизвестна'}
        </button>}
      </div>}
    </div>
  )
}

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
