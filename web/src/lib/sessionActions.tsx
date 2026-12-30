import { Archive, ArchiveRestore, Pencil, Pin, PinOff, Square, Trash2 } from 'lucide-react'
import { api, ApiError, errorText, qs, tryApi, type ApiOpts } from '../api'
import { activeTabOfView, closeSessionTab, closeTab, dirtyKey, getState, hasFeature, openDialog, openSession, setState, tabKey, toast, updateExistingSession, upsertSession, useStore, wtKey, type Tab } from '../store'
import { runAction, useActionJob } from './jobs'
import { diagnosticText } from './errorDiagnostic'
import { refreshSession } from './revive'
import { loadDraft, saveDraft } from './draft'
import { Button, type MenuItem } from '../components/ui'
import type { Session } from '../types'
import { cliLive } from './sessionState'
import { canKeepWorker, hasLocalWork, selectChildren, showFinishedSubagents, workerAction, type ChildTurn } from './finishedSubagents'
import { outboxForCleanup, outboxSessionId } from './outbox'
import { descendants } from './overview'
import { useCountdown } from './live'

export function requestCloseTabs(cwd: string, keys: string[], onClosed?: () => void) {
  const state = getState()
  const tabs = state.wt[wtKey(cwd)]?.tabs.filter((tab) => keys.includes(tabKey(tab))) ?? []
  if (!tabs.length) return
  const terminalOf = (tab: Tab) => tab.kind === 'session'
    ? state.sessions.find((session) => session.id === tab.id && session.kind === 'terminal')
    : undefined
  const dirty = tabs.some((tab) => state.dirty[dirtyKey(cwd, tabKey(tab))])
  const runningTerminal = tabs.some((tab) => {
    const terminal = terminalOf(tab)
    return terminal && terminal.status !== 'exited'
  })
  const close = async () => {
    const terminals: Session[] = []
    for (const tab of tabs) {
      const terminal = terminalOf(tab)
      if (terminal) { terminals.push(terminal); continue }
      if (tab.kind === 'session' && state.sessions.some((s) => s.id === tab.id && s.status === 'running') &&
          !loadDraft<boolean>('hint:close-running')) {
        saveDraft('hint:close-running', true)
        toast('Агент продолжает работать: сессия в боковой панели')
      }
      closeTab(cwd, tabKey(tab), true)
    }
    const failures: string[] = []
    for (const terminal of terminals) {
      if (!getState().sessions.some((s) => s.id === terminal.id)) continue
      try {
        await api('DELETE', `/sessions/${encodeURIComponent(terminal.id)}?force=1`)
        closeSessionTab(terminal.id)
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) closeSessionTab(terminal.id)
        else failures.push(errorText(e))
      }
    }
    if (failures.length) throw new Error(failures.join(' · '))
    onClosed?.()
    return true
  }
  if (!dirty && !runningTerminal) {
    void close().catch((e) => toast(errorText(e), 'error'))
    return
  }
  openDialog({
    kind: 'confirm', danger: true,
    title: tabs.length > 1 ? 'Закрыть вкладки?' : runningTerminal ? 'Закрыть терминал?' : 'Закрыть без сохранения?',
    text: [
      dirty && 'Несохранённые изменения в файлах пропадут.',
      runningTerminal && 'Оболочки и всё, что в них запущено, завершатся.',
    ].filter(Boolean).join(' '),
    ok: tabs.length > 1 ? 'Закрыть вкладки' : runningTerminal ? 'Закрыть терминал' : 'Закрыть без сохранения',
    wait: true, onConfirm: close,
  })
}

/** Why delete / archive are off while GigaCode writes this chat in a terminal (the menus' tooltip, the toast). */
export const CLI_LIVE_TIP = 'История внешнего CLI. Harness не подтвердил освобождение сессии.'

/** «Переподключить MCP»: a new agent process (its MCP servers start again) on the same CLI session — context kept. */
export function reconnectMcp(s: Pick<Session, 'id'>) {
  return runAction(`restart:${s.id}`, 'Переподключаем MCP в чате', async () => {
    await api('POST', `/sessions/${encodeURIComponent(s.id)}/restart`, { keepContext: true })
    toast('Агент перезапускается. Контекст чата сохранится', 'ok')
  }, { confirmOutcome: true })
}

export const BRANCH_CHAT_LABEL = 'Продолжить в новом чате'
export const BRANCH_CHAT_TIP = 'Открыть новый чат в этой папке со сводкой цели, прогресса и оставшихся шагов. Очередь и черновик останутся здесь. Агент запустится после вашего сообщения.'

