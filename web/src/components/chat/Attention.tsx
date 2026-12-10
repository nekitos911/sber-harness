import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react'
import { subTitle } from '../../lib/format'
import { ArrowRight, Bot, Check, ChevronDown, ChevronLeft, ChevronRight, CircleHelp, Eye, Pencil, Plug, ShieldAlert, SquareTerminal, Wrench } from 'lucide-react'
import { tryApi } from '../../api'
import { openSession, useStore } from '../../store'
import { loadDraft, saveDraft } from '../../lib/draft'
import { formatQuestionAnswers, questionAddress, questionAnswerText, questionDraftKey, restoreQuestionDraft, type QuestionAnswer, type QuestionDraft, type QuestionPart } from '../../lib/questionDraft'
import { useTextareaHeight } from '../../lib/useTextareaHeight'
import { mcpParts, obj, pathOf, toolKind } from '../../lib/toolRun'
import { summarizeInput } from '../../lib/toolcall'
import type { Message, PermissionOption } from '../../types'
import { Markdown } from '../Markdown'
import { Button, Disclosure } from '../ui'

/** Settled per the server: permission.resolved / choice / answered (the server's word over this browser's memory). */
export const permissionSettled = (p: NonNullable<Message['permission']>) => p.resolved ?? p.choice ?? (p.answered ? 'answered' : null)
/** question.answer, else question.answered (closed without a text we know: cancelled, answered elsewhere). */
export const questionSettled = (q: NonNullable<Message['question']>) => !!(q.answer || q.answered)

/** An answer remembered per card (the reply may go to another chat, so the transcript alone cannot tell). */
function useAnswer(key: string, server?: string | null) {
  const [local, setLocal] = useState<string | null>(() => loadDraft<string>(`answered:${key}`))
  const set = (v: string) => { setLocal(v); saveDraft(`answered:${key}`, v) }
  return [server ?? local, set] as const
}

