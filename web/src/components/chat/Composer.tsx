import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowUp, ChevronDown, ChevronUp, Clock, Compass, FileText, Hand, ListChecks, MessageCircleOff, MessagesSquare, Pencil, Plus, ShieldCheck, Square, X } from 'lucide-react'
import { api, ApiError, apiBlobUrl, errorText, qs, tryApi } from '../../api'
import { getState, setDraft, setState, toast, useFeature, useStore, upsertSession } from '../../store'
import { openFile } from '../WorktreeMenu'
import { PastedTextChip } from './PastedTextChip'
import { clearDraftPastes, draftPastes, draftPasteSpans, encodePasteDraft, isLargePaste, MAX_PASTED_BYTES, pasteDeleteSpan, pasteTag, restorePasteDraft, saveDraftPaste, showPastes, uploadPaste, type PasteRef } from '../../lib/pastedText'
import type { Session } from '../../types'
import { IconButton, Select } from '../ui'
import { isContextCompacting } from './contextCompaction'
import { MentionMirror, useComposerSuggest } from './Suggest'
import { ModelPicker } from '../pickers/ModelPicker'
import { ContextRing } from './ContextRing'
import { FULL_ACCESS, modeHint, modeShort, useSettings } from '../../lib/agents'
import { attRef, deleteRefs, dropRef, insertRef, isImagePath, snapCaret, splitAttachments, withAttachments } from '../../lib/attachments'
import { deliver, deliveryCancelled, deliveryWaitLabel, readDelivery, type DeliveryMode } from '../../lib/outbox'
import { followupAction, followupKey, visibleFollowup } from '../../lib/followup'
import { useTextareaHeight } from '../../lib/useTextareaHeight'
import { loadDraft, saveDraft } from '../../lib/draft'
import { basename } from '../../lib/format'
import { useCountdown, useElapsed } from '../../lib/live'
import { stopSession } from '../../lib/sessionActions'
import { useActionJob } from '../../lib/jobs'

/** A file attached to the message being written: its copy at the harness, and a preview for an image. */
interface Att { path: string; name: string; image: boolean }

function AttFace({ a, n, cwd }: { a: Att; n: number; cwd: string }) {
  const [preview, setPreview] = useState<string>()
  useEffect(() => {
    if (!a.image) return
    let active = true
    let url: string | undefined
    void apiBlobUrl(`/fs/raw${qs({ cwd, path: a.path })}`).then((blob) => {
      if (active) { url = blob; setPreview(blob) }
      else URL.revokeObjectURL(blob)
    }, () => {})
    return () => { active = false; if (url) URL.revokeObjectURL(url) }
  }, [a.image, a.path, cwd])
  return preview ? <img src={preview} alt={a.name} /> : <><FileText aria-hidden /><span className="att-n num">#{n}</span><span className="att-name ellipsis">{a.name}</span></>
}

const dismissedFollowups = new Map<string, string>()
const AUTONOMY_HINT = {
  consult: 'Агент согласует с вами важные решения, которые вы ему не поручили.',
  independent: 'Агент сам решает технические вопросы. Обратится к вам, если работа заблокирована или нужно разрешение.',
  no_questions: 'Агент сам разбирает технические вопросы. Если требования противоречат друг другу, отметит проблему и продолжит независимые задачи.',
}
const DELIVERY_PREF = 'harness.composer.delivery'
const DELIVERY_MODES = [
  { value: 'steer', label: 'Приоритетное уточнение', hint: 'С ответом инструмента Harness или следующим ходом перед обычной очередью.' },
  { value: 'queue', label: 'В конец очереди', hint: 'После текущего хода и ранее поставленных сообщений.' },
  { value: 'interrupt', label: 'Прервать ход и передать', hint: 'Завершить текущий ход на безопасной границе. Следующий ход получит сообщение и контекст остановки.' },
]

function readDeliveryMode(): DeliveryMode {
  try { return localStorage.getItem(DELIVERY_PREF) === 'queue' ? 'queue' : 'steer' }
  catch { return 'steer' }
}

