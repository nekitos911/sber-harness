import { memo, useMemo, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { approvalOption, questionModes, questionOptions } from '../AgentModes'
import { ArrowUp, Image, Plus, ShieldCheck, Square, X } from 'lucide-react'
import { api, errorText, tryApi } from '../../api'
import { getState, setDraft, setState, toast, useStore, upsertSession } from '../../store'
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
import { attachmentName, attRef, deleteRefs, displayRefs, dropRef, insertRef, isImagePath, numberImagesFirst, plainRefs, refSpans, snapCaret, splitAttachments, withAttachments } from '../../lib/attachments'
import { deliver, type DeliveryMode } from '../../lib/outbox'
import { followupAction, followupKey, visibleFollowup } from '../../lib/followup'
import { useTextareaHeight } from '../../lib/useTextareaHeight'
import { loadDraft, saveDraft } from '../../lib/draft'
import { stopSession } from '../../lib/sessionActions'
import { useActionJob } from '../../lib/jobs'
import { QueueList } from './QueueList'

/** A file attached to the message being written: its copy at the harness, and a preview for an image. */
interface Att { path: string; name: string; image: boolean }

const dismissedFollowups = new Map<string, string>()

const DELIVERY_PREF = 'harness.composer.delivery'
const DELIVERY_MODES = [
  { value: 'steer', label: 'Уточнить по ходу работы', hint: 'При первой безопасной возможности. Если агент занят, уточнение будет передано перед обычной очередью.' },
  { value: 'queue', label: 'В конец очереди', hint: 'После текущего хода и ранее поставленных сообщений.' },
  { value: 'interrupt', label: 'Прервать ход и передать', hint: 'Завершить текущий ход на безопасной границе. Следующий ход получит сообщение и контекст остановки.' },
]

function readDeliveryMode(): DeliveryMode {
  try { return localStorage.getItem(DELIVERY_PREF) === 'queue' ? 'queue' : 'steer' }
  catch { return 'steer' }
}

/** `force`: the person took over a chat GigaCode writes in a terminal — its messages go even so. */
export const Composer = memo(function Composer({ session, active, force = false, reply, onReply }: { reply?: MessageReply | null; onReply?: (value: MessageReply | null) => void; session: Session; active: boolean; force?: boolean }) {
  const agent = useStore((s) => s.agents.find((a) => a.id === session.agent))
  const settings = useSettings()
  const agentSettings = settings?.agents[session.agent]
  // Draft lives in the store: survives tab switches, remounts and reloads.
  const draftText = useStore((s) => s.drafts[session.id] ?? '')
  const submitted = useRef(false)
  const [deliveryMode, setDeliveryMode] = useState(readDeliveryMode)
  const [interrupt, setInterrupt] = useState(false)
  useEffect(() => {
    if (active) setDeliveryMode(readDeliveryMode())
    else setInterrupt(false)
  }, [active])
  const chooseDeliveryMode = (mode: string) => {
    setInterrupt(mode === 'interrupt')
    if (mode === 'interrupt') return
    const next = mode === 'queue' ? 'queue' : 'steer'
    setDeliveryMode(next)
    try { localStorage.setItem(DELIVERY_PREF, next) } catch {}
  }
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
  const composing = useRef(false)
  const [ime, setIme] = useState(false)
  const [uploads, setUploads] = useState(0)
  const [dismissedFollowup, setDismissedFollowup] = useState<string | null>(() => dismissedFollowups.get(session.id) ?? null)
  const [retainedFollowup, setRetainedFollowup] = useState<{ key: string; text: string } | null>(null)
  const connected = useStore((s) => s.conn === 'open')
  const descriptionId = useId()
  const pendingFollowup = session.promptSuggestion ? followupKey(session.id, session.promptSuggestion) : null
  const followup = visibleFollowup(session, {
    model: session.model || agentSettings?.model || null,
    active: active && (session.transport ?? agentSettings?.transport) !== 'headless' && (session.approvalMode ?? agentSettings?.approvalMode ?? agent?.approvalMode) !== 'plan',
    connected, text, attached: !!(atts.length || pastes.length || uploads), composing: ime, dismissed: dismissedFollowup,
  })
  const ghostText = followup?.text ?? (active && pendingFollowup === retainedFollowup?.key ? retainedFollowup?.text : null)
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
  const showStop = running && !hasDraft
  const compacting = isContextCompacting(session)
  const slash = text.trimStart().startsWith('/')
  const canInterruptTurn = running && !compacting && !session.turnClosing && !session.stopping && !session.waitingFor && !session.acpRecovery
  const nextMode = compacting || slash ? 'queue' : canInterruptTurn && interrupt ? 'interrupt' : deliveryMode
  useEffect(() => { if (!canInterruptTurn || !hasDraft) setInterrupt(false) }, [canInterruptTurn, hasDraft])
  const sendLabel = !running ? 'Отправить' : nextMode === 'interrupt' ? 'Прервать ход и передать' :
    nextMode === 'steer' ? 'Передать уточнение при первой возможности' : 'Поставить в очередь'
  const keyboardTip = compacting ? 'Enter · в очередь до конца сжатия' : `Enter · ${sendLabel.toLowerCase()}`
  const deliveryTip = slash ? 'Команда будет отправлена в очереди' : compacting ? 'Сообщение ждёт завершения сжатия' :
    `Способ доставки: ${DELIVERY_MODES.find(({ value }) => value === nextMode)?.label}`
  const stopPending = !!useActionJob(`stop:${session.id}`) || session.stopping

  useTextareaHeight(ref, text, 320, active)

  useLayoutEffect(() => { if (active && !document.activeElement?.closest('.tabbar')) ref.current?.focus() }, [active])
  useLayoutEffect(() => { submitted.current = false }, [text, atts])

  const update = (v: string) => { setRetainedFollowup(null); setDraft(session.id, attachments.current.length ? plainRefs(v) : v) }
  const suggest = useComposerSuggest({
    input: ref, text: active ? text : '', caret, cwd: session.cwd, agentId: session.agent, sessionId: session.id,
    onInsert: (start, end, value) => {
      update(text.slice(0, start) + value + text.slice(end))
      const pos = start + value.length
      requestAnimationFrame(() => { ref.current?.focus(); ref.current?.setSelectionRange(pos, pos); setCaret(pos) })
    },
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
    let at = ref.current?.selectionStart ?? text.length
    for (const f of files) {
      const r = await tryApi<{ path: string }>('POST', `/sessions/${session.id}/attachments?name=${encodeURIComponent(f.name || 'file')}`, f)
      if (!r) return
      const image = isImagePath(r.path)
      const file = { path: r.path, name: f.name || 'файл', image }
      // «[Изображение №1]» where the caret was (as in Orca): the agent sees which part of the question the file is about
      const cur = displayRefs(getState().drafts[session.id] ?? '', attachments.current)
      const next = insertRef(cur, Math.min(at, cur.length), attRef(attachments.current.length + 1, image))
      const ordered = numberImagesFirst(next.text, [...attachments.current, file])
      setAttachments(ordered.files)
      update(ordered.text)
      const index = ordered.files.indexOf(file) + 1
      const span = refSpans(displayRefs(ordered.text, ordered.files)).find(r => r.n === index)
      at = span ? span.end + Number(next.text[next.caret - 1] === ' ') : next.caret
    }
    requestAnimationFrame(() => { ref.current?.focus(); ref.current?.setSelectionRange(at, at); setCaret(at) })
  }
  const unattach = (a: Att) => {
    const i = attachments.current.indexOf(a)
    setAttachments(attachments.current.filter((x) => x !== a))
    if (i >= 0) update(dropRef(getState().drafts[session.id] ?? '', i + 1)) // its mention goes, the later ones renumber
    ref.current?.focus()
  }
  const inlineAttachment = (index: number) => {
    const file = atts[index]
    if (!file) return null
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
    const r = deleteRefs(text, range?.start ?? el.selectionStart, range?.end ?? el.selectionEnd, e.key === 'Backspace')
    if (!r) return false
    e.preventDefault()
    setAttachments(attachments.current.filter((_, i) => !r.refs.includes(i + 1)))
    update(r.text)
    requestAnimationFrame(() => { ref.current?.setSelectionRange(r.caret, r.caret); setCaret(r.caret) })
    return true
  }
  const replaceSelection = (start: number, end: number, inserted: string) => {
    const input = ref.current
    if (!input) return
    input.focus()
    input.setSelectionRange(start, end)
    // Keep the browser's undo entry and React's normal input event.
    if (!document.execCommand(inserted ? 'insertText' : 'delete', false, inserted)) {
      input.setRangeText(inserted, start, end, 'end')
      update(input.value)
    }
    setCaret(input.selectionStart)
  }

  const send = async (clarification = false) => {
    if (submitted.current || sendingPastes.current || uploads) return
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
    // The clips are on the server. Free their browser storage before the durable outbox records the compact body.
    clearDraftPastes(session.id)
    const current = getState().sessions.find((s) => s.id === session.id)
    const canInterrupt = current?.status === 'running' && current.turnCount === session.turnCount &&
      !current.turnClosing && !current.stopping && !current.waitingFor && !current.acpRecovery && !isContextCompacting(current)
    const mode = slashCommand ? 'queue' : nextMode === 'interrupt' && !canInterrupt ? 'steer' : nextMode
    void deliver(session.id, body, mode === 'interrupt' ? 'steer' : mode, force, mode === 'interrupt',
      session.plan && clarification ? 'clarification' : undefined, reply)
    if (reply) onReply?.(null)
    setInterrupt(false)
    update('')
    setAttachments([])
  }

  const restoreQueued = (body: string, previousReply?: MessageReply) => {
    if (previousReply) onReply?.(previousReply)
    const { text: draft, paths } = splitAttachments(body)
    const previous = getState().drafts[session.id] ?? ''
    const offset = attachments.current.length
    const added = draft.replace(/\[(Файл|Изображение) №(\d+)\]/g, (tag, kind, n) =>
      Number(n) > 0 && Number(n) <= paths.length ? `[${kind} №${offset + Number(n)}]` : tag)
    const ordered = numberImagesFirst(previous + (previous && added && !previous.endsWith('\n') ? '\n' : '') + added,
      [...attachments.current, ...paths.map((path) => ({ path, name: attachmentName(path), image: isImagePath(path) }))])
    setAttachments(ordered.files)
    update(ordered.text)
    ref.current?.focus()
  }

  const [modePending, setModePending] = useState(false)
  const [modeError, setModeError] = useState<string | null>(null)
  const lastLaunch = useStore((s) => s.messages[session.id]?.findLast((message) => message.kind === 'user' && !!message.runInfo), active)
  // Typing and moving the caret do not change the model, approval or context controls.
  const controls = useMemo(() => {
    const setModel = async (model: string | null) => {
      const s = await tryApi<Session>('PATCH', `/sessions/${session.id}`, { model })
      if (s) setState((st) => ({ sessions: upsertSession(st.sessions, s) }))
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
    const policyNotice = policy?.scope === 'delegated' ? `Выбор для исполнителей · координатор: ${modeShort(policy.mode ?? 'default')}`
      : policy?.scope === 'restricted' ? `Доступ ограничен ролью или профилем · ${modeShort(policy.mode ?? mode)}` : null
    const questionMode = session.autonomy ? questionModes[session.autonomy] : null
    const autonomy = questionMode?.label
    const AutonomyIcon = questionMode?.Icon ?? ShieldCheck
    const modeDescription = [
      session.readOnly && 'Доступ к рабочей области: только чтение.',
      autonomy && `Самостоятельность: ${autonomy.toLowerCase()}.`,
      policyNotice ? `${policyNotice}.` : `Выбрано для следующих сообщений: ${modeShort(mode)}.`,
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
          triggerIcon={<ShieldCheck aria-hidden />}
          placement="top-start"
          value={mode}
          busy={modePending}
          invalid={!!modeError}
          onChange={(m) => void setMode(m)}
          display={session.readOnly ? 'Только чтение · ' + modeShort(mode) : modeShort(mode)}
          options={modes.map((m) => {
            const option = approvalOption(m, modeLabels)
            const disabled = !!policy && !policy.options.includes(m)
            const hint = disabled ? policy.scope === 'delegated' ? 'Профиль не поддерживает ограниченный режим координатора.' :
              'Режим ограничен ролью или профилем этого агента.' : option.hint
            return { ...option, hint, disabled }
          })}
        />
      )}
      {autonomy && (session.parentId || session.virtual
        ? <span className={'composer-mode-icon inherited' + (session.autonomy === 'no_questions' ? ' mode-access' : '')} role="img" tabIndex={0} aria-label={'Самостоятельность координатора · ' + autonomy} data-tip={'Самостоятельность координатора. ' + questionMode?.hint}><AutonomyIcon aria-hidden /></span>
        : <Select size="sm" label="Самостоятельность" className={'composer-mode-icon' + (session.autonomy === 'no_questions' ? ' mode-access' : '')} placement="top-start"
            compactHints description={'Когда агент задаёт вопросы. ' + questionMode?.hint} triggerIcon={<AutonomyIcon aria-hidden />}
            value={session.autonomy!} options={questionOptions} onChange={async value => {
              const saved = await tryApi<Session>('PATCH', `/sessions/${session.id}`, { autonomy: value })
              if (saved) setState(st => ({ sessions: upsertSession(st.sessions, saved) }))
            }} />)}
      <span className="grow" />
      <ModelPicker
        agentId={session.agent}
        openKey={session.id}
        label="Модель"
        value={session.model}
        current={session.cliModel}
        onChange={(model) => void setModel(model)}
      />
      <ContextRing session={session} running={running} />
    </>
  }, [session, agentSettings, agent, lastLaunch, running, modePending, modeError])

  return (
    <>
    <QueueList session={session} restore={restoreQueued} />
    <div className="composer"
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
      <div className="composer-field" data-ghost={!!ghostText || undefined}>
      <MentionMirror text={text} scrollTop={scroll} attachment={inlineAttachment} />
      {ghostText && <div className="composer-ghost" aria-hidden="true" data-visible={!!followup}>
        {ghostText.trimEnd()}{'\u00a0'}<kbd>Tab</kbd>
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
          let value = e.target.value
          if (value) discardFollowup()
          if (atts.length) {
            // Вырезание и замена выделения проходят мимо Backspace и Delete.
            const kept = new Set(refSpans(value).map(r => r.n))
            const lost = new Set(refSpans(text).map(r => r.n).filter(n => atts[n - 1] && !kept.has(n)))
            if (lost.size) {
              setAttachments(atts.filter((_, i) => !lost.has(i + 1)))
              value = [...lost].sort((a, b) => b - a).reduce(dropRef, value)
            }
          }
          update(value)
          setCaret(e.target.selectionStart)
        }}
        onSelect={(e) => {
          // a mention is one token: the caret does not stop inside it (it jumps over in the direction it moved)
          const el = e.currentTarget
          const p = el.selectionStart
          const dir = Math.sign(p - caret)
          const insidePaste = el.selectionEnd === p && draftPasteSpans(el.value).find((span) => span.start < p && p < span.end)
          const at = insidePaste ? (dir < 0 ? insidePaste.start : insidePaste.end) : el.selectionEnd === p ? snapCaret(el.value, p, dir) : p
          if (at !== p) el.setSelectionRange(at, at)
          setCaret(at)
        }}
        onScroll={(e) => setScroll(e.currentTarget.scrollTop)}
        onPaste={(e) => {
          if (e.clipboardData.files.length) { e.preventDefault(); void attach([...e.clipboardData.files]); return }
          const pasted = e.clipboardData.getData('text/plain')
          if (composing.current || !isLargePaste(pasted) || !pasted.trim()) return
          let slot: string
          try { slot = saveDraftPaste(session.id, pasted) }
          catch { toast('Не удалось сохранить отдельное вложение. Текст вставлен в поле', 'info'); return }
          const { selectionStart, selectionEnd } = e.currentTarget
          e.preventDefault()
          discardFollowup()
          const range = selectionStart === selectionEnd ? null : pasteDeleteSpan(e.currentTarget.value, selectionStart, selectionEnd, false)
          replaceSelection(range?.start ?? selectionStart, range?.end ?? selectionEnd, pasteTag(slot))
        }}
        onCompositionStart={() => { composing.current = true; setIme(true) }}
        onCompositionEnd={() => { composing.current = false; setIme(false) }}
        onKeyDown={(e) => {
          if (composing.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
          if (suggest.onKeyDown(e)) return
          const action = followupAction(e, !!followup)
          if (followup && action) {
            e.preventDefault()
            e.stopPropagation()
            discardFollowup()
            if (action === 'accept') {
              update(followup.text)
              setCaret(followup.text.length)
              requestAnimationFrame(() => ref.current?.setSelectionRange(followup.text.length, followup.text.length))
            }
            // Keep the text area the same height until the next edit, including when Escape hides a wrapped suggestion.
            if (pendingFollowup) setRetainedFollowup({ key: pendingFollowup, text: followup.text })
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
          if (!e.repeat) void send()
        }}
      />
      </div>
      {suggest.popover}
      {followup && <span id={descriptionId} className="sr-only">
        Подсказка агента: {followup.text}. Tab или стрелка вправо подставят текст. Escape скроет подсказку.
      </span>}
      <div className="composer-bar">
        <IconButton label="Приложить файл" icon={<Plus />} onClick={() => { discardFollowup(); fileInput.current?.click() }} />
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => { void attach([...(e.target.files ?? [])]); e.target.value = '' }} />
        {controls}
        <div className="composer-actions" data-split={hasDraft && (running || !!session.plan) || undefined}>
          {showStop ? (
            <button type="button" className="composer-stop" disabled={stopPending} onClick={() => void stopSession(session)}
              aria-label={session.executionQueued ? 'Остановить ожидающий ход' : 'Остановить агента'}
              data-tip={stopPending ? 'Останавливаем…' : 'Остановить'}>
              <Square aria-hidden />
            </button>
          ) : (
            <button type="button" className="composer-send" onClick={() => void send()} disabled={!!uploads || sendingPasteFiles || !hasDraft}
              aria-label={sendLabel} aria-busy={sendingPasteFiles || undefined}
              data-tip={sendingPasteFiles ? 'Сохраняем вставленный текст' : keyboardTip}>
              <ArrowUp aria-hidden />
            </button>
          )}
          {hasDraft && (running || session.plan) && (
            <Select size="sm" className="delivery-menu" label="Способ доставки сообщения"
              description={running ? deliveryTip : 'Выберите назначение сообщения'}
              display="" value={running ? nextMode : 'send'} options={[
                ...(running ? canInterruptTurn ? DELIVERY_MODES : DELIVERY_MODES.slice(0, 2) : [{ value: 'send', label: 'Сообщение исполнителю' }]),
                ...(session.plan ? [{ value: 'clarification', label: 'Отправить уточнение требований', hint: 'Координатор получит запрос на пересмотр плана.' }] : []),
              ]}
              compactHints disabled={slash || compacting}
              placement="top-end" onChange={v => { if (v === 'clarification') void send(true); else if (v !== 'send') chooseDeliveryMode(v) }} />
          )}
        </div>
      </div>
      {modeError && <div className="composer-policy" role="alert">{modeError}</div>}
    </div>
    </>
  )
})