function QuestionCard({ m, collapse }: { m: Message; collapse: () => void }) {
  const q = m.question!
  const address = questionAddress(m)
  const draftKey = questionDraftKey(address)
  const parts: QuestionPart[] = q.parts?.length ? q.parts : [q]
  const [saved, setSaved] = useState(() => loadDraft<QuestionDraft>(draftKey))
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const sending = useRef(false)
  const composing = useRef(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const focusOnStep = useRef(false)
  const fieldId = useId()
  const draft = restoreQuestionDraft(saved, parts)
  const { step } = draft
  const part = parts[step]
  const current = draft.answers[step]
  const batch = parts.length > 1
  const routing = q.source === 'routing'
  const quick = !routing && !batch && !part.multiSelect && part.options.length === 2 &&
    part.options.every((option) => !option.description && option.label.length <= 18)
  const [customOpen, setCustomOpen] = useState(false)
  const [details, setDetails] = useState(false)
  const written = !routing || customOpen || !!current.text
  const last = step === parts.length - 1
  const responses = draft.answers.map(questionAnswerText)
  const missing = responses.filter((response) => !response).length
  const canSubmit = last ? missing < parts.length : !!responses[step]
  const hasDetails = !routing && !quick && part.options.some((option) => option.description)

  useTextareaHeight(inputRef, current.text, 168, !sent && written)
  useLayoutEffect(() => {
    if (!focusOnStep.current) return
    focusOnStep.current = false
    inputRef.current?.focus()
  }, [step])

  const persist = (next: QuestionDraft) => {
    saveDraft(draftKey, next)
    setSaved(next)
  }
  const go = (next: number) => {
    focusOnStep.current = true
    persist({ ...draft, step: next })
  }
  const edit = (value: QuestionAnswer) => persist({
    ...draft, answers: draft.answers.map((row, i) => i === step ? value : row),
  })
  const select = (label: string, checked: boolean) => {
    const selected = part.multiSelect
      ? checked ? [...current.selected, label] : current.selected.filter((item) => item !== label)
      : [label]
    edit({ text: '', selected })
  }
  const submit = async (skip = false, explicit?: string) => {
    if (sending.current || composing.current || (skip && !q.optional)) return
    if (!skip && !explicit && !canSubmit) return
    if (!skip && !last) { go(step + 1); return }
    sending.current = true
    setBusy(true)
    const control = routing && document.activeElement instanceof HTMLElement ? document.activeElement : null
    let delivered = false
    try {
      const result = await tryApi('POST', '/sessions/' + encodeURIComponent(address.sessionId) + '/answer', {
        questionId: address.questionId, expectedTurn: address.turn,
        ...(skip ? { skip: true } : { answer: formatQuestionAnswers(parts, explicit ? [explicit] : responses) }),
      })
      if (result !== undefined) {
        delivered = true
        saveDraft(draftKey, null)
        setSent(true)
      }
    } finally {
      sending.current = false
      setBusy(false)
      if (!delivered && control) requestAnimationFrame(() => {
        if (document.activeElement === document.body && control.isConnected) control.focus()
      })
    }
  }
  const openCustom = () => {
    setCustomOpen(true)
    requestAnimationFrame(() => inputRef.current?.focus())
  }
  if (sent) return <p className="ask-dock-sent" role="status">Решение отправлено</p>
  return (
    <form className="ask-card ask-wizard" aria-busy={busy || undefined}
      aria-label={routing ? 'Выбор работы' : batch ? 'Вопросы агента' : 'Вопрос агента'}
      onSubmit={(event) => { event.preventDefault(); void submit() }}
      onKeyDown={(event) => {
        if (routing || event.altKey || event.ctrlKey || event.metaKey || composing.current || event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229 || busy || part.multiSelect || !/^[1-9]$/.test(event.key) || (event.target as Element).closest('textarea, select')) return
        const option = part.options[Number(event.key) - 1]
        if (option) {
          event.preventDefault()
          select(option.label, true)
          event.currentTarget.querySelectorAll<HTMLElement>(quick ? '.ask-quick-choice' : 'input[type="radio"]')[Number(event.key) - 1]?.focus()
        }
      }}>
      <header className="ask-dock-head">
        <CircleHelp className="ask-dock-glyph" aria-hidden />
        <div className="ask-text" id={fieldId + '-question'}>
          <Markdown text={part.text} />
        </div>
        <div className="ask-dock-nav">
          {batch && <>
            <span className="ask-progress num" id={fieldId + '-progress'}>{step + 1} из {parts.length}</span>
            <button type="button" className="icon-btn icon-btn-sm" aria-label="Предыдущий вопрос" disabled={step === 0 || busy} onClick={() => go(step - 1)}><ChevronLeft aria-hidden /></button>
            <button type="button" className="icon-btn icon-btn-sm" aria-label="Следующий вопрос" disabled={last || busy} onClick={() => go(step + 1)}><ChevronRight aria-hidden /></button>
          </>}
          <button type="button" className="icon-btn icon-btn-sm" aria-label="Свернуть вопрос" aria-expanded={true} disabled={busy} onClick={collapse}><ChevronDown aria-hidden /></button>
        </div>
      </header>
      {batch && <span className="sr-only" aria-live="polite" aria-atomic="true">Вопрос {step + 1} из {parts.length}. {part.text}</span>}
      <div className="ask-dock-scroll">
        {(routing || quick) && <div className="ask-choices" role="group" aria-labelledby={fieldId + '-question'}>
          {part.options.map((option, i) => <button key={option.value ?? i} type="button"
            className={routing ? 'ask-row ask-route-choice' : 'ask-row ask-quick-choice'} disabled={busy}
            aria-keyshortcuts={quick && i < 9 ? String(i + 1) : undefined}
            data-selected={quick && current.selected.includes(option.label) || undefined}
            onClick={() => {
              if (quick) select(option.label, true)
              void submit(false, routing ? option.value ?? option.label : option.label)
            }}>
            {quick ? <kbd aria-hidden>{i + 1}</kbd> : <ArrowRight className="ask-row-glyph" aria-hidden />}
            <span className="ask-option-label">
              {option.label}
              {option.description && <span className="ask-option-desc">{option.description}</span>}
            </span>
          </button>)}
        </div>}
        {!routing && !quick && part.options.length > 0 && (
          <fieldset id={fieldId + '-choices'} className="ask-choices" disabled={busy}
            role={part.multiSelect ? undefined : 'radiogroup'} aria-labelledby={fieldId + '-question'}>
            <legend className="sr-only">{part.multiSelect ? 'Выберите один или несколько вариантов' : 'Выберите один вариант'}</legend>
            {part.options.map((option, i) => {
              const selected = current.selected.includes(option.label)
              return <label key={i} className="ask-row ask-choice" data-selected={selected || undefined}>
                <input type={part.multiSelect ? 'checkbox' : 'radio'} className={part.multiSelect ? 'ask-checkbox' : 'sr-only'}
                  name={fieldId} checked={selected} aria-keyshortcuts={!part.multiSelect && i < 9 ? String(i + 1) : undefined}
                  onChange={(event) => select(option.label, event.currentTarget.checked)} />
                {!part.multiSelect && <span className="ask-option-key" aria-hidden>
                  {i < 9 && <kbd>{i + 1}</kbd>}
                </span>}
                <span className="ask-option-label">
                  {option.label}
                  {option.description && (details || selected) && <span className="ask-option-desc">{option.description}</span>}
                </span>
                {!part.multiSelect && selected && <Check className="ask-selected-mark" aria-hidden />}
              </label>
            })}
          </fieldset>
        )}
        {!written && <button className="ask-row ask-written-toggle" type="button" disabled={busy} onClick={openCustom}>
          <Pencil className="ask-row-glyph" aria-hidden />Свой ответ
        </button>}
        {written && <label className="ask-row ask-written" data-selected={!!current.text.trim() || undefined}>
          <Pencil className="ask-row-glyph" aria-hidden />
          <span className="sr-only">Свой ответ</span>
          <textarea className="ask-input" placeholder="Свой ответ" rows={1} ref={inputRef} value={current.text} disabled={busy}
            aria-describedby={fieldId + '-question' + (batch ? ' ' + fieldId + '-progress' : '')} aria-keyshortcuts="Enter Shift+Enter"
            onChange={(event) => edit({ text: event.currentTarget.value, selected: [] })}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { composing.current = false }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
              event.preventDefault()
              if (!event.repeat) void submit()
            }} />
        </label>}
      </div>
      {(step > 0 || hasDetails || q.optional || canSubmit || busy) && <footer className="ask-actions">
        <div className="ask-actions-start">
          {step > 0 && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => go(step - 1)}>Назад</Button>}
          {hasDetails && <button className="ask-details" type="button" aria-expanded={details} disabled={busy}
            aria-controls={fieldId + '-choices'} onClick={() => setDetails(!details)}>{details ? 'Скрыть пояснения' : 'Пояснения'}</button>}
        </div>
        {q.optional && <Button type="button" size="sm" disabled={busy} aria-label={routing ? 'Отменить продолжение' : undefined}
          onClick={() => void submit(true)}>{routing ? 'Отменить' : 'Пропустить'}</Button>}
        {batch && last && missing > 0 && canSubmit && <span className="ask-unanswered muted">Без ответа: {missing}</span>}
        {(canSubmit || busy) && <Button type="submit" size="sm" variant="primary" busy={busy} disabled={!canSubmit}>
          {last ? 'Отправить' : 'Дальше'}
        </Button>}
      </footer>}
    </form>
  )
}