/** `force`: the person took over a chat GigaCode writes in a terminal — its messages go even so. */
export function Composer({ session, active, force = false }: { session: Session; active: boolean; force?: boolean }) {
  const agent = useStore((s) => s.agents.find((a) => a.id === session.agent))
  const settings = useSettings()
  const agentSettings = settings?.agents[session.agent]
  // Draft lives in the store: survives tab switches, remounts and reloads.
  const text = useStore((s) => s.drafts[session.id] ?? '')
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
    nextMode === 'steer' ? 'Поставить уточнение в приоритетную очередь' : 'Поставить в очередь'
  const keyboardTip = compacting ? 'Enter · в очередь до конца сжатия' : `Enter · ${sendLabel.toLowerCase()}`
  const deliveryTip = slash ? 'Команда будет отправлена в очереди' : compacting ? 'Сообщение ждёт завершения сжатия' :
    `Способ доставки: ${DELIVERY_MODES.find(({ value }) => value === nextMode)?.label}`
  const stopPending = !!useActionJob(`stop:${session.id}`) || session.stopping

  useTextareaHeight(ref, text, 320)

  useLayoutEffect(() => { if (active && !document.activeElement?.closest('.tabbar')) ref.current?.focus() }, [active])
  useLayoutEffect(() => { submitted.current = false }, [text, atts])

  const update = (v: string) => { setRetainedFollowup(null); setDraft(session.id, v) }
  const suggest = useComposerSuggest({
    input: ref, text, caret, cwd: session.cwd, agentId: session.agent,
    onInsert: (start, end, value) => {
      update(text.slice(0, start) + value + text.slice(end))
      const pos = start + value.length
      requestAnimationFrame(() => { ref.current?.focus(); ref.current?.setSelectionRange(pos, pos); setCaret(pos) })
    },
  })

  /**
   * «+» (the system's own file dialog), Ctrl+V with an image, a file dropped on the input: the browser gives the bytes,
   * never the path, so a copy is saved in the chat's folder at the harness. It shows as a card above the input (a thumbnail
   * for an image); the agent gets the paths as a list at the end of the message. Project files are mentioned with @.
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
      const image = f.type.startsWith('image/')
      setAttachments([...attachments.current, { path: r.path, name: f.name || 'файл', image }])
      // «[Изображение №1]» where the caret was (as in Orca): the agent sees which part of the question the file is about
      const cur = getState().drafts[session.id] ?? ''
      const next = insertRef(cur, Math.min(at, cur.length), attRef(attachments.current.length, image))
      update(next.text)
      at = next.caret
    }
    requestAnimationFrame(() => { ref.current?.focus(); ref.current?.setSelectionRange(at, at); setCaret(at) })
  }
  const unattach = (a: Att) => {
    const i = attachments.current.indexOf(a)
    setAttachments(attachments.current.filter((x) => x !== a))
    if (i >= 0) update(dropRef(getState().drafts[session.id] ?? '', i + 1)) // its mention goes, the later ones renumber
  }
  const canOpen = useFeature('open-file')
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
      session.plan && clarification ? 'clarification' : undefined)
    setInterrupt(false)
    update('')
    setAttachments([])
  }

  const restoreQueued = (body: string) => {
    const { text: draft, paths } = splitAttachments(body)
    const previous = getState().drafts[session.id]?.trimEnd()
    const offset = attachments.current.length
    const added = draft.replace(/\[(Файл|Изображение) №(\d+)\]/g, (tag, kind, n) =>
      Number(n) <= paths.length ? `[${kind} №${offset + Number(n)}]` : tag)
    setAttachments([...attachments.current, ...paths.map((path) => ({ path, name: basename(path), image: isImagePath(path) }))])
    update([previous, added].filter(Boolean).join('\n'))
    ref.current?.focus()
  }

  const setModel = async (model: string | null) => {
    const s = await tryApi<Session>('PATCH', `/sessions/${session.id}`, { model })
    if (s) setState((st) => ({ sessions: upsertSession(st.sessions, s) }))
  }
  const [modePending, setModePending] = useState(false)
  const [modeError, setModeError] = useState<string | null>(null)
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
  const lastLaunch = useStore((s) => s.messages[session.id]?.findLast((message) => message.kind === 'user' && !!message.runInfo))
  const cliMode = lastLaunch?.runInfo?.cliMode ?? session.effectiveApprovalMode
  const onThisTurn = running && session.phase === 'streaming' && lastLaunch?.turn === session.turnCount
  const policyNotice = policy?.scope === 'delegated' ? `Выбор для исполнителей · координатор: ${modeShort(policy.mode ?? 'default')}`
    : policy?.scope === 'restricted' ? `Доступ ограничен ролью или профилем · ${modeShort(policy.mode ?? mode)}` : null
  const autonomy = session.autonomy && { consult: 'С консультациями', independent: 'Самостоятельно', no_questions: 'Без вопросов' }[session.autonomy]
  const AutonomyIcon = session.autonomy === 'no_questions' ? MessageCircleOff : session.autonomy === 'consult' ? MessagesSquare : Compass
  const modeDescription = [
    session.readOnly && 'Доступ к рабочей области: только чтение.',
    autonomy && `Самостоятельность: ${autonomy.toLowerCase()}.`,
    policyNotice ? `${policyNotice}.` : `Выбрано для следующих сообщений: ${modeShort(mode)}.`,
    cliMode ? `${onThisTurn ? 'Текущий ход CLI' : 'Параметры последней попытки запуска CLI'}: ${modeShort(cliMode)}.` : 'Режим запуска CLI ещё не зафиксирован.',
    lastLaunch?.runInfo ? `Песочница этого запуска: ${lastLaunch.runInfo.sandbox ?? 'выключена'}.` : null,
  ].filter(Boolean).join(' ')
  const modeLabels = { ...agentSettings?.approvalModeLabels, ...agent?.approvalModeLabels }
  const modes = agentSettings?.approvalModes ?? agent?.approvalModes ?? (mode ? [mode] : [])

  return (
    <div className="composer"
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() }}
      onDrop={(e) => { if (!e.dataTransfer.files.length) return; e.preventDefault(); void attach([...e.dataTransfer.files]) }}>
      <QueueList session={session} restore={restoreQueued} />
      {(atts.length > 0 || pastes.length > 0) && (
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
          {atts.map((a, i) => (
            <div key={`${a.path}:${i}`} className="att" role="listitem" data-tip={canOpen ? `Открыть: ${a.name}` : a.name} data-img={a.image || undefined}>
              {canOpen
                ? <button type="button" className="att-open" aria-label={`Открыть ${a.name}`} onClick={() => openFile(a.path)}><AttFace a={a} n={i + 1} cwd={session.cwd} /></button>
                : <AttFace a={a} n={i + 1} cwd={session.cwd} />}
              {a.image && <span className="att-num">#{i + 1}</span>}
              <button type="button" className="att-x" aria-label={`Убрать ${a.name}`} onClick={() => unattach(a)}><X /></button>
            </div>
          ))}
        </div>
      )}
      <div className="composer-field" data-ghost={!!ghostText || undefined}>
      <MentionMirror text={text} scrollTop={scroll} />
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
        placeholder={followup ? undefined : (compacting ? 'Сообщение дождётся конца сжатия' : session.waitingFor === 'answer' ? 'Ответьте в карточке вопроса' : session.status === 'stopped' ? 'Остановлено. Следующее сообщение продолжит работу' : session.orchestrationPlan || session.role === 'coordinator' ? 'Уточнить общую задачу…' : session.plan || session.parentId ? 'Уточнить задачу исполнителя…' : running && !session.turnClosing ? 'Сообщение к текущей работе' : 'Задайте вопрос. @ добавит файл, / вызовет команду')}
        aria-label="Сообщение агенту"
        value={text}
        onChange={(e) => { if (e.target.value) discardFollowup(); update(e.target.value); setCaret(e.target.selectionStart) }}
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
          const img = [...e.clipboardData.files].find((f) => f.type.startsWith('image/'))
          if (img) { e.preventDefault(); void attach([img]); return }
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
              const Icon = FULL_ACCESS.has(m) ? ShieldCheck : m === 'plan' ? ListChecks : m === 'auto-edit' || m === 'acceptEdits' ? Pencil : Hand
              const disabled = !!policy && !policy.options.includes(m)
              const hint = disabled ? policy.scope === 'delegated' ? 'Профиль не поддерживает ограниченный режим координатора.' :
                'Режим ограничен ролью или профилем этого агента.' : modeHint(m, modeLabels)
              return { value: m, label: modeShort(m), hint, disabled, icon: <Icon aria-hidden /> }
            })}
          />
        )}
        {autonomy && (session.parentId || session.virtual
          ? <span className="composer-mode-icon inherited" role="img" tabIndex={0} aria-label={'Режим координатора · ' + autonomy} data-tip={'Режим координатора. ' + AUTONOMY_HINT[session.autonomy!]}><AutonomyIcon aria-hidden /></span>
          : <Select size="sm" label="Самостоятельность" className="composer-mode-icon" placement="top-start"
              compactHints description={'Когда агент задаёт вопросы. ' + AUTONOMY_HINT[session.autonomy!]} triggerIcon={<AutonomyIcon aria-hidden />}
              value={session.autonomy!} options={[
                { value: 'consult', label: 'Согласование', hint: AUTONOMY_HINT.consult },
                { value: 'independent', label: 'Самостоятельно', hint: AUTONOMY_HINT.independent },
                { value: 'no_questions', label: 'Без вопросов', hint: AUTONOMY_HINT.no_questions },
              ]} onChange={async value => {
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
  )
}

/** A message from another agent in the queue, in a line: who, and what (a report: «закончил — done»). */
function agentLine(text: string, from: string) {
  const m = /^\[harness\] Message from (.+?) \([^)]*\):\s*([\s\S]*)$/.exec(text)
  if (!m) return <><span className="muted">{from === 'harness' ? 'от харнесса: ' : 'от агента: '}</span>{text.replace(/^\[harness\]\s*/, '')}</>
  const first = m[2].trim().split('\n').find((l) => l.trim()) ?? ''
  const done = /finished.*with status: (\w+)/.exec(first) || /^(?:Updated result|Result) \((\w+)\)/.exec(first)
  const what = done ? `закончил: ${done[1]}` : first.replace(/^Question:\s*/, 'вопрос: ')
  return <><strong>{m[1]}</strong><span className="muted">: {what}</span></>
}