export function canBranchChat(s: Session) {
  const shared = s.atRoot && s.role === 'coordinator' && !!s.routingId
  return s.kind === 'chat' && !s.parentId && !s.virtual && (!s.readOnly || shared) && s.role !== 'reviewer' &&
    !isLive(s) && !s.stopping && !s.executionQueued && !s.bgShells?.length &&
    (!s.orchestrationPlan || !!s.orchestrationPlan.settledAt) &&
    (!!s.turnCount || !!s.queue?.length || !!s.preview || !!s.interrupted || !!s.acpRecovery || !!s.branchedFrom)
}

/** Explicit branching opens a draft. An ordinary recovery keeps the existing chat. */
export function continueInNewChat(s: Session, branch = false) {
  return runAction(`continue:${s.id}:${branch}`, branch ? 'Создаём ответвление чата' : 'Создаём продолжение чата', async () => {
    const next = await api<Session>('POST', `/sessions/${encodeURIComponent(s.id)}/continue-in-new-chat`, branch ? { branch: true } : undefined)
    if (next) {
      setState((st) => ({ sessions: upsertSession(st.sessions, next) }))
      openSession(next.id)
    }
  }, { confirmOutcome: true })
}

export const newCliSession = (s: Pick<Session, 'id'>) =>
  runAction(`restart:${s.id}`, 'Перезапускаем сессию CLI', async () => {
    const state = await api<Session>('POST', `/sessions/${encodeURIComponent(s.id)}/restart`)
    if (state.status !== 'idle') throw new Error('Сессию CLI можно сменить после окончания хода')
    toast('Следующее сообщение начнёт новую сессию CLI', 'ok')
  }, { confirmOutcome: true })
export const NEW_CLI_SESSION_TIP = 'Новый процесс и новая сессия CLI: история в чате останется, но агент забудет весь разговор. Чтобы только перезапустить MCP-серверы, есть «Переподключить MCP»'

/** Still working: a turn running, or the CLI shutting down after its answer. */
export const isLive = (s: Session) => s.status === 'running' || !!s.turnClosing

/** A person's own chat whose turn ended after they last looked at it: «Ждут вас» · ответил, until opened. */
export const unseenReply = (s: Session) => s.kind === 'chat' && !s.parentId && !s.virtual && !s.archived && !isLive(s) && !s.waitingFor
  && (s.incompleteTurn == null || s.incompleteTurn !== s.turnCount)
  && (s.status === 'idle' || s.status === 'done') && (s.finishedAt ?? 0) > (s.dismissedAt ?? 0)

/** A sub-agent's «задача выполнена» not opened since it finished: a bright check in the sidebar, dimmed once seen. */
export const unseenDone = (s: Session) => s.status === 'done' && (s.finishedAt ?? 0) > (s.dismissedAt ?? 0)

export function tryPatchSession(id: string, patch: Record<string, unknown>, opts?: ApiOpts) {
  return updateExistingSession(id, () => tryApi<Session>('PATCH', `/sessions/${encodeURIComponent(id)}`, patch, opts))
}

/** Seen: out of «Ждут вас» (its answer, error or cut turn); the chat itself stays. */
export const dismissSession = (s: Session) => tryPatchSession(s.id, { dismissed: true })

type Preview = { eligible: ChildTurn[]; protectedCount: number; confirmation?: string; queued?: number }

function pendingChats(watched?: string) {
  const pending = new Set<string>()
  const inputs: unknown[] = []
  let sending = false
  for (const { item, unconfirmed } of outboxForCleanup()) {
    const ids = [item.sessionId, outboxSessionId(item), item.targetId]
    for (const id of ids) if (id) pending.add(id)
    if (watched && ids.includes(watched)) {
      inputs.push(item.id)
      if (unconfirmed) sending = true
    }
  }
  try {
    const saved = JSON.parse(localStorage.getItem('harness.ui.v2') ?? 'null')
    for (const id of Object.keys(saved?.drafts ?? {})) if (saved.drafts[id]) pending.add(id)
    for (const id of Object.keys(saved?.draftContents ?? {})) {
      const contents = saved.draftContents[id]
      if (contents?.reply || contents?.files?.length) pending.add(id)
    }
    if (watched) inputs.push(saved?.drafts?.[watched], saved?.draftContents?.[watched])
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key?.startsWith('harness.draft.question:')) {
        const id = JSON.parse(key.slice('harness.draft.question:'.length))[0]
        pending.add(id)
        if (watched && id === watched) inputs.push(key, localStorage.getItem(key))
      }
    }
  } catch { /* Storage can be disabled. In-memory drafts are checked separately. */ }
  const tab = activeTabOfView(getState())
  if (tab?.startsWith('s:') && document.querySelector('.chat [data-unsent-input="true"]')) pending.add(tab.slice(2))
  // The confirmation stays in memory. Never send local drafts to the server.
  if (watched) inputs.push(getState().drafts[watched], getState().draftContents[watched], loadDraft('reply:' + watched),
    loadDraft('chat-attachments:' + watched), loadDraft('chat-queue-draft:' + watched))
  return { pending, sending, version: watched ? JSON.stringify(inputs) : '' }
}