export function QuestionDock({ sessionId, questions, ref }: { sessionId: string; questions: Message[]; ref?: Ref<(messageId: string) => void> }) {
  const [folded, setFolded] = useState(() => loadDraft<boolean>('questions-folded:' + sessionId) === true)
  const [selected, setSelected] = useState(() => loadDraft<string>('question-selected:' + sessionId))
  const toggle = useRef<HTMLButtonElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const focus = useRef(false)
  const current = questions.find((m) => m.id === selected) ?? questions[0]
  useEffect(() => {
    if (!current) return
    if (current.id !== selected) setSelected(current.id)
    saveDraft('question-selected:' + sessionId, current.id)
  }, [current?.id, selected, sessionId])
  useLayoutEffect(() => {
    if (!focus.current) return
    focus.current = false
    if (folded) toggle.current?.focus()
    else root.current?.querySelector<HTMLElement>('.ask-choice input, .ask-route-choice, .ask-quick-choice, textarea')?.focus()
  }, [folded])
  useImperativeHandle(ref, () => (messageId: string) => {
    setSelected(messageId)
    setFolded(false)
    saveDraft('questions-folded:' + sessionId, false)
    requestAnimationFrame(() => root.current?.querySelector<HTMLElement>('.ask-dock-nav button[aria-expanded]')?.focus())
  }, [sessionId])
  if (!current) return null
  const fold = (value: boolean) => {
    focus.current = true
    saveDraft('questions-folded:' + sessionId, value)
    setFolded(value)
  }
  return <section className="ask-dock" aria-label="Вопросы к вам">
    {folded ? <button className="btn ask-dock-restore" type="button" ref={toggle} aria-expanded={false} onClick={() => fold(false)}>
      <CircleHelp aria-hidden /><span className="sr-only">Развернуть вопрос. </span>
      <span className="ellipsis">{questions.length === 1 ? (current.question?.parts?.[0]?.text || current.question?.text) : 'Открытые вопросы · ' + questions.length}</span><ChevronDown aria-hidden />
    </button> : <div ref={root}>
      {questions.length > 1 && <label className="ask-dock-picker">
        <span>Открытые вопросы</span>
        <select className="input" value={current.id} onChange={(event) => setSelected(event.currentTarget.value)}>
          {questions.map((m) => <option key={m.id} value={m.id}>{(m.question?.parts?.[0]?.text || m.question?.text || '').split('\n')[0]}</option>)}
        </select>
      </label>}
      <QuestionCard key={questionDraftKey(questionAddress(current))} m={current} collapse={() => fold(true)} />
    </div>}
  </section>
}

