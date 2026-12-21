import { Archive, ArchiveRestore, Pencil, Pin, PinOff, Square, Trash2 } from 'lucide-react'
import { api, ApiError, errorText, tryApi, type ApiOpts } from '../api'
import { closeSessionTab, closeTab, dirtyKey, getState, hasFeature, openDialog, openSession, setState, tabKey, toast, updateExistingSession, upsertSession, useStore, without, wtKey, type Tab } from '../store'
import { runAction, useActionJob } from './jobs'
import { loadDraft, saveDraft } from './draft'
import { Button, type MenuItem } from '../components/ui'
import type { Session } from '../types'
import { cliLive } from './sessionState'
import { canKeepWorker, showFinishedSubagents, workerAction } from './finishedSubagents'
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

/** «Новая сессия CLI» (was «Сбросить статус»): a fresh CLI session; the transcript stays, the agent's memory of it does not. */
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

/**
 * Archive (or bring back): hidden from the sidebar, transcript kept. Optimistic; says so if the server cannot.
 * A working session asks first («Остановить и убрать в архив»), then goes with stop: true.
 */
export async function archiveSession(s: Session, archived = true, { stop = false } = {}): Promise<boolean> {
  const before = getState().sessions.find((x) => x.id === s.id)
  if (!before) return false
  if (archived && cliLive(before)) { toast(CLI_LIVE_TIP, 'info'); return false }
  if (archived && !stop && isLive(before)) { openDialog({ kind: 'session-archive', id: s.id }); return false }
  const optimistic = { ...before, archived }
  setState((st) => ({ sessions: st.sessions.map(x => x === before ? optimistic : x) }))
  if (archived) closeSessionTab(s.id)
  try {
    const saved = await api<Session>('PATCH', `/sessions/${encodeURIComponent(s.id)}`, archived && stop ? { archived, stop: true } : { archived })
    if (!!saved?.archived !== archived) throw new Error('этот сервер ещё не умеет архивировать сессии')
    setState((st) => ({ sessions: upsertSession(st.sessions, saved, optimistic) }))
    if (archived) toast(`«${s.title || s.id}» в архиве — вернуть можно на экране «Агенты»`, 'ok')
    return true
  } catch (e) {
    setState((st) => ({ sessions: st.sessions.map(x => x === optimistic ? before : x) }))
    // it started working meanwhile: ask, like for a session known to be busy
    if (archived && !stop && e instanceof ApiError && e.status === 409) { openDialog({ kind: 'session-archive', id: s.id }); return false }
    toast(`Не удалось ${archived ? 'убрать в архив' : 'вернуть из архива'}: ${errorText(e)}`, 'error')
    return false
  }
}

/** «В архив» for several chats at once (the agents screen): one toast for all; the server refuses a working one. */
export async function archiveMany(list: Session[]) {
  let done = 0
  for (const s of list) {
    const snapshot = getState().sessions.find(x => x.id === s.id)
    if (!snapshot || cliLive(snapshot) || isLive(snapshot)) continue
    try {
      const saved = await api<Session>('PATCH', `/sessions/${encodeURIComponent(s.id)}`, { archived: true })
      if (!saved?.archived) continue
      setState((st) => ({ sessions: upsertSession(st.sessions, saved, snapshot) }))
      if (!getState().sessions.find(x => x.id === s.id)?.archived) continue
      closeSessionTab(s.id)
      done++
    } catch { /* counted as skipped below */ }
  }
  const skipped = list.length - done
  toast(done ? `В архиве: ${done}${skipped ? ` · пропущено ${skipped} (работают или заняты)` : ''} — вернуть можно в «Архив»` : 'Ничего не убрано: эти чаты работают или заняты', done ? 'ok' : 'info')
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
export async function deleteSession(s: Session) {
  if (cliLive(getState().sessions.find((x) => x.id === s.id) ?? s)) { toast(CLI_LIVE_TIP, 'info'); return false }
  if ((await tryApi<unknown>('DELETE', `/sessions/${encodeURIComponent(s.id)}?force=1`)) === undefined) return false
  closeSessionTab(s.id)
  setState((st) => ({ sessions: without(st.sessions, s.id) }))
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
  const lock = cliLive(s) ? { disabled: true, tip: CLI_LIVE_TIP } : {}
  return [
    ...(s.kind === 'chat' && !s.virtual && !isLive(s) ? [{ label: 'Создать отдельное ответвление', onSelect: () => void continueInNewChat(s, true), ...lock }] : []),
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