function childChats(s: Session) {
  return s.kind === 'chat' ? descendants(getState().sessions, s.id).map(n => n.s).filter(child => !child.archived && !child.virtual) : []
}

function teamSelection(s: Session, requested: ChildTurn[] = [], pending?: Set<string>) {
  const chats = childChats(s)
  return chats.length ? selectChildren(chats, requested, getState(), pending ?? pendingChats().pending) : { keep: [], children: [] }
}

function archiveBody(s: Session, stop = false) {
  const { keep } = teamSelection(s)
  return { archived: true, ...(stop && { stop }), ...(keep.length && { keepChildren: keep }) }
}

export async function deletionPreview(s: Session) {
  const preview = await api<Preview>('GET', `/sessions/${encodeURIComponent(s.id)}/deletion-preview`)
  const { pending, sending, version } = pendingChats(s.id)
  const { children, keep } = teamSelection(s, preview.eligible, pending)
  return { confirmation: preview.confirmation, queued: preview.queued ?? s.queue?.length ?? 0,
    localWork: s.kind === 'chat' && hasLocalWork(s.id, getState(), pending), sending, version,
    children, remaining: preview.protectedCount + preview.eligible.length - children.length, kept: keep.length }
}

/**
 * Archive (or bring back): hidden from the sidebar, transcript kept. Optimistic; says so if the server cannot.
 * A working session asks first («Остановить и убрать в архив»), then goes with stop: true.
 */
export async function archiveSession(s: Session, archived = true, { stop = false } = {}): Promise<boolean> {
  const before = getState().sessions.find((x) => x.id === s.id)
  if (!before) return false
  if (archived && cliLive(before)) { toast(CLI_LIVE_TIP, 'info'); return false }
  if (archived && !stop && isLive(before)) { openDialog({ kind: 'session-archive', id: s.id }); return false }
  const body = archived ? archiveBody(before, stop) : { archived }
  const optimistic = { ...before, archived }
  setState((st) => ({ sessions: st.sessions.map(x => x === before ? optimistic : x) }))
  if (archived) closeSessionTab(s.id)
  try {
    const saved = await api<Session>('PATCH', `/sessions/${encodeURIComponent(s.id)}`, body)
    if (!!saved?.archived !== archived) throw new Error('этот сервер ещё не умеет архивировать сессии')
    setState((st) => ({ sessions: upsertSession(st.sessions, saved, optimistic) }))
    if (archived) toast(`«${s.title || s.id}» в архиве — вернуть можно на экране «Агенты»`, 'ok')
    return true
  } catch (e) {
    setState((st) => ({ sessions: st.sessions.map(x => x === optimistic ? before : x) }))
    // it started working meanwhile: ask, like for a session known to be busy
    if (archived && !stop && e instanceof ApiError && e.status === 409) { openDialog({ kind: 'session-archive', id: s.id }); return false }
    toast(`Не удалось ${archived ? 'убрать в архив' : 'вернуть из архива'}: ${diagnosticText(errorText(e))}`, 'error')
    return false
  }
}

function archiveSkipReason(s: Session) {
  if (cliLive(s)) return CLI_LIVE_TIP
  if (isLive(s)) return 'Чат ещё работает'
  if (s.parentId && (s.pinnedAt || s.workerKeepOpen)) return 'Исполнитель закреплён или оставлен открытым'
  if (s.parentId && hasLocalWork(s.id, getState(), pendingChats().pending)) return 'У исполнителя есть несохранённая работа'
}