/**
 * What waits for the agent, above the input: each queued message with «×» to take it back. When nothing runs (the
 * last turn failed before its process started) the queue would wait for the next message — «Отправить сейчас» sends it.
 */
function QueueList({ session, restore }: { session: Session; restore: (body: string) => void }) {
  const queue = session.queue ?? []
  // folds like a step list: a long queue (agents' reports piling up) starts folded, the header still counts them
  const [open, setOpen] = useState<boolean | null>(null)
  const resuming = useRef(false)
  const [resumingUi, setResumingUi] = useState(false)
  const [feedback, setFeedback] = useState('')
  const cancelling = useRef(new Set<string>())
  const oldest = queue.reduce((at, item) => Math.min(at, item.at), Infinity)
  const age = useElapsed(oldest, Number.isFinite(oldest))
  const retry = useCountdown(session.startRetryAt)
  if (!queue.length) return null
  const shown = open ?? queue.length <= 3
  const running = session.status === 'running'
  const interruptPending = queue.some(item => item.interruptTurn != null && item.interruptTurn === session.turnCount)
  const compacting = isContextCompacting(session)
  const wait = session.origin === 'cli' && session.externalSessionId ? 'cli_ownership' : session.acpRecovery ? 'recovery' : (session.interrupted?.reason === 'unknown_result' || session.startBlocked === 'reconciliation') ? 'review' : session.stopping ? 'stop' : session.waitingFor ??
    (session.sandboxBlocked ? 'sandbox' : retry > 0 ? 'retry' : session.executionQueued ? 'admission' : session.startWait ? 'slot' :
      compacting ? 'compression' : session.phase === 'starting' ? 'start' : running || session.turnClosing ? 'turn' : 'paused')
  const waitLabel =
    deliveryWaitLabel(wait === 'turn' && running && !session.turnClosing && queue.some(q => q.inBandTurn === session.turnCount) ? 'tool_reply' : wait)
  const resume = async (interrupt = false, targetId?: string) => {
    if (resuming.current) return
    resuming.current = true
    setResumingUi(true)
    setFeedback('')
    try {
      const current = await api<Session>('POST', `/sessions/${session.id}/queue/send`,
        { interrupt, ...(targetId ? { targetId, expectedTurn: session.turnCount } : {}) }, { timeoutMs: 5000, allowDisconnected: true })
      if (!current?.id) throw new Error('Состояние очереди не подтверждено.')
      setState((st) => ({ sessions: upsertSession(st.sessions, current) }))
      setFeedback(interrupt ? 'Запрос прерывания принят.' : 'Запрос возобновления принят.')
    } catch (e) {
      setFeedback(e instanceof ApiError && e.responseLost ? 'Ответ потерян. Проверьте очередь перед повтором.' : errorText(e))
    } finally { resuming.current = false; setResumingUi(false) }
  }
  const take = async (id: string) => {
    if (cancelling.current.has(id)) return false
    cancelling.current.add(id)
    const clientId = queue.find((item) => item.id === id)?.clientMessageId
    setFeedback('')
    try {
      const current = await api<Session>('DELETE', `/sessions/${session.id}/queue/${id}`, undefined, { timeoutMs: 5000, allowDisconnected: true })
      if (!current?.id) throw new Error('Отмена не подтверждена.')
      setState((st) => ({ sessions: upsertSession(st.sessions, current) }))
      return true
    } catch (e) {
      const observed = clientId ? await readDelivery(session.id, clientId).catch(() => null) : null
      if (deliveryCancelled(observed)) return true
      setFeedback(observed?.receipt?.state === 'completed' || observed?.receipt?.state === 'cli_activity'
        ? 'Агент уже получил сообщение.' : errorText(e))
      return false
    } finally { cancelling.current.delete(id) }
  }
  // «Изменить»: out of the queue, back into the input (after what is typed there) to fix and send again
  const edit = async (q: { id: string; text: string; displayText?: string }) => {
    const draft = q.displayText ? await restorePasteDraft(session.id, q.displayText) : q.text
    if (draft === undefined) { toast('Не удалось вернуть вставленный текст в черновик. Сообщение осталось в очереди', 'error'); return }
    if (!(await take(q.id))) return
    restore(draft)
  }
  return (
    <section className="composer-queue" aria-label="Очередь сообщений">
      <div className="cq-head">
        <button type="button" className="cq-toggle" aria-expanded={shown} onClick={() => setOpen(!shown)}>
          {shown ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
          <span>В очереди: {queue.length} · {waitLabel}</span>
        </button>
        <span className="cq-age num" data-tip="Время ожидания самого раннего сообщения">{age < 60 ? `${age} с` : `${Math.floor(age / 60)} мин`}</span>
        {wait === 'paused' && <button type="button" className="link-btn" disabled={resumingUi} onClick={() => void resume()}>Возобновить очередь</button>}
        {wait === 'sandbox' && <button type="button" className="link-btn" disabled={resumingUi} onClick={() => void resume()}
          data-tip="Передать после проверки настроек и результата предыдущего хода">Передать ожидающие сообщения</button>}
        {wait === 'turn' && running && !session.turnClosing && !interruptPending && <button type="button" className="link-btn" disabled={resumingUi} onClick={() => void resume(true)}
          data-tip="Завершить ход на безопасной границе и передать сообщения в новый ход с контекстом остановки">Прервать ход и передать очередь</button>}
      </div>
      {feedback && <p className="cq-feedback" role="status">{feedback}</p>}
      {shown && <div className="cq-items" role="list">{queue.map((q) => (
        <div key={q.id} className="cq-item" role="listitem">
          <Clock aria-hidden />
          <div className="cq-body">
            <span className="cq-text" data-tip={q.from !== 'user' ? q.text.slice(0, 600) : undefined}>{q.from !== 'user' ? agentLine(q.text, q.from) : splitAttachments(q.displayText ? showPastes(q.displayText).text : q.text).text || 'Вложения'}</span>
            {(q.cut || q.deliveryMode === 'steer') && <span className="cq-steer muted">{q.cut ?
              wait === 'turn' ? 'Запрошена передача на безопасной границе' : 'Запрошено прерывание хода'
                : wait === 'turn' && q.inBandTurn === session.turnCount ? 'Нет готового ответа инструмента Harness'
                  : 'Приоритетное уточнение'}</span>}
            {q.agentMessage?.priority === 'important' && <span className="cq-steer muted">Важное сообщение агента</span>}
            {q.from === 'user' && q.deliveryMode === 'steer' && !q.cut && wait === 'turn' && running && !session.turnClosing &&
              !interruptPending &&
              <button type="button" className="link-btn" disabled={resumingUi} onClick={() => void resume(true, q.id)}
                aria-label={`Передать на безопасной границе «${(q.displayText ?? q.text).trim().split(/\r?\n/, 1)[0].slice(0, 100)}»`}
                data-tip="Передать это уточнение вместе с ответом Harness или прервать ход после завершения текущего действия">
                Передать на безопасной границе
              </button>}
          </div>
          <span className="cq-actions">
            {q.from === 'user' && <button type="button" className="icon-btn icon-btn-sm" aria-label="Изменить: вернуть в поле ввода" onClick={() => void edit(q)}><Pencil /></button>}
            <button type="button" className="icon-btn icon-btn-sm" aria-label="Отменить: убрать из очереди" data-tip="Отменить до передачи" onClick={() => void take(q.id).then((cancelled) => {
              if (cancelled) toast('Сообщение отменено до передачи', 'ok')
            })}><X /></button>
          </span>
        </div>
      ))}</div>}
    </section>
  )
}
