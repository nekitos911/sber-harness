import { memo, useMemo, useId, useLayoutEffect, useRef, useState } from 'react'
import { approvalOption, questionModes, questionOptions } from '../AgentModes'
import { ArrowUp, ShieldCheck, Square } from 'lucide-react'
import { api, errorText, tryApi } from '../../api'
import { getState, setDraft, setState, toast, useFeature, useStore, upsertSession } from '../../store'
import { useComposerFiles, uploadDraftText } from './useComposerFiles'
import { clearDraftPastes, draftPastes, draftPasteSpans, pasteTag, saveDraftPaste } from '../../lib/pastedText'
import { ReplyPreview } from './MessageActions'
import type { Session, MessageReply } from '../../types'
import { Select } from '../ui'
import { isContextCompacting } from './contextCompaction'
import { REQUEST_PLACEHOLDER, useComposerSuggest } from './Suggest'
import { ModelPicker } from '../pickers/ModelPicker'
import { ContextRing } from './ContextRing'
import { FULL_ACCESS, modeShort, useSettings } from '../../lib/agents'
import { attachmentName, detachedRefs, displayRefs, isImagePath, numberImagesFirst, splitAttachments, withAttachments } from '../../lib/attachments'
import { deliver, OutboxStorageError } from '../../lib/outbox'
import { workerPlan } from '../../lib/workerName'
import { followupAction, followupKey, visibleFollowup } from '../../lib/followup'
import { useTextareaHeight } from '../../lib/useTextareaHeight'
import { loadDraft, saveDraft } from '../../lib/draft'
import { stopSession, stopTeam } from '../../lib/sessionActions'
import { descendants } from '../../lib/overview'
import { useActionJob } from '../../lib/jobs'
import { QueueList } from './QueueList'
import type { DraftFile as Att } from './composerHistory'

const dismissedFollowups = new Map<string, string>()

type DraftContents = {
  text: string
  files: Att[]
  reply: MessageReply | null
}
type QueueDraft = DraftContents & {
  clips: { slot: string; text: string }[]
  pendingId?: string
}
type QueueDrafts = { active: DraftContents | null; alternate: QueueDraft | null }

function sameReply(a: MessageReply | null, b: MessageReply | null) {
  if (!a || !b) return a === b
  return a.id === b.id && a.author === b.author && a.turn === b.turn && a.text === b.text && !!a.excerpt === !!b.excerpt
}