/** A parent may archive its children. Check the latest state before each PATCH and again before reporting. */
export async function archiveMany(list: Session[]) {
  const skipped = new Map<string, string>()
  const errors = new Map<string, string>()
  const requested = new Set<string>()
  for (const s of list) {
    if (requested.has(s.id)) continue
    let snapshot = getState().sessions.find(x => x.id === s.id)
    // The parent PATCH can finish before the batched WebSocket update for its children.
    if (!snapshot?.archived && snapshot?.parentId && requested.has(snapshot.parentId)) {
      try { snapshot = await refreshSession(s.id) }
      catch (e) {
        errors.set(s.id, `Не удалось проверить архив: ${diagnosticText(errorText(e))}`)
        continue
      }
    }
    if (snapshot?.archived) continue
    const reason = snapshot && archiveSkipReason(snapshot)
    if (!snapshot || reason) {
      skipped.set(s.id, reason ?? 'Чат больше недоступен')
      continue
    }
    try {
      requested.add(s.id)
      const saved = await api<Session>('PATCH', `/sessions/${encodeURIComponent(s.id)}`, archiveBody(snapshot))
      if (saved?.id === s.id && saved.archived) setState(st => ({ sessions: upsertSession(st.sessions, saved, snapshot) }))
    } catch (e) {
      errors.set(s.id, diagnosticText(errorText(e)).trim() || 'Неизвестная ошибка')
      if (e instanceof ApiError && e.responseLost && !getState().sessions.find(x => x.id === s.id)?.archived) {
        await refreshSession(s.id).catch(() => undefined) // Only read back the outcome. Never replay a PATCH.
      }
    }
  }
  const archived = new Set(getState().sessions.filter(s => s.archived).map(s => s.id))
  const done = new Set<string>()
  for (const { id } of list) {
    if (archived.has(id)) {
      done.add(id)
      skipped.delete(id)
      errors.delete(id)
      closeSessionTab(id)
    } else if (!skipped.has(id) && !errors.has(id)) errors.set(id, 'Архивация не подтверждена')
  }
  const summary = [done.size ? `В архиве: ${done.size}` : 'Ничего не убрано']
  if (errors.size) summary.push(`Не удалось убрать в архив: ${errors.size}. ${[...new Set(errors.values())].join(' · ')}`)
  if (skipped.size) summary.push(`Пропущено: ${skipped.size}. ${[...new Set(skipped.values())].join(' · ')}`)
  if (done.size) summary.push('Вернуть можно в разделе «Архив»')
  toast(summary.join(' · '), errors.size ? 'error' : skipped.size || !done.size ? 'info' : 'ok')
  return done
}

export const stopSession = (s: Pick<Session, 'id'>) => runAction(`stop:${s.id}`, 'Останавливаем сессию', async () => {
  await api('POST', `/sessions/${encodeURIComponent(s.id)}/stop`)
  toast('Команда остановки принята', 'ok')
})

export const stopTeam = (s: Session) => runAction(`stop:${s.id}`, 'Останавливаем команду', async () => {
  await api('POST', `/sessions/${encodeURIComponent(s.id)}/stop-team`, {
    planId: s.orchestrationPlan?.id ?? '', revision: s.orchestrationPlan?.revision ?? 0,
  })
  toast('Команда получила запрос на остановку', 'ok')
})

export function StopSessionButton({ sessionId, danger }: { sessionId: string; danger?: boolean }) {
  const busy = !!useActionJob(`stop:${sessionId}`)
  return <Button size="sm" variant={danger ? 'danger' : 'secondary'} icon={<Square />} busy={busy} onClick={() => void stopSession({ id: sessionId })}>
    {busy ? 'Останавливаем…' : 'Остановить'}
  </Button>
}

/** Delete with its history. Called from the confirm dialog, so a working one is stopped by the server (?force=1). */
export async function deleteSession(s: Session, preview: Awaited<ReturnType<typeof deletionPreview>>, include: boolean) {
  const current = getState().sessions.find(x => x.id === s.id)
  if (!current) return false
  if (cliLive(current)) throw new Error(CLI_LIVE_TIP)
  const { pending, sending, version } = pendingChats(s.id)
  if (sending) throw new Error('Приём сообщения не подтверждён. Проверьте исходящие сообщения в чате.')
  if (s.kind === 'chat' && (preview.version !== version || !preview.localWork && hasLocalWork(s.id, getState(), pending))) {
    throw new Error('Ввод в чате изменился. Проверьте чат и откройте подтверждение заново.')
  }
  const { confirmation } = preview
  const children = include ? preview.children : []
  const selection = teamSelection(current, children, pending)
  if (selection.children.length !== children.length) {
    throw new Error('Состояние исполнителей изменилось. Откройте диалог заново и проверьте список.')
  }
  const { keep } = selection
  const url = `/sessions/${encodeURIComponent(s.id)}`
  let removed = [s.id]
  if (children.length || keep.length) {
    const result = await api<{ removed: string[] }>('POST', url + '/delete-team', {
      force: isLive(s), confirmation, children, ...(keep.length && { keep }),
    })
    removed = result.removed
  } else {
    await api('DELETE', url + qs({ force: isLive(s) ? 1 : undefined, confirmation }))
  }
  for (const id of removed) closeSessionTab(id)
  const ids = new Set(removed)
  setState(st => ({ sessions: st.sessions.filter(session => !ids.has(session.id)) }))
  return true
}