export function MessageQuestion({ m }: { m: Message }) {
  const q = m.question
  if (!q) return <div className="msg">{m.text}</div>
  const label = q.parts?.length ? q.parts.length + ' вопроса' : q.text.split('\n')[0]
  return <div className="ask-history muted" role="note"><CircleHelp aria-hidden />
    <span className="ellipsis">{label} · {q.resolved === 'skipped' ? 'пропущен' : q.answer ? 'отвечено' : q.answered ? 'закрыто' : 'ждёт ответа'}</span>
  </div>
}

// ---------- permissions ----------

/** «Выполнить команду: git push origin feature/T-1», «Изменить файл: src/sum.js», «Playwright / click». */
function actionLine(tool: string, input: unknown): { icon: ReactNode; text: string } {
  const i = obj(input)
  // GigaCode's ToolCall wrapper puts its JSON arguments in the request title: never show that as the tool's name
  const name = /^\s*[{[]/.test(tool) ? '' : tool
  if (typeof i.subagent_type === 'string') return { icon: <Bot />, text: `Запустить субагента ${i.subagent_type}: ${String(i.description ?? summarizeInput(input))}` }
  if (!name) return { icon: <Wrench />, text: summarizeInput(input) || 'Вызов инструмента' }
  switch (toolKind(tool)) {
    case 'shell': return { icon: <SquareTerminal />, text: `Выполнить команду: ${String(i.command ?? i.cmd ?? summarizeInput(input))}` }
    case 'edit': return { icon: <Pencil />, text: `Изменить файл: ${pathOf(input) ?? summarizeInput(input)}` }
    case 'read': return { icon: <Eye />, text: `Прочитать файл: ${pathOf(input) ?? summarizeInput(input)}` }
    case 'mcp': { const [server, name] = mcpParts(tool); return { icon: <Plug />, text: `${server ? `${server} / ` : ''}${name}` } }
    default: return { icon: <Wrench />, text: `${tool}: ${summarizeInput(input)}` }
  }
}

/** Headless: the CLI already said no; what the buttons do is retry with an allowance, allow for the chat, or leave it. */
const HEADLESS_LABEL = (o: PermissionOption) =>
  isReject(o) ? 'Оставить отклонённым' : isOnce(o) ? 'Разрешить и повторить' : isProject(o) ? 'Разрешать всегда в этом проекте'
    : /session|always/i.test(`${o.id} ${o.kind ?? ''}`) ? 'Разрешать всегда в этой сессии' : optionLabel(o)
/** ACP: GigaCode's own option names may list the whole command cut into patterns — say what the option does instead. */
const ACP_LABEL = (o: PermissionOption) => {
  const l = optionLabel(o)
  if (isReject(o)) return 'Запретить'
  if (isOnce(o)) return 'Разрешить'
  if (/always/i.test(`${o.id} ${o.kind ?? ''} ${l}`)) return /\buser\b|global/i.test(l) ? 'Разрешать всегда (во всех проектах)' : /project/i.test(l) ? 'Разрешать всегда в этом проекте' : 'Разрешать всегда'
  return l.length > 60 ? `${l.slice(0, 57)}…` : l
}

/** allow_project: every chat of this project (the agent's settings for this workspace), not only this one. */
const isProject = (o: PermissionOption) => /project/i.test(`${o.id} ${o.kind ?? ''}`)

const isReject = (o: PermissionOption) => /reject|deny/i.test(`${o.id} ${o.kind ?? ''}`)
const isOnce = (o: PermissionOption) => /allow_once|^allow$/i.test(o.kind ?? o.id)
const optionLabel = (o: PermissionOption) => o.label ?? o.name ?? o.id

/** How a resolved request reads afterwards. */
function resolvedText(o: PermissionOption | undefined, id: string) {
  if (!o) return id === 'cancelled' ? 'Отменено' : 'Решено'
  if (isReject(o)) return 'Запрещено'
  if (isOnce(o)) return 'Разрешено один раз'
  if (isProject(o)) return 'Разрешено в этом проекте'
  return /session|always/i.test(`${o.id} ${o.kind ?? ''}`) ? 'Разрешено в этой сессии' : optionLabel(o)
}

/**
 * «Агент запрашивает разрешение»: what it wants to do, why, the full input on demand, and the agent's options
 * (allow once = primary, allow for the session = secondary, reject = danger outline, with an optional note).
 * Enter allows once, Esc moves to «Запретить». Once chosen it folds to «Разрешено один раз» / «Запрещено».
 */
export function PermissionCard({ m }: { m: Message }) {
  const p = m.permission!
  const [choice, setChoice] = useAnswer(m.id, permissionSettled(p))
  const here = useStore((s) => s.sessions.find((x) => x.id === m.sessionId))
  const from = useStore((s) => (m.from && m.from !== m.sessionId && m.from !== 'user' ? s.sessions.find((x) => x.id === m.from) : undefined))
  const headless = p.transport !== 'acp'
  const [busy, setBusy] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [noteOpen, setNoteOpen] = useState(false) // «Добавить пояснение»: before the decision, never instead of it
  const rejectRef = useRef<HTMLButtonElement>(null)
  const { icon, text } = actionLine(p.tool, p.input)
  const who = from ? `субагент ${subTitle(from.title)?.[0] ?? from.title}: ` : ''
  const options = p.options
  const primary = options.find(isOnce) ?? options.find((o) => !isReject(o))
  const choose = async (o: PermissionOption) => {
    if (busy) return
    setBusy(o.id)
    const res = await tryApi('POST', `/sessions/${encodeURIComponent(m.sessionId)}/permission`, { permissionId: p.id, optionId: o.id, note: isReject(o) && note.trim() ? note.trim() : undefined })
    setBusy(null)
    if (res !== undefined) setChoice(o.id)
  }
  // Inside a built-in sub-agent's own (read-only) chat: a record; the answer belongs to the parent chat.
  if (here?.virtual) {
    return (
      <div className="perm-card perm-done" role="note">
        <ShieldAlert aria-hidden /><span className="ellipsis">CLI отклонил: {text}</span>
        {here.parentId && <button type="button" className="link" onClick={() => openSession(here.parentId!)}>ответить в родительском чате</button>}
      </div>
    )
  }
  if (choice) {
    const o = options.find((x) => x.id === choice)
    const rejected = !!o && isReject(o)
    return (
      <div className="perm-card perm-done" data-rejected={rejected || undefined} role="note">
        <ShieldAlert aria-hidden />
        <span className="ellipsis">{who}{!o // «cancelled» (Stop, a new turn) or an option this client does not know
          ? `${resolvedText(o, choice)}: ${p.pattern ?? text}`
          : headless
            ? (rejected ? `Оставлено отклонённым: ${p.pattern ?? text}` : `Разрешено: ${p.pattern ?? text}${isOnce(o) ? ' · повтор отправлен' : isProject(o) ? ' · для этого проекта' : ' · для этого чата'}`)
            : `${resolvedText(o, choice)}: ${text}`}</span>
      </div>
    )
  }
  if (p.delegated && here?.delegatedPermissionId === p.id) {
    return <div className="perm-card perm-done" role="note"><ShieldAlert aria-hidden /><span>Разрешение на чтение ждёт координатора</span></div>
  }
  const onKey = (e: KeyboardEvent) => {
    if ((e.target as Element).matches('textarea, input')) return
    if (e.key === 'Enter' && primary) { e.preventDefault(); void choose(primary) }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); rejectRef.current?.focus() }
  }
  return (
    <section className="perm-card" aria-label="Запрос разрешения" onKeyDown={onKey}>
      <header className="perm-head"><ShieldAlert aria-hidden />
        {who && <span className="perm-from">{who}</span>}
        Агент просит разрешение
      </header>
      <div className="perm-action"><span className="perm-icon" aria-hidden>{icon}</span><span className="mono">{text}</span></div>
      {headless && p.pattern && <p className="perm-reason muted">Будет разрешено: <span className="mono">{p.pattern}</span></p>}
      <Disclosure className="perm-more" summary={<span>Подробности</span>}>
        {p.reason && <p className="perm-reason muted">{p.reason}</p>/* the CLI's own words, in English: on demand */}
        <pre>{typeof p.input === 'string' ? p.input : JSON.stringify(p.input, null, 2)}</pre>
      </Disclosure>
      <div className="perm-actions">
        {options.map((o) => (
          <Button
            key={o.id}
            ref={isReject(o) ? rejectRef : undefined}
            size="sm"
            variant={o === primary ? 'primary' : isReject(o) ? 'danger' : 'secondary'}
            className={isReject(o) ? 'btn-outline' : undefined}
            busy={busy === o.id}
            disabled={busy !== null && busy !== o.id}
            onClick={() => void choose(o)}
            data-tip={!headless && optionLabel(o).length > 60 ? optionLabel(o) : undefined}
          >
            {headless ? HEADLESS_LABEL(o) : ACP_LABEL(o)}
          </Button>
        ))}
      </div>
      {options.some(isReject) && !noteOpen && <button type="button" className="link-btn perm-note-open" onClick={() => setNoteOpen(true)}>Добавить пояснение к отказу</button>}
      {noteOpen && (
        <input autoFocus className="input perm-note" aria-label="Комментарий к запрету" placeholder="Почему нет или что сделать вместо (необязательно)" value={note} onChange={(e) => setNote(e.target.value)} />
      )}
    </section>
  )
}