/** `force`: the person took over a chat GigaCode writes in a terminal — its messages go even so. */
export const Composer = memo(function Composer({ session, active, force = false, reply, onReply }: { reply?: MessageReply | null; onReply?: (value: MessageReply | null) => void; session: Session; active: boolean; force?: boolean }) {
  const agent = useStore((s) => s.agents.find((a) => a.id === session.agent))
  const settings = useSettings()
  const agentSettings = settings?.agents[session.agent]
  // Draft lives in the store: survives tab switches, remounts and reloads.
  const draftText = useStore((s) => s.drafts[session.id] ?? '')
  const submitted = useRef(false)
  const [pendingModel, setPendingModel] = useState<{ value: string | null } | null>(null)
  const queueFollowups = useStore(s => s.queueFollowups === true)
  const sendingPastes = useRef(false)
  const [sendingPasteFiles, setSendingPasteFiles] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  const queueDraftKey = `chat-queue-draft:${session.id}`
  const [initialQueueDrafts] = useState(() => loadDraft<QueueDrafts>(queueDraftKey))
  const [queueDraft, setQueueDraft] = useState(initialQueueDrafts?.alternate ?? null)
  const queueDrafts = useRef(initialQueueDrafts)
  const [returningQueueDraft, setReturningQueueDraft] = useState(false)
  const returningQueueDraftRef = useRef(false)
  const repliesOn = useFeature('assistant-reply')
  const files = useComposerFiles({ ref, session, draftText, readText: () => getState().drafts[session.id] ?? '',
    writeText: value => setDraft(session.id, value), discardFollowup: () => discardFollowup() })
  const { text, atts, attachments, setAttachments, history, caret, pastes, ime, composing, uploads } = files
  const [dismissedFollowup, setDismissedFollowup] = useState<string | null>(() => dismissedFollowups.get(session.id) ?? null)
  const connected = useStore((s) => s.conn === 'open')
  const descriptionId = useId()
  const pendingFollowup = session.promptSuggestion ? followupKey(session.id, session.promptSuggestion) : null
  const followup = visibleFollowup(session, {
    model: session.model || agentSettings?.model || null,
    active: active && (session.transport ?? agentSettings?.transport) !== 'headless' && (session.approvalMode ?? agentSettings?.approvalMode ?? agent?.approvalMode) !== 'plan',
    connected, text, attached: !!(atts.length || pastes.length || uploads), composing: ime, dismissed: dismissedFollowup,
  })
  const discardFollowup = () => {
    if (!pendingFollowup) return
    dismissedFollowups.set(session.id, pendingFollowup)
    setDismissedFollowup(pendingFollowup)
  }
  useLayoutEffect(() => {
    if (text || atts.length || uploads) discardFollowup()
  }, [pendingFollowup, text, atts.length, uploads])
  const running = session.status === 'running'
  const hasDraft = !!(text.trim() || atts.length)
  const activeTeam = useStore(st => !session.virtual && !session.archived && session.status !== 'stopped' &&
    (!!session.orchestrationPlan?.nodes.some(n => ['pending', 'dispatching', 'running', 'verifying'].includes(n.state)) ||
     descendants(st.sessions, session.id).some(({ s }) => !s.virtual && !s.archived && (s.status === 'running' || s.executionQueued || s.waitingFor))))
  const showStop = activeTeam || running && !hasDraft
  const compacting = isContextCompacting(session)
  const slash = text.trimStart().startsWith('/')
  const conversation = useStore(st => {
    const plan = workerPlan(session, st.sessions)
    return !!plan?.nodes.some(n => n.sessionId === session.id && n.id === session.plan?.nodeId) &&
      plan.nodes.every(n => n.state === 'accepted')
  })
  const savesPlanNote = useStore(st => {
    if (conversation) return false
    if (!session.plan) return false
    const node = workerPlan(session, st.sessions)?.nodes.find(n => n.id === session.plan?.nodeId)
    if (node && node.sessionId !== session.id) return false
    return !!session.report || !!node && !['running', 'verifying'].includes(node.state)
  })
  const sendLabel = savesPlanNote ? 'Сохранить заметку' : !running ? 'Отправить' :
    compacting || slash || queueFollowups ? 'Поставить в очередь' : 'Передать уточнение при первой возможности'
  const keyboardTip = savesPlanNote ? 'Enter · сохранить заметку' : compacting ? 'Enter · в очередь до конца сжатия' : `Enter · ${sendLabel.toLowerCase()}` +
    (running && !slash ? ` · Ctrl+Enter · ${queueFollowups ? 'уточнить сразу' : 'после ответа'}` : '')
  const stopPending = !!useActionJob(`stop:${session.id}`) || session.stopping

  useTextareaHeight(ref, text, 320, active)

  useLayoutEffect(() => { if (active && !document.activeElement?.closest('.tabbar')) ref.current?.focus() }, [active])
  useLayoutEffect(() => { submitted.current = false }, [text, atts])

  const suggest = useComposerSuggest({
    input: ref, text: active ? text : '', caret, cwd: session.cwd, agentId: session.agent, sessionId: session.id,
    onInsert: (start, end, value) => history.edit(text.slice(0, start) + value + text.slice(end), start + value.length),
  })

  const send = async (clarification = false, alternate = false) => {
    if (submitted.current || sendingPastes.current || uploads || pendingModel) return
    const original = getState().drafts[session.id] ?? ''
    let draft = original.trim()
    const clips = draftPastes(session.id, draft)
    const leadingClip = clips[0] && draft.startsWith(pasteTag(clips[0].slot)) ? clips[0] : undefined
    const slashCommand = (leadingClip?.text.trimStart() ?? draft).startsWith('/')
    if (reply && slashCommand) {
      toast('Снимите цитату перед отправкой команды', 'info')
      return
    }
    if (clips.length) {
      sendingPastes.current = true
      setSendingPasteFiles(true)
      try {
        const uploaded = await uploadDraftText(session.id, draft, clips)
        if (!uploaded) return
        if ((getState().drafts[session.id] ?? '') !== original) {
          toast('Черновик изменился. Нажмите «Отправить» ещё раз', 'info')
          return
        }
        draft = uploaded
      } finally {
        sendingPastes.current = false
        setSendingPasteFiles(false)
      }
    }
    const body = withAttachments(draft, attachments.current.map((a) => a.path))
    if (!body) return
    submitted.current = true
    const current = getState().sessions.find((s) => s.id === session.id)
    const queue = slashCommand || !!current && (isContextCompacting(current) || current.status === 'running' && queueFollowups !== alternate)
    try {
      void deliver(session.id, body, queue ? 'queue' : 'steer', force, false,
        session.plan && clarification ? 'clarification' : conversation ? 'conversation' : undefined, reply)
    } catch (error) {
      submitted.current = false
      if (!(error instanceof OutboxStorageError)) throw error
      toast(error.message + ' Черновик остался в поле ввода.', 'error')
      return
    }
    clearDraftPastes(session.id)
    if (reply) onReply?.(null)
    history.reset()
  }

  const draftSnapshot = (): DraftContents => {
    const text = getState().drafts[session.id] ?? ''
    return { text, files: attachments.current, reply: loadDraft('reply:' + session.id) ?? reply ?? null }
  }
  const occupied = (draft: DraftContents) => !!(draft.text || draft.files.length || draft.reply)
  const rememberQueueDrafts = (active: DraftContents | null, alternate: QueueDraft | null) => {
    const next = active || alternate ? { active, alternate } : null
    saveDraft(queueDraftKey, next)
    if (JSON.stringify(loadDraft(queueDraftKey)) !== JSON.stringify(next)) {
      toast('Не удалось сохранить отдельный черновик.', 'error')
      return false
    }
    queueDrafts.current = next
    setQueueDraft(alternate)
    return true
  }
  useLayoutEffect(() => {
    const saved = queueDrafts.current?.active
    if (!saved || getState().drafts[session.id]) return
    setAttachments(saved.files)
    setDraft(session.id, saved.text)
    if (!sameReply(reply ?? null, saved.reply)) onReply?.(saved.reply)
  }, [session.id])
  useLayoutEffect(() => {
    const saved = queueDrafts.current
    if (!saved?.active) return
    const current = draftSnapshot()
    if (JSON.stringify(current) !== JSON.stringify(saved.active)) {
      rememberQueueDrafts(occupied(current) ? current : null, saved.alternate)
    }
  }, [draftText, atts, reply])
  const openQueueDraft = (next: QueueDraft, merge: boolean) => {
    if (!ref.current || composing.current || uploads || sendingPastes.current) return
    if (next.reply && (!repliesOn || !onReply)) {
      toast('Включите ответы с цитатой, чтобы открыть черновик с цитатой.', 'info')
      return
    }
    const current = draftSnapshot()
    if (merge && occupied(current) && !sameReply(current.reply, next.reply)) return
    const currentSlots = new Map(draftPastes(session.id, next.text).map(clip => [clip.slot, clip.text]))
    let restored = next.text
    try {
      for (const span of draftPasteSpans(next.text).reverse()) {
        const clip = next.clips.find(clip => clip.slot === span.slot)
        if (clip && currentSlots.get(clip.slot) !== clip.text) {
          const tag = pasteTag(saveDraftPaste(session.id, clip.text))
          restored = restored.slice(0, span.start) + tag + restored.slice(span.end)
        }
      }
    } catch { toast('Не удалось открыть сохранённую вставку.', 'error'); return }
    const previous = merge ? detachedRefs(current.text, current.files) : ''
    const files = merge ? current.files : []
    const added = restored.replace(/\[(Файл|Изображение) №(\d+)\]/g, (tag, kind, n) =>
      Number(n) > 0 && Number(n) <= next.files.length ? `[${kind} №${files.length + Number(n)}]` : tag)
    const ordered = numberImagesFirst(previous + (previous && added && !previous.endsWith('\n') ? '\n' : '') + added,
      [...files, ...next.files])
    const parked = !merge && occupied(current) ? { ...current, clips: draftPastes(session.id, current.text) } : null
    if (!rememberQueueDrafts({ text: ordered.text, files: ordered.files, reply: next.reply }, parked)) return
    if (!merge || !occupied(current)) history.reset()
    const value = displayRefs(ordered.text, ordered.files)
    history.edit(value, value.length, ordered.files)
    if (!sameReply(current.reply, next.reply)) onReply?.(next.reply)
  }
  const currentRestore = useRef({ draftSnapshot, openQueueDraft })
  useLayoutEffect(() => { currentRestore.current = { draftSnapshot, openQueueDraft } })
  const restoreQueued = async (id: string, body: string, previousReply: MessageReply | undefined, cancel: () => Promise<boolean>) => {
    if (!ref.current || returningQueueDraftRef.current) return
    if (previousReply && (!getState().features.includes('assistant-reply') || !onReply)) {
      toast('Включите ответы с цитатой, чтобы вернуть сообщение с цитатой.', 'info')
      return
    }
    const saved = queueDrafts.current?.alternate
    if (saved && saved.pendingId !== id) {
      toast('В чате уже есть два черновика. Завершите один из них перед новым возвратом.', 'info')
      return
    }
    const { text, paths } = splitAttachments(body)
    const files = paths.map(path => ({ path, name: attachmentName(path), image: isImagePath(path) }))
    const restored = detachedRefs(text, files)
    const next: QueueDraft = { text: restored, files, reply: previousReply ?? null, clips: draftPastes(session.id, restored) }
    const current = currentRestore.current.draftSnapshot()
    const separate = occupied(current) && !sameReply(current.reply, next.reply)
    if (separate && !window.confirm('У сообщений разные цитаты или цитата есть только у одного из них. Вернуть сообщение отдельно и сохранить текущий черновик?')) return
    if (!rememberQueueDrafts(occupied(current) ? current : null, { ...next, pendingId: id })) return
    returningQueueDraftRef.current = true
    setReturningQueueDraft(true)
    try {
      if (await cancel() && rememberQueueDrafts(queueDrafts.current?.active ?? null, next)) {
        currentRestore.current.openQueueDraft(next, !separate)
      }
    } finally {
      returningQueueDraftRef.current = false
      setReturningQueueDraft(false)
    }
  }

  const [modePending, setModePending] = useState(false)
  const [modeError, setModeError] = useState<string | null>(null)
  const lastLaunch = useStore((s) => s.messages[session.id]?.findLast((message) => message.kind === 'user' && !!message.runInfo), active)
  // Typing and moving the caret do not change the model, approval or context controls.
  const controls = useMemo(() => {
    const setModel = async (model: string | null) => {
      if (pendingModel) return
      setPendingModel({ value: model })
      try {
        const s = await tryApi<Session>('PATCH', `/sessions/${session.id}`, { model }, { timeoutMs: 12000 })
        if (s) setState((st) => ({ sessions: upsertSession(st.sessions, s) }))
      } finally { setPendingModel(null) }
    }
    const setMode = async (approvalMode: string) => {
      setModePending(true)
      setModeError(null)
      try {
        const saved = await api<Session>('PATCH', `/sessions/${session.id}`, { approvalMode })
        setState((st) => ({ sessions: upsertSession(st.sessions, saved) }))
      } catch (error) { setModeError(errorText(error)) }
      finally { setModePending(false) }
    }

    const policy = session.approvalPolicy
    const mode = (policy?.scope === 'restricted' ? policy.mode : policy?.requested) ?? session.approvalMode ?? agentSettings?.approvalMode ?? agent?.approvalMode ?? ''
    const cliMode = lastLaunch?.runInfo?.cliMode ?? session.effectiveApprovalMode
    const onThisTurn = running && session.phase === 'streaming' && lastLaunch?.turn === session.turnCount
    const rootFull = policy?.scope === 'delegated' && (FULL_ACCESS.has(mode) || mode === 'auto-full')
    const rootShell = rootFull && lastLaunch?.runInfo?.rootShell
    const rootEdit = rootFull && !!lastLaunch?.runInfo?.rootEditors?.length
    const limitedHeadless = session.launcherId === 'gigacode' && session.transport === 'headless' &&
      !!cliMode && !FULL_ACCESS.has(cliMode)
    const policyNotice = rootEdit && rootShell ? 'В общей папке координатор может менять файлы и запускать команды с правами процесса'
      : rootEdit ? 'Координатор может менять файлы в общей папке'
      : rootShell ? 'Координатор может запускать команды с правами процесса в общей папке'
      : policy?.scope === 'delegated' ? `Выбор для исполнителей · координатор: ${modeShort(policy.mode ?? 'default')}`
      : policy?.scope === 'restricted' ? `Доступ ограничен ролью или профилем · ${modeShort(policy.mode ?? mode)}` : null
    const questionMode = session.autonomy ? questionModes[session.autonomy] : null
    const autonomy = questionMode?.label
    const AutonomyIcon = questionMode?.Icon ?? ShieldCheck
    const modeDescription = [
      session.readOnly && !rootShell && !rootEdit && 'Доступ к рабочей области: только чтение.',
      autonomy && `Самостоятельность: ${autonomy.toLowerCase()}.`,
      policyNotice ? `${policyNotice}.` : `Выбрано для следующих сообщений: ${modeShort(mode)}.`,
      limitedHeadless && 'В неинтерактивном режиме CLI может отклонить команду до подтверждения. Для согласования во время работы используйте ACP.',
      cliMode ? `${onThisTurn ? 'Текущий ход CLI' : 'Параметры последней попытки запуска CLI'}: ${modeShort(cliMode)}.` : 'Режим запуска CLI ещё не зафиксирован.',
      lastLaunch?.runInfo ? `Песочница этого запуска: ${lastLaunch.runInfo.sandbox ?? 'выключена'}.` : null,
    ].filter(Boolean).join(' ')
    const modeLabels = { ...agentSettings?.approvalModeLabels, ...agent?.approvalModeLabels }
    const modes = agentSettings?.approvalModes ?? agent?.approvalModes ?? (mode ? [mode] : [])
    return <>
      {modes.length > 0 && (
        <Select
          size="sm"
          label={policy?.scope === 'delegated' ? 'Подтверждения исполнителей' : 'Режим подтверждений'}
          description={modeDescription}
          compactHints
          className={'composer-mode-icon' + (FULL_ACCESS.has(mode) ? ' mode-access' : '')}
          triggerIcon={approvalOption(mode, modeLabels).icon}
          placement="top-start"
          value={mode}
          busy={modePending}
          invalid={!!modeError}
          onChange={(m) => void setMode(m)}
          display={session.readOnly && !rootFull && !rootShell && !rootEdit ? 'Только чтение' : modeShort(mode)}
          options={modes.map((m) => {
            const option = approvalOption(m, modeLabels)
            const disabled = !!policy && !policy.options.includes(m)
            const hint = disabled ? policy.scope === 'delegated' ? 'Профиль не поддерживает ограниченный режим координатора.' :
              'Режим ограничен ролью или профилем этого агента.' : option.hint
            return { ...option, hint, disabled }
          })}
        />
      )}
      {autonomy && (session.virtual
        ? <span className={'composer-mode-icon inherited' + (session.autonomy === 'no_questions' ? ' mode-access' : '')} role="img" tabIndex={0} aria-label={'Самостоятельность координатора · ' + autonomy} data-tip={'Самостоятельность координатора. ' + questionMode?.hint}><AutonomyIcon aria-hidden /></span>
        : <Select size="sm" label="Самостоятельность" className={'composer-mode-icon' + (session.autonomy === 'no_questions' ? ' mode-access' : '')} placement="top-start"
            compactHints description={'Когда агент задаёт вопросы. ' + questionMode?.hint} triggerIcon={<AutonomyIcon aria-hidden />}
            display={session.autonomyInherited ? 'Как у родителя · ' + autonomy : autonomy}
            value={session.autonomyInherited ? 'inherit' : session.autonomy!}
            options={session.parentId ? [{ value: 'inherit', label: 'Как у родителя', hint: 'Следовать выбору в родительском чате' }, ...questionOptions] : questionOptions}
            onChange={async value => {
              const saved = await tryApi<Session>('PATCH', `/sessions/${session.id}`, { autonomy: value })
              if (saved) setState(st => ({ sessions: upsertSession(st.sessions, saved) }))
            }} />)}
      <span className="grow" />
      <ModelPicker
        agentId={session.agent}
        openKey={session.id}
        label="Модель"
        value={pendingModel ? pendingModel.value : session.model}
        current={session.cliModel}
        turn={{ running, confirmed: session.cliModelTurn === session.turnCount, requested: session.modelSelection?.requested, saving: !!pendingModel }}
        disabled={!!pendingModel}
        onChange={(model) => void setModel(model)}
      />
      <ContextRing session={session} running={running} />
    </>
  }, [session, agentSettings, agent, lastLaunch, running, modePending, modeError, pendingModel])

  return (
    <>
    <QueueList session={session} restore={restoreQueued} />
    {queueDraft && !returningQueueDraft && !session.queue?.some(item => item.id === queueDraft.pendingId) &&
      <button type="button" className="link-btn" disabled={ime || !!uploads || sendingPasteFiles}
        onClick={() => {
          if (queueDraft.pendingId && !window.confirm('Отмена в очереди не подтверждена. Возможно, агент уже получил сообщение. Открыть сохранённую копию?')) return
          openQueueDraft(queueDraft, false)
        }}>
        {queueDraft.pendingId ? 'Открыть сохранённую копию' : 'Открыть другой черновик'}
      </button>}
    <div className="composer" data-unsent-input={!!(uploads || sendingPasteFiles || pendingModel || reply || atts.length || queueDraft) || undefined}
      {...files.dragProps}>
      {reply && <ReplyPreview sessionId={session.id} reply={reply} remove={() => onReply?.(null)} />}
      {files.preview}
      <div className="composer-field">
      {files.mirror}
      {followup && <div className="composer-ghost" aria-hidden="true">
        <span>{followup.text.trimEnd()}</span><kbd>Tab</kbd>
      </div>}
      <textarea
        ref={ref}
        rows={1}
        className="composer-input"
        data-followup={!!followup || undefined}
        aria-describedby={followup ? descriptionId : undefined}
        aria-keyshortcuts={followup ? 'Tab ArrowRight Escape' : undefined}
        placeholder={followup ? undefined : (compacting ? 'Сообщение дождётся конца сжатия' : session.waitingFor === 'answer' ? session.waitingForCoordinator ? 'Ждём решения координатора' : 'Ответьте в карточке вопроса' : session.status === 'stopped' ? 'Остановлено. Следующее сообщение продолжит работу' : REQUEST_PLACEHOLDER)}
        aria-label="Сообщение агенту"
        value={text}
        onChange={(e) => {
          if (e.currentTarget.value) discardFollowup()
          history.onChange(e)
        }}
        {...files.inputProps}
        onKeyDown={(e) => {
          if (history.onKeyDown(e)) return
          if (suggest.onKeyDown(e)) return
          const action = followupAction(e, !!followup)
          if (followup && action) {
            e.preventDefault()
            e.stopPropagation()
            discardFollowup()
            if (action === 'accept') {
              history.edit(followup.text)
            }
            return
          }
          if (files.handleDelete(e)) return
          if (e.key !== 'Enter' || e.shiftKey) return
          e.preventDefault()
          if (!e.repeat) void send(false, e.ctrlKey || e.metaKey)
        }}
      />
      </div>
      {suggest.popover}
      {followup && <span id={descriptionId} className="sr-only">
        Агент предлагает текст «{followup.text}». Tab или стрелка вправо подставят его. Escape скроет подсказку.
      </span>}
      <div className="composer-bar">
        {files.picker}
        {controls}
        <div className="composer-actions" data-split={hasDraft && (running || !!session.plan) || undefined}>
          {showStop && (
            <button type="button" className="composer-stop" disabled={stopPending} onClick={() => void (activeTeam ? stopTeam(session) : stopSession(session))}
              aria-label={activeTeam ? 'Остановить команду' : session.executionQueued ? 'Остановить ожидающий ход' : 'Остановить агента'}
              data-tip={stopPending ? 'Останавливаем…' : activeTeam ? 'Остановить этот чат и исполнителей' : 'Остановить'}>
              <Square aria-hidden />
            </button>
          )}
          {(!showStop || hasDraft) && (
            <button type="button" className="composer-send" onClick={() => void send()} disabled={!!uploads || sendingPasteFiles || !hasDraft || !!pendingModel}
              aria-label={sendLabel} aria-busy={sendingPasteFiles || undefined}
              data-tip={pendingModel ? 'Сохраняем выбор модели' : sendingPasteFiles ? 'Сохраняем вставленный текст' : keyboardTip}>
              <ArrowUp aria-hidden />
            </button>
          )}
          {hasDraft && session.plan && (
            <Select size="sm" className="delivery-menu" label="Назначение сообщения" display="" value="send" options={[
                { value: 'send', label: savesPlanNote ? 'Сохранить заметку' : 'Сообщение исполнителю' },
                { value: 'clarification', label: 'Отправить уточнение требований', hint: 'Координатор получит запрос на пересмотр плана.' },
              ]}
              compactHints disabled={slash || compacting}
              placement="top-end" onChange={v => { if (v === 'clarification') void send(true) }} />
          )}
        </div>
      </div>
      {savesPlanNote && <div className="composer-policy muted">Справочное сообщение сохранится как заметка. Исполнитель не получит его.</div>}
      {modeError && <div className="composer-policy" role="alert">{modeError}</div>}
    </div>
    </>
  )
})
