import { memo, useMemo, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { approvalOption, questionModes, questionOptions } from '../AgentModes'
import { ArrowUp, Image, Plus, ShieldAlert, ShieldCheck, Square, X } from 'lucide-react'
import { api, errorText, tryApi } from '../../api'
import { getState, setDraft, setState, toast, useFeature, useStore, upsertSession } from '../../store'
import { ChatAttachment } from './ChatAttachment'
import { PastedTextChip } from './PastedTextChip'
import { clearDraftPastes, draftPastes, draftPasteSpans, encodePasteDraft, isLargePaste, MAX_PASTED_BYTES, pasteDeleteSpan, pasteTag, saveDraftPaste, uploadPaste, type PasteRef } from '../../lib/pastedText'
import { PROJECT_FILE, projectFileDrop } from '../../lib/mention'
import { ReplyPreview } from './MessageActions'
import type { Session, MessageReply } from '../../types'
import { IconButton, Select } from '../ui'
import { isContextCompacting } from './contextCompaction'
import { MentionMirror, REQUEST_PLACEHOLDER, useComposerSuggest } from './Suggest'
import { ModelPicker } from '../pickers/ModelPicker'
import { ContextRing } from './ContextRing'
import { FULL_ACCESS, modeShort, useSettings } from '../../lib/agents'
import { attachmentName, attRef, deleteRefs, detachedRefs, displayRefs, dropRefs, insertRef, isImagePath, numberImagesFirst, plainRefs, refSpans, snapCaret, splitAttachments, withAttachments } from '../../lib/attachments'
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
import { useComposerHistory } from './useComposerHistory'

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
  const [caret, setCaret] = useState(0)
  const [scroll, setScroll] = useState(0)
  const fileInput = useRef<HTMLInputElement>(null) // «+»: the system's file dialog
  const attDraftKey = `chat-attachments:${session.id}`
  const [atts, setAtts] = useState(() => loadDraft<Att[]>(attDraftKey) ?? [])
  const text = useMemo(() => displayRefs(draftText, atts), [draftText, atts])
  const previews = atts.length ? atts.map((file, i) => ({ file, number: i + 1 }))
    .filter(({ file, number }) => file.image || !draftText.includes(attRef(number, false))) : []
  const attachments = useRef(atts)
  const setAttachments = (next: Att[]) => {
    attachments.current = next
    setAtts(next)
    saveDraft(attDraftKey, next.length ? next : null)
  }
  const pastes = draftPastes(session.id, text)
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
  const composing = useRef(false)
  const [ime, setIme] = useState(false)
  const [uploads, setUploads] = useState(0)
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
  const savesPlanNote = useStore(st => {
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

  const history = useComposerHistory(ref, session.id, text, (value, files) => {
    if (files !== attachments.current) setAttachments(files)
    setDraft(session.id, files.length ? plainRefs(value) : value)
  }, setCaret, atts)
  const suggest = useComposerSuggest({
    input: ref, text: active ? text : '', caret, cwd: session.cwd, agentId: session.agent, sessionId: session.id,
    onInsert: (start, end, value) => history.edit(text.slice(0, start) + value + text.slice(end), start + value.length),
  })

  /**
   * «+» (the system's own file dialog), Ctrl+V with an image, a file dropped on the input: the browser gives the bytes,
   * never the path, so a copy is saved in the chat's folder. Only images need a separate preview.
   */
  const attach = async (files: File[]) => {
    if (!files.length) return
    discardFollowup()
    setUploads((count) => count + 1)
    try { await uploadAttachments(files) }
    finally { setUploads((count) => count - 1) }
  }

  const uploadAttachments = async (files: File[]) => {
    const uploaded: Att[] = []
    for (const f of files) {
      const r = await tryApi<{ path: string }>('POST', `/sessions/${session.id}/attachments?name=${encodeURIComponent(f.name || 'file')}`, f)
      if (!r) break
      uploaded.push({ path: r.path, name: f.name || 'файл', image: isImagePath(r.path) })
    }
    if (!uploaded.length) return
    // Apply one picker/drop operation to the latest draft, including edits made during the upload.
    let filesNow = attachments.current
    let cur = detachedRefs(displayRefs(getState().drafts[session.id] ?? '', filesNow), filesNow)
    let at = ref.current?.selectionStart ?? cur.length
    for (const file of uploaded) {
      // «[Изображение №1]» where the caret was (as in Orca): the agent sees which part of the question the file is about
      const next = insertRef(cur, Math.min(at, cur.length), attRef(filesNow.length + 1, file.image))
      const ordered = numberImagesFirst(next.text, [...filesNow, file])
      filesNow = ordered.files
      cur = displayRefs(ordered.text, filesNow)
      const index = filesNow.indexOf(file) + 1
      const span = refSpans(cur, filesNow).find(r => r.n === index)
      at = span ? span.end + Number(next.text[next.caret - 1] === ' ') : next.caret
    }
    history.edit(cur, at, filesNow)
  }
  const unattach = (a: Att) => {
    const i = attachments.current.indexOf(a)
    if (i < 0) return
    const remaining = attachments.current.filter((x) => x !== a)
    const next = displayRefs(dropRefs(text, [i + 1], attachments.current), remaining)
    const at = refSpans(text, attachments.current).find(span => span.n === i + 1)?.start ?? next.length
    history.edit(next, Math.min(at, next.length), remaining)
  }
  const inlineAttachment = (index: number, image: boolean) => {
    const file = atts[index]
    if (!file || file.image !== image) return null
    return <span className="draft-file">
      {file.image ? <span className="draft-image" aria-hidden><Image />Изображение №{index + 1}</span> : <>
        <ChatAttachment cwd={session.cwd} path={file.path} draft={file} />
        <button type="button" className="icon-btn" aria-label={`Убрать ${file.name}`} onClick={() => unattach(file)}><X /></button>
      </>}
    </span>
  }
  /** Backspace / Delete at a mention takes it whole, and its file with it (the later ones renumber). */
  const deleteKey = (e: KeyboardEvent<HTMLTextAreaElement>, range?: { start: number; end: number }) => {
    const el = e.currentTarget
    const r = deleteRefs(text, range?.start ?? el.selectionStart, range?.end ?? el.selectionEnd, e.key === 'Backspace', attachments.current)
    if (!r) return false
    e.preventDefault()
    history.edit(r.text, r.caret, attachments.current.filter((_, i) => !r.refs.includes(i + 1)))
    return true
  }
  const replaceSelection = (start: number, end: number, inserted: string) => {
    history.edit(text.slice(0, start) + inserted + text.slice(end), start + inserted.length)
  }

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
      const bySlot = new Map(clips.map((clip) => [clip.slot, new Blob([clip.text]).size]))
      const bytes = draftPasteSpans(draft).reduce((total, { slot }) => total + (bySlot.get(slot) ?? 0), 0)
      if (bytes > MAX_PASTED_BYTES) {
        toast('Вставленный текст превышает 10 МБ. Уберите часть текста перед отправкой', 'error')
        return
      }
      sendingPastes.current = true
      setSendingPasteFiles(true)
      try {
        const uploaded = new Map<string, PasteRef>()
        for (const clip of clips) {
          const ref = await uploadPaste(session.id, clip)
          if (!ref) return
          uploaded.set(clip.slot, ref)
        }
        if ((getState().drafts[session.id] ?? '') !== original) {
          toast('Черновик изменился. Нажмите «Отправить» ещё раз', 'info')
          return
        }
        draft = encodePasteDraft(draft, uploaded)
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
        session.plan && clarification ? 'clarification' : undefined, reply)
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
    const partialAccess = FULL_ACCESS.has(mode) && (limitedHeadless ||
      (policy?.scope === 'delegated' || session.readOnly) && !(rootShell && rootEdit))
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
          className={'composer-mode-icon' + (FULL_ACCESS.has(mode) && !partialAccess ? ' mode-access' : '')}
          triggerIcon={partialAccess ? <ShieldAlert aria-hidden /> : approvalOption(mode, modeLabels).icon}
          placement="top-start"
          value={mode}
          busy={modePending}
          invalid={!!modeError}
          onChange={(m) => void setMode(m)}
          display={partialAccess ? 'Ограниченный доступ · ' + modeShort(mode) : session.readOnly && !rootShell && !rootEdit ? 'Только чтение' : modeShort(mode)}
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
      onDragOver={e => {
        if (e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes(PROJECT_FILE)) {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          e.currentTarget.dataset.dropOver = 'true'
        }
      }}
      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) delete e.currentTarget.dataset.dropOver }}
      onDrop={e => {
        delete e.currentTarget.dataset.dropOver
        if (e.dataTransfer.types.includes(PROJECT_FILE)) {
          e.preventDefault()
          const value = projectFileDrop(e.dataTransfer, session.cwd)
          if (!value) return toast('Файл из другой рабочей папки', 'info')
          const pos = ref.current?.selectionStart ?? text.length
          replaceSelection(pos, pos, (pos && !/\s/.test(text[pos - 1]) ? ' ' : '') + value)
        } else if (e.dataTransfer.files.length) {
          e.preventDefault()
          void attach([...e.dataTransfer.files])
        }
      }}>
      {reply && <ReplyPreview sessionId={session.id} reply={reply} remove={() => onReply?.(null)} />}
      {(previews.length > 0 || pastes.length > 0) && (
        <div className="composer-atts" role="list" aria-label="Вложения">
          {pastes.map((clip) => (
            <div key={clip.id} className="att pasted-text-att" role="listitem">
              <PastedTextChip clip={{ ...clip, owner: session.id }} number={pastes.length > 1 ? clip.slot : undefined} />
              <button type="button" className="att-x" aria-label={`Убрать вставленный текст №${clip.slot}`} onClick={() => {
                const span = draftPasteSpans(ref.current?.value ?? text).find((r) => r.slot === clip.slot)
                if (span) replaceSelection(span.start, span.end, '')
              }}><X /></button>
            </div>
          ))}
          {previews.map(({ file: a, number }) => (
            <div key={a.path} className="att" role="listitem" data-img={a.image || undefined}>
              <ChatAttachment cwd={session.cwd} path={a.path} number={number} draft={a} />
              <button type="button" className="att-x" aria-label={`Убрать ${a.name}`} onClick={() => unattach(a)}><X /></button>
            </div>
          ))}
        </div>
      )}
      <div className="composer-field">
      <MentionMirror text={text} scrollTop={scroll} attachment={inlineAttachment} />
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
        onSelect={(e) => {
          // a mention is one token: the caret does not stop inside it (it jumps over in the direction it moved)
          const el = e.currentTarget
          const p = el.selectionStart
          const dir = Math.sign(p - caret)
          const insidePaste = el.selectionEnd === p && draftPasteSpans(el.value).find((span) => span.start < p && p < span.end)
          const at = insidePaste ? (dir < 0 ? insidePaste.start : insidePaste.end) : el.selectionEnd === p ? snapCaret(el.value, p, dir, attachments.current) : p
          if (at !== p) el.setSelectionRange(at, at)
          setCaret(at)
        }}
        onScroll={(e) => setScroll(e.currentTarget.scrollTop)}
        onPaste={(e) => {
          if (e.clipboardData.files.length) { e.preventDefault(); void attach([...e.clipboardData.files]); return }
          const pasted = e.clipboardData.getData('text/plain')
          if (composing.current || !pasted.trim()) return
          if (!isLargePaste(pasted)) {
            const plain = detachedRefs(pasted)
            if (plain !== pasted) {
              e.preventDefault()
              discardFollowup()
              replaceSelection(e.currentTarget.selectionStart, e.currentTarget.selectionEnd, plain.replace(/\r\n?/g, '\n'))
            }
            return
          }
          let slot: string
          try { slot = saveDraftPaste(session.id, pasted) }
          catch { toast('Не удалось сохранить отдельное вложение. Текст вставлен в поле', 'info'); return }
          const { selectionStart, selectionEnd } = e.currentTarget
          e.preventDefault()
          discardFollowup()
          const range = selectionStart === selectionEnd ? null : pasteDeleteSpan(e.currentTarget.value, selectionStart, selectionEnd, false)
          replaceSelection(range?.start ?? selectionStart, range?.end ?? selectionEnd, pasteTag(slot))
        }}
        onCompositionStart={() => { history.startComposition(); composing.current = true; setIme(true) }}
        onCompositionEnd={() => { history.endComposition(); composing.current = false; setIme(false) }}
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
          if (e.key === 'Backspace' || e.key === 'Delete') {
            const { selectionStart, selectionEnd } = e.currentTarget
            const paste = pasteDeleteSpan(text, selectionStart, selectionEnd, e.key === 'Backspace')
            if (paste) {
              if (deleteKey(e, paste)) return
              e.preventDefault()
              replaceSelection(paste.start, paste.end, '')
              return
            }
            if (deleteKey(e)) return
          }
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
        <IconButton label="Приложить файл" icon={<Plus />} onClick={() => { discardFollowup(); fileInput.current?.click() }} />
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => { void attach([...(e.target.files ?? [])]); e.target.value = '' }} />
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
