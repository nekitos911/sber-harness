import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowUp, ChevronDown, ChevronUp, Clock, CornerDownRight, FileText, Hand, ListChecks, Pencil, Plus, ShieldCheck, Square, X } from 'lucide-react'
import { tryApi } from '../../api'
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
import { attRef, deleteRefs, dropRef, insertRef, snapCaret, withAttachments } from '../../lib/attachments'
import { deliver, deliveryWaitLabel, type DeliveryMode } from '../../lib/outbox'
import { followupAction, followupKey, visibleFollowup } from '../../lib/followup'
import { useTextareaHeight } from '../../lib/useTextareaHeight'

/** A file attached to the message being written: its copy at the harness, and a preview for an image. */
interface Att { path: string; name: string; preview: string | null }

function AttFace({ a, n }: { a: Att; n: number }) {
  return a.preview ? <img src={a.preview} alt={a.name} /> : <><FileText aria-hidden /><span className="att-n num">#{n}</span><span className="att-name ellipsis">{a.name}</span></>
}

const dismissedFollowups = new Map<string, string>()
const DELIVERY_PREF = 'harness.composer.delivery'
const DELIVERY_MODES = [
  { value: 'steer', label: 'Уточнить по ходу', hint: 'Уточнение уйдёт перед обычной очередью после завершения текущего хода.' },
  { value: 'queue', label: 'В конец очереди', hint: 'Сообщение пойдёт после уже ожидающих сообщений.' },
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
  useEffect(() => { if (active) setDeliveryMode(readDeliveryMode()) }, [active])
  const chooseDeliveryMode = (mode: string) => {
    const next = mode === 'queue' ? 'queue' : 'steer'
    setDeliveryMode(next)
    try { localStorage.setItem(DELIVERY_PREF, next) } catch {}
  }
  const [caret, setCaret] = useState(0)
  const [scroll, setScroll] = useState(0)
  const fileInput = useRef<HTMLInputElement>(null) // «+»: the system's file dialog
  const [atts, setAtts] = useState<Att[]>([])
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
  const compacting = isContextCompacting(session)
  const slash = text.trimStart().startsWith('/')
  const nextMode = compacting || slash ? 'queue' : deliveryMode
  const keyboardTip = compacting ? 'Enter: поставить в очередь до конца сжатия' : nextMode === 'steer' ? 'Enter: уточнить по ходу' : 'Enter: поставить в конец очереди'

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
    let n = atts.length
    let at = ref.current?.selectionStart ?? text.length
    for (const f of files) {
      const r = await tryApi<{ path: string }>('POST', `/sessions/${session.id}/attachments?name=${encodeURIComponent(f.name || 'file')}`, f)
      if (!r) return
      const image = f.type.startsWith('image/')
      setAtts((list) => [...list, { path: r.path, name: f.name || 'файл', preview: image ? URL.createObjectURL(f) : null }])
      // «[Изображение №1]» where the caret was (as in Orca): the agent sees which part of the question the file is about
      const cur = getState().drafts[session.id] ?? ''
      const next = insertRef(cur, Math.min(at, cur.length), attRef(++n, image))
      update(next.text)
      at = next.caret
    }
    requestAnimationFrame(() => { ref.current?.focus(); ref.current?.setSelectionRange(at, at); setCaret(at) })
  }
  const unattach = (a: Att) => {
    const i = atts.indexOf(a)
    if (a.preview) URL.revokeObjectURL(a.preview)
    setAtts((list) => list.filter((x) => x !== a))
    if (i >= 0) update(dropRef(getState().drafts[session.id] ?? '', i + 1)) // its mention goes, the later ones renumber
  }
  const canOpen = useFeature('open-file')
  /** Backspace / Delete at a mention takes it whole, and its file with it (the later ones renumber). */
  const deleteKey = (e: KeyboardEvent<HTMLTextAreaElement>, range?: { start: number; end: number }) => {
    const el = e.currentTarget
    const r = deleteRefs(text, range?.start ?? el.selectionStart, range?.end ?? el.selectionEnd, e.key === 'Backspace')
    if (!r) return false
    e.preventDefault()
    const gone = atts.filter((_, i) => r.refs.includes(i + 1))
    for (const a of gone) if (a.preview) URL.revokeObjectURL(a.preview)
    setAtts((list) => list.filter((a) => !gone.includes(a)))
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

  const send = async () => {
    if (submitted.current || sendingPastes.current) return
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
    const body = withAttachments(draft, atts.map((a) => a.path))
    if (!body) return
    submitted.current = true
    // The clips are on the server. Free their browser storage before the durable outbox records the compact body.
    clearDraftPastes(session.id)
    void deliver(session.id, body, compacting || slashCommand ? 'queue' : deliveryMode, force)
    update('')
    setAtts([])
    for (const attachment of atts) if (attachment.preview) URL.revokeObjectURL(attachment.preview)
  }

  const stop = () => void tryApi('POST', `/sessions/${session.id}/stop`)

  const patch = async (fields: Partial<Pick<Session, 'model' | 'approvalMode'>>) => {
    const s = await tryApi<Session>('PATCH', `/sessions/${session.id}`, fields)
    if (s) setState((st) => ({ sessions: upsertSession(st.sessions, s) }))
  }
  const setMode = (approvalMode: string) => patch({ approvalMode })

  const mode = session.approvalMode ?? agent?.approvalMode ?? agentSettings?.approvalMode ?? ''
  const lastUser = useStore((s) => s.messages[session.id]?.findLast((message) => message.kind === 'user'))
  const sandboxUnavailable = useStore((s) => lastUser?.turn != null && s.messages[session.id]?.some((message) =>
    message.turn === lastUser.turn && message.kind === 'system' && /^⚠ Песочница GigaCode (недоступна|не работает)/.test(message.text)))
  const cliMode = lastUser?.runInfo?.cliMode ?? session.effectiveApprovalMode
  const onThisTurn = running && session.phase === 'streaming' && !!lastUser?.runInfo?.cliMode
  const reason = cliMode && cliMode !== mode ? sandboxUnavailable ? 'Песочница GigaCode недоступна.'
    : lastUser?.runInfo?.sandbox === null ? 'Этот ход запущен без песочницы.' : null : null
  const modeDescription = [
    `Выбрано для следующих сообщений: ${modeShort(mode)}.`,
    cliMode ? `${onThisTurn ? 'Текущий ход CLI' : 'Последний зафиксированный запуск CLI'}: ${modeShort(cliMode)}.` : 'Фактический режим CLI ещё не зафиксирован.',
    lastUser?.runInfo?.sandbox ? `Песочница этого запуска: ${lastUser.runInfo.sandbox}.` : null,
    reason,
  ].filter(Boolean).join(' ')
  const modeLabels = { ...agentSettings?.approvalModeLabels, ...agent?.approvalModeLabels }
  const modes = agent?.approvalModes ?? agentSettings?.approvalModes ?? (mode ? [mode] : [])

  return (
    <div className="composer"
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() }}
      onDrop={(e) => { if (!e.dataTransfer.files.length) return; e.preventDefault(); void attach([...e.dataTransfer.files]) }}>
      <QueueList session={session} />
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
            <div key={a.path} className="att" role="listitem" data-tip={canOpen ? `Открыть: ${a.name}` : a.name} data-img={!!a.preview || undefined}>
              {canOpen
                ? <button type="button" className="att-open" aria-label={`Открыть ${a.name}`} onClick={() => openFile(a.path)}><AttFace a={a} n={i + 1} /></button>
                : <AttFace a={a} n={i + 1} />}
              {a.preview && <span className="att-num">#{i + 1}</span>}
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
        placeholder={followup ? undefined : (compacting ? 'Сообщение дождётся конца сжатия' : session.waitingFor === 'answer' ? 'Ответьте в карточке вопроса' : running && !session.turnClosing ? 'Сообщение к текущей работе' : session.status === 'stopped' ? 'Остановлено. Следующее сообщение продолжит работу' : 'Задайте вопрос. @ добавит файл, / вызовет команду')}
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
            label="Режим подтверждений"
            description={modeDescription}
            compactHints
            className={FULL_ACCESS.has(mode) ? 'mode-select mode-access' : 'mode-select'}
            placement="top-start"
            value={mode}
            onChange={(m) => void setMode(m)}
            display={modeShort(mode)}
            options={modes.map((m) => {
              const Icon = FULL_ACCESS.has(m) ? ShieldCheck : m === 'plan' ? ListChecks : m === 'auto-edit' || m === 'acceptEdits' ? Pencil : Hand
              return { value: m, label: modeShort(m), hint: modeHint(m, modeLabels), icon: <Icon aria-hidden /> }
            })}
          />
        )}
        {running && !compacting && !session.turnClosing && !session.waitingFor && !session.acpRecovery && (
          <Select size="sm" className="delivery-menu" label="Доставка сообщения" description={slash ? 'Команда будет отправлена в очереди' : keyboardTip}
            display={nextMode === 'queue' ? <Clock aria-hidden /> : <CornerDownRight aria-hidden />}
            value={nextMode} options={DELIVERY_MODES} compactHints disabled={slash} placement="top-start" onChange={chooseDeliveryMode} />
        )}
        <span className="grow" />
        <ModelPicker
          agentId={session.agent}
          openKey={session.id}
          label="Модель"
          value={session.model}
          current={session.cliModel}
          onChange={(model) => void patch({ model })}
        />
        <ContextRing session={session} running={running} />
        {running && !text.trim() && !atts.length ? (
          <button type="button" className="composer-send composer-stop" onClick={stop} aria-label="Остановить агента" data-tip="Остановить">
            <Square />
          </button>
        ) : (
          <button type="button" className="composer-send" onClick={() => void send()} disabled={sendingPasteFiles || (!text.trim() && !atts.length)}
            aria-label={running ? nextMode === 'steer' ? 'Уточнить по ходу' : 'Поставить в очередь' : 'Отправить'}
            data-tip={sendingPasteFiles ? 'Сохраняем вставленный текст' : running ? keyboardTip : 'Отправить (Enter)'}>
            <ArrowUp />
          </button>
        )}
      </div>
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
function QueueList({ session }: { session: Session }) {
  const queue = session.queue ?? []
  // folds like a step list: a long queue (agents' reports piling up) starts folded, the header still counts them
  const [open, setOpen] = useState<boolean | null>(null)
  const resuming = useRef(false)
  const cancelling = useRef(new Set<string>())
  if (!queue.length) return null
  const shown = open ?? queue.length <= 3
  const running = session.status === 'running'
  const compacting = isContextCompacting(session)
  const wait = session.acpRecovery ? 'recovery' : session.stopping ? 'stop' : session.waitingFor ?? (session.startRetryAt && session.startRetryAt > Date.now() ? 'retry' : session.startWait || session.phase === 'starting' ? 'start' : running ? 'turn' : 'paused')
  const resume = async () => {
    if (resuming.current) return
    resuming.current = true
    try {
      const current = await tryApi<Session>('POST', `/sessions/${session.id}/queue/send`, {}, { timeoutMs: 5000, allowDisconnected: true })
      if (current) setState((st) => ({ sessions: upsertSession(st.sessions, current) }))
    } finally { resuming.current = false }
  }
  const take = async (id: string) => {
    if (cancelling.current.has(id)) return false
    cancelling.current.add(id)
    try {
      const current = await tryApi<Session>('DELETE', `/sessions/${session.id}/queue/${id}`, undefined, { timeoutMs: 5000, allowDisconnected: true })
      if (current) setState((st) => ({ sessions: upsertSession(st.sessions, current) }))
      return !!current
    } finally { cancelling.current.delete(id) }
  }
  // «Изменить»: out of the queue, back into the input (after what is typed there) to fix and send again
  const edit = async (q: { id: string; text: string; displayText?: string }, from: HTMLElement) => {
    const input = from.closest('.composer')?.querySelector<HTMLTextAreaElement>('.composer-input') // this chat's, not another tab's
    const draft = q.displayText ? await restorePasteDraft(session.id, q.displayText) : q.text
    if (draft === undefined) { toast('Не удалось вернуть вставленный текст в черновик. Сообщение осталось в очереди', 'error'); return }
    if (!(await take(q.id))) return
    const cur = getState().drafts[session.id] ?? ''
    setDraft(session.id, cur.trim() ? `${cur.trimEnd()}
${draft}` : draft)
    input?.focus()
  }
  return (
    <div className="composer-queue" role="list" aria-label="Очередь сообщений">
      <div className="cq-head">
        <button type="button" className="cq-toggle" aria-expanded={shown} onClick={() => setOpen(!shown)}>
          {shown ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
          <span>В очереди: {queue.length} · {compacting ? 'ждёт сжатия контекста' : deliveryWaitLabel(wait)}</span>
        </button>
        {wait === 'paused' && <button type="button" className="link-btn" onClick={() => void resume()}>Возобновить очередь</button>}
      </div>
      {shown && queue.map((q) => (
        <div key={q.id} className="cq-item" role="listitem">
          <Clock aria-hidden />
          <span className="cq-text" data-tip={q.from !== 'user' ? q.text.slice(0, 600) : undefined}>{q.from !== 'user' ? agentLine(q.text, q.from) : q.displayText ? showPastes(q.displayText).text : q.text}{q.deliveryMode === 'steer' && <span className="cq-steer muted">Приоритетное уточнение</span>}</span>
          <span className="cq-actions">
            {q.from === 'user' && <button type="button" className="icon-btn icon-btn-sm" aria-label="Изменить: вернуть в поле ввода" onClick={(e) => void edit(q, e.currentTarget)}><Pencil /></button>}
            <button type="button" className="icon-btn icon-btn-sm" aria-label="Отменить: убрать из очереди" onClick={() => void take(q.id)}><X /></button>
          </span>
        </div>
      ))}
    </div>
  )
}