const workerLabel = (s: Session) => s.workerKeepOpen ? 'Включить автозакрытие' : 'Оставить чат открытым'

function toggleWorkerKeep(s: Session) {
  const workerKeepOpen = !s.workerKeepOpen
  return runAction(workerAction(s), workerLabel(s), () => updateExistingSession(s.id,
    () => api<Session>('PATCH', `/sessions/${encodeURIComponent(s.id)}`, { workerKeepOpen })), { inline: true })
}

export function WorkerCloseNotice({ session: s, hasDraft }: { session: Session; hasDraft: boolean }) {
  const busy = !!useActionJob(workerAction(s))
  const keepFinished = useStore(st => showFinishedSubagents(st.settings))
  const left = useCountdown(hasDraft || s.workerKeepOpen ? null : s.workerClosesAt)
  if (!s.workerKeepOpen && !s.workerAutoClosed && !s.workerClosesAt && (s.pinnedAt || keepFinished || s.status !== 'running')) return null
  const tip = 'Автозакрытие убирает вкладку и скрывает чат из списка. История остаётся в команде.'
  return <div className="worker-close-notice" data-worker-id={s.id}>
    <span>{s.workerKeepOpen ? 'Чат останется открытым'
      : hasDraft ? 'Вкладка с черновиком останется открытой'
      : s.workerAutoClosed ? s.sidebarHidden ? 'Чат скрыт из списка' : 'Вкладка осталась открытой'
      : s.workerClosesAt ? <>Автозакрытие через <strong role="timer">{Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}</strong></>
      : s.plan ? 'Автозакрытие через 2 мин после приёмки шага или завершения плана'
      : 'Автозакрытие через 2 мин после успешного отчёта'}</span>
    <Button size="sm" busy={busy} tip={tip} onClick={() => void toggleWorkerKeep(s)}>
      {s.workerKeepOpen ? 'Включить автозакрытие' : 'Оставить'}
    </Button>
  </div>
}

/** The one menu of a session (sidebar row, agents card): rename, stop, archive, delete. */
export function sessionMenu(s: Session, rename?: () => void): MenuItem[] {
  if (s.virtual) return s.parentId ? [{ label: 'К родительскому чату', onSelect: () => openSession(s.parentId!) }] : []
  const lock = cliLive(s) ? { disabled: true, tip: CLI_LIVE_TIP } : {}
  return [
    ...(canBranchChat(s) ? [{ label: BRANCH_CHAT_LABEL, tip: BRANCH_CHAT_TIP, actionKey: `continue:${s.id}:true`, onSelect: () => void continueInNewChat(s, true) }] : []),
    ...(rename ? [{ label: 'Переименовать', icon: <Pencil />, onSelect: rename }] : []),
    ...(s.status === 'running' ? [{ label: 'Остановить', icon: <Square />, actionKey: `stop:${s.id}`, onSelect: () => stopSession(s) }] : []),
    ...(canKeepWorker(s) ? [{ label: workerLabel(s), actionKey: workerAction(s), onSelect: () => void toggleWorkerKeep(s) }] : []),
    ...(hasFeature('pin') && !s.archived && !s.virtual
      ? [s.pinnedAt ? { label: 'Открепить', icon: <PinOff />, onSelect: () => void pinSession(s, false) } : { label: 'Закрепить вверху', icon: <Pin />, onSelect: () => void pinSession(s, true) }]
      : []),
    s.archived
      ? { label: 'Вернуть из архива', icon: <ArchiveRestore />, onSelect: () => void archiveSession(s, false) }
      : { label: 'В архив', icon: <Archive />, onSelect: () => void archiveSession(s), ...lock },
    { label: 'Удалить…', icon: <Trash2 />, danger: true, divider: true, onSelect: () => openDialog({ kind: 'session-delete', id: s.id }), ...lock },
  ]
}

/** «Закрепить вверху» / «Открепить»: the sidebar's «Закреплённые». */
export const pinSession = (s: Session, pinned: boolean) => tryPatchSession(s.id, { pinned })

/** Rename via PATCH; the WS echo (or the answer) updates the store. */
export async function renameSession(s: Session, title: string) {
  const t = title.trim()
  if (!t || t === s.title) return
  await tryPatchSession(s.id, { title: t })
}
