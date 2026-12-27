import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react'
import { fullTime, plural, subTitle } from '../../lib/format'
import { ArrowRight, Bot, Check, ChevronDown, ChevronLeft, ChevronRight, CircleHelp, Eye, Pencil, Plug, ShieldAlert, SquareTerminal, Wrench } from 'lucide-react'
import { tryApi } from '../../api'
import { openSession, useStore } from '../../store'
import { loadDraft, saveDraft } from '../../lib/draft'
import { answerDeliveryLabel } from '../../lib/chatQueue'
import { formatQuestionAnswers, questionAddress, questionAnswerText, questionDraftKey, questionLayout, readQuestionAnswers, restoreQuestionDraft, selectedAnswers, type QuestionAnswer, type QuestionDraft } from '../../lib/questionDraft'
import { useTextareaHeight } from '../../lib/useTextareaHeight'
import { useMedia } from '../../lib/useMedia'
import { mcpParts, obj, safeToolInput, safeToolText, shellCommand, toolKind } from '../../lib/toolRun'
import { gotoMessage } from '../../lib/overview'
import type { Message, PermissionOption } from '../../types'
import { Markdown } from '../Markdown'
import { Button, Disclosure, Select } from '../ui'
import { CopyTextButton } from './MessageActions'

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

function QuestionCard({ m, collapse, compact }: { m: Message; collapse: () => void; compact?: boolean }) {
  const q = m.question!
  const address = questionAddress(m)
  const draftKey = questionDraftKey(address)
  const [saved, setSaved] = useState(() => loadDraft<QuestionDraft>(draftKey))
  const { parts, introduction, numbered } = questionLayout(q, saved)
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const sending = useRef(false)
  const composing = useRef(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const prompt = useRef<HTMLDivElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const focusOnStep = useRef(false)
  const fieldId = useId()
  const draft = restoreQuestionDraft(saved, parts)
  const { step } = draft
  const part = parts[step]
  const current = draft.answers[step]
  const batch = parts.length > 1
  const narrow = useMedia('(max-width: 600px)')
  const routing = q.source === 'routing'
  const quick = !routing && !batch && !part.multiSelect && part.options.length === 2 &&
    part.options.every((option) => !option.description && option.label.length <= 18)
  const [customOpen, setCustomOpen] = useState(false)
  const [details, setDetails] = useState(false)
  const written = (!routing && (!compact || !part.options.length)) || customOpen || !!current.text
  const last = step === parts.length - 1
  const responses = draft.answers.map(questionAnswerText)
  const missing = responses.filter((response) => !response).length
  const skipStep = numbered && !last && !responses[step] && missing < parts.length
  const canSubmit = last ? missing < parts.length : !!responses[step]
  const hasDetails = !routing && !quick && part.options.some((option) => option.description)

  useTextareaHeight(inputRef, current.text, 168, !sent && written)
  // The composer and the question share a non-shrinking footer. Give the option list
  // only the remaining height, including when a draft or the action row grows.
  useLayoutEffect(() => {
    const list = scroll.current
    const bottom = list?.closest<HTMLElement>('.chat-bottom')
    const chat = bottom?.closest<HTMLElement>('.chat')
    const log = chat?.querySelector<HTMLElement>('.chat-scroll')
    if (!list || !bottom || !chat || !log || sent) return
    const fit = () => {
      if (!chat.clientHeight) return
      const room = chat.getBoundingClientRect().bottom - bottom.getBoundingClientRect().bottom
      const budget = Math.max(84, Math.floor(list.offsetHeight + log.clientHeight + room - 48))
      list.style.maxHeight = `min(320px, 42vh, ${budget}px)`
    }
    const observer = new ResizeObserver(fit)
    observer.observe(chat)
    observer.observe(bottom)
    observer.observe(log)
    fit()
    return () => observer.disconnect()
  }, [sent])
  useLayoutEffect(() => {
    if (!focusOnStep.current) return
    focusOnStep.current = false
    const question = prompt.current
    const list = scroll.current
    if (!question || !list) return
    question.scrollTop = list.scrollTop = 0
    const choice = list.scrollHeight > list.clientHeight ? list.querySelector<HTMLElement>('.ask-choice input') : null
    const target = question.scrollHeight > question.clientHeight ? question : choice ?? inputRef.current
    target?.focus({ preventScroll: true })
  }, [step])

  const persist = (next: QuestionDraft) => {
    saveDraft(draftKey, next)
    setSaved(next)
  }
  const go = (next: number) => {
    focusOnStep.current = true
    setDetails(false)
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
  if (sent) return <p className="ask-dock-sent" role="status">Ответ сохранён</p>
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
        <div className="ask-text" id={fieldId + '-question'} ref={prompt} tabIndex={0} role="group" aria-label="Текст вопроса"
          style={narrow && batch ? { gridColumn: '1 / -1', gridRow: 2 } : undefined}>
          {q.deferredUser && <strong className="question-pending">Нужно уточнение</strong>}
          {q.escalation && <p className="muted">{q.escalation}</p>}
          {step === 0 && introduction && <div className="muted"><Markdown text={introduction} /></div>}
          <Markdown key={step} text={part.text} />
        </div>
        <div className="ask-dock-nav" style={narrow && batch ? { gridColumn: 3 } : undefined}>
          {batch && <>
            <span className="ask-progress num" id={fieldId + '-progress'}>{step + 1} из {parts.length}</span>
            <button type="button" className="icon-btn icon-btn-sm" aria-label="Предыдущий вопрос" disabled={step === 0 || busy} onClick={() => go(step - 1)}><ChevronLeft aria-hidden /></button>
            <button type="button" className="icon-btn icon-btn-sm" aria-label="Следующий вопрос" disabled={last || busy} onClick={() => go(step + 1)}><ChevronRight aria-hidden /></button>
          </>}
          {!compact && <button type="button" className="icon-btn icon-btn-sm" aria-label="Свернуть вопрос" aria-expanded={true} disabled={busy} onClick={collapse}><ChevronDown aria-hidden /></button>}
        </div>
      </header>
      {batch && <span className="sr-only" aria-live="polite" aria-atomic="true">Вопрос {step + 1} из {parts.length}. {part.text}</span>}
      <div className="ask-dock-scroll" ref={scroll}>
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
                  onFocus={event => event.currentTarget.closest('label')?.scrollIntoView({ block: 'nearest' })}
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
        {q.optional && (!numbered || missing === parts.length || skipStep) &&
          <Button type="button" size="sm" disabled={busy} aria-label={routing ? 'Отменить продолжение' : undefined}
            onClick={() => skipStep ? go(step + 1) : void submit(true)}>
            {routing ? 'Отменить' : numbered && !skipStep ? 'Пропустить все' : 'Пропустить'}
          </Button>}
        {batch && last && missing > 0 && canSubmit && <span className="ask-unanswered muted">Без ответа: {missing}</span>}
        {(canSubmit || busy) && <Button type="submit" size="sm" variant="primary" busy={busy} disabled={!canSubmit}>
          {last ? 'Отправить' : 'Дальше'}
        </Button>}
      </footer>}
    </form>
  )
}

export function QuestionDock({ sessionId, questions, ref, compact }: { sessionId: string; questions: Message[]; ref?: Ref<(messageId: string) => void>; compact?: boolean }) {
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
    {folded && !compact ? <button className="btn ask-dock-restore" type="button" ref={toggle} aria-expanded={false} onClick={() => fold(false)}>
      <CircleHelp aria-hidden /><span className="sr-only">Развернуть вопрос. </span>
      <span className="ellipsis">{questions.length === 1 ? (current.question?.parts?.[0]?.text || current.question?.text) : 'Открытые вопросы · ' + questions.length}</span><ChevronDown aria-hidden />
    </button> : <div ref={root}>
      {questions.length > 1 && <div className="ask-dock-picker">
        <span>Открытые вопросы</span>
        <Select label="Открытые вопросы" value={current.id} onChange={setSelected} placement="top-start"
          options={questions.map(m => ({ value: m.id, label: (m.question?.parts?.[0]?.text || m.question?.text || '').split('\n')[0] }))} />
      </div>}
      <QuestionCard key={questionDraftKey(questionAddress(current))} m={current} compact={compact} collapse={() => fold(true)} />
    </div>}
  </section>
}

export function MessageQuestion({ m }: { m: Message }) {
  const q = m.question
  const [expanded, setExpanded] = useState(false)
  const author = useStore((s) => q?.answeredBy && q.answeredBy !== 'user'
    ? s.sessions.find(session => session.id === q.answeredBy && session.kind === 'chat') : undefined)
  const origin = useStore((s) => q?.originSessionId
    ? s.sessions.find(session => session.id === q.originSessionId && session.kind === 'chat') : undefined)
  if (!q) return <div className="msg">{m.text}</div>
  const { parts, introduction } = questionLayout(q)
  const batch = parts.length > 1
  const first = safeToolText(parts[0].text.trim())
  const inline = !batch && !/[\n*_\x60[\]<>]/.test(first)
  const heading = batch ? parts.length + ' ' + plural(parts.length, 'вопрос', 'вопроса', 'вопросов') : 'Вопрос агента'
  const preview = (batch ? heading + ' · ' : '') + (first.split('\n')[0] || heading)
  const result = answerDeliveryLabel(q.answerDelivery) ?? (q.resolved === 'skipped' ? 'Пропущено'
    : q.resolved === 'cancelled' ? 'Отменено'
      : q.resolved === 'expired' ? 'Срок истёк'
        : q.answer ? 'Отвечено' : q.answered ? 'Закрыто · ответ не подтверждён' : q.authority?.kind === 'coordination' ? 'Ждёт координатора' : 'Ждёт ответа')
  const savedAnswer = !['skipped', 'cancelled', 'expired'].includes(q.resolved ?? '') ? q.answer : null
  const answers = savedAnswer ? readQuestionAnswers(parts, savedAnswer) : null
  const answeredBy = q.answeredBy === 'user' ? 'Пользователь' : author?.title || (q.answeredBy ? 'Агент' : '')
  const answerLabel = q.answeredBy === 'user' ? 'Ваш ответ' : 'Ответ'
  const openOrigin = () => {
    if (!origin) return
    openSession(origin.id)
    if (q.originQuestionId) requestAnimationFrame(() => gotoMessage(origin.id, q.originQuestionId!))
  }
  return <Disclosure className="ask-history" chevron="end" open={expanded} onToggle={setExpanded} summary={<>
    <CircleHelp className="ask-history-icon" aria-hidden />
    <span className="ask-history-title">{expanded && !inline ? heading : preview}</span>
    <span className="step-meta" data-tip={q.answeredAt ? fullTime(q.answeredAt) : undefined}>{result}</span>
  </>}>
    <div className="attention-history-body">
      {introduction && <Markdown text={safeToolText(introduction)} />}
      {parts.map((part, i) => {
        const answer = answers?.[i]
        const selected = answer ? selectedAnswers(part, answer) : null
        const options = part.options.map((option, index) => <li key={index} data-selected={selected?.has(index) || undefined}>
          {safeToolText(option.label)}{selected?.has(index) && <span className="ask-choice-caption"> · выбрано</span>}
          {option.description && <div className="ask-history-description">{safeToolText(option.description)}</div>}
        </li>)
        const other = options.filter((_, n) => !selected?.has(n))
        return <section className="ask-history-part" key={i}>
          {batch && <div className="ask-history-index">Вопрос {i + 1} из {parts.length}{part.header && ' · ' + safeToolText(part.header)}</div>}
          {!inline && <Markdown text={safeToolText(part.text)} />}
          {answer && <div className="ask-history-reply">
            <div className="ask-history-label">{answerLabel}</div>
            {selected ? <ul>{options.filter((_, n) => selected.has(n))}</ul>
              : <div className="ask-answer-text">{safeToolText(answer)}</div>}
          </div>}
          {other.length > 0 && (answer || savedAnswer
            ? <details className="ask-history-options">
              <summary>{selected ? 'Другие варианты' : 'Варианты ответа'} · {other.length}<ChevronRight aria-hidden /></summary>
              <ul>{other}</ul>
            </details>
            : <ul>{other}</ul>)}
        </section>
      })}
      {savedAnswer && !answers && <div className="ask-history-reply">
        <div className="ask-history-label">{answerLabel}</div><div className="ask-answer-text">{safeToolText(savedAnswer)}</div>
      </div>}
      {(answeredBy || q.answeredAt) && <div className="ask-history-meta">
        {author && author.id !== m.sessionId
          ? <button className="link" type="button" aria-label={'Открыть чат автора ответа · ' + answeredBy}
            onClick={() => openSession(author.id)}>{answeredBy}</button>
          : answeredBy}
        {answeredBy && q.answeredAt ? ' · ' : ''}{q.answeredAt ? fullTime(q.answeredAt) : null}
      </div>}
      {origin && origin.id !== m.sessionId && <Button size="sm" variant="ghost" onClick={openOrigin}
        title={origin.title}>Открыть исходный вопрос</Button>}
    </div>
  </Disclosure>
}

// ---------- permissions ----------

function actionLine(tool: string, input: unknown): { icon: ReactNode; text: string } {
  const name = /^\s*[{[]/.test(tool) ? '' : safeToolText(tool)
  const i = obj(input)
  if (typeof i.subagent_type === 'string') return { icon: <Bot />, text: 'Запустить субагента ' + safeToolText(i.subagent_type) }
  switch (toolKind(tool)) {
    case 'shell': {
      const command = shellCommand(input)
      const effect = /(?:^|[&;|]\s*|\s)(?:rm|rmdir|del|erase|Remove-Item|rd)(?=\s|$)/i.test(command)
        ? 'Удаление файлов или каталогов'
        : /\bgit\s+push\b/i.test(command) ? 'Публикация изменений'
          : /\b(?:curl(?:\.exe)?|Invoke-WebRequest|Invoke-RestMethod)\b/i.test(command) ? 'Сетевой запрос' : 'Выполнение команды'
      return { icon: <SquareTerminal />, text: effect }
    }
    case 'edit': return { icon: <Pencil />, text: 'Изменение файла' }
    case 'read': return { icon: <Eye />, text: 'Чтение файла' }
    case 'mcp': { const [server, method] = mcpParts(name); return { icon: <Plug />, text: [server, method].filter(Boolean).join(' / ') } }
    default: return { icon: <Wrench />, text: name || 'Вызов инструмента' }
  }
}

function PermissionDetails({ permission: p, cwd }: { permission: NonNullable<Message['permission']>; cwd?: string }) {
  const data = obj(p.input)
  const command = toolKind(p.name || p.tool) === 'shell' ? shellCommand(p.input) : ''
  const args = command ? Object.fromEntries(Object.entries(data).filter(([key]) => key !== 'command' && key !== 'cmd')) : p.input
  const text = command || (p.input != null ? safeToolInput(args, true) : '')
  const directory = data.cwd ?? data.directory ?? data.workdir ?? cwd
  const reason = p.reason && safeToolText(p.reason)
  const pattern = p.pattern && safeToolText(p.pattern)
  return <div className="attention-history-body">
    {typeof directory === 'string' && <p className="mono muted">{safeToolText(directory)}</p>}
    {reason && reason !== command && <p>{reason}</p>}
    {pattern && pattern !== command && <p>Область разрешения · <code>{pattern}</code></p>}
    {text && text !== '{}' && <><pre tabIndex={0} aria-label={command ? 'Команда' : 'Аргументы'}>{text}</pre>
      <CopyTextButton text={text} what={command ? 'команда' : 'аргументы'} /></>}
    {command && Object.keys(obj(args)).some(key => !['cwd', 'directory', 'workdir'].includes(key)) &&
      <pre tabIndex={0} aria-label="Аргументы">{safeToolInput(args, true)}</pre>}
    {(p.resolvedBy || p.resolvedAt) && <p className="muted">{[p.resolvedBy === 'user' ? 'Пользователь' : p.resolvedBy, p.resolvedAt && fullTime(p.resolvedAt)].filter(Boolean).join(' · ')}</p>}
  </div>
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
  const { icon, text } = actionLine(p.name || p.tool, p.input)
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
    return <Disclosure className="perm-history" chevron="end" summary={<>
      <ShieldAlert className="ask-history-icon" aria-hidden />
      <span className="ellipsis">{who}{text}</span><span className="step-meta">{resolvedText(o, choice)}</span>
      {rejected && <span className="sr-only">Действие отклонено</span>}
    </>}>
      {headless && o && !rejected && <p className="muted">CLI отклонил исходный вызов. Разрешение действует при повторной попытке. Результат смотрите в следующем вызове инструмента.</p>}
      <PermissionDetails permission={p} cwd={here?.cwd} />
    </Disclosure>
  }
  if (p.delegated && here?.delegatedPermissionId === p.id) {
    return <div className="perm-card perm-done" role="note"><ShieldAlert aria-hidden /><span>Разрешение на чтение ждёт координатора</span></div>
  }
  const onKey = (e: KeyboardEvent) => {
    if ((e.target as Element).matches('textarea, input')) return
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); rejectRef.current?.focus() }
  }
  return (
    <section className="perm-card" aria-label="Запрос разрешения" onKeyDown={onKey}>
      <header className="perm-head"><ShieldAlert aria-hidden />
        {who && <span className="perm-from">{who}</span>}
        Агент просит разрешение
      </header>
      <div className="perm-action"><span className="perm-icon" aria-hidden>{icon}</span>
        <span className="ellipsis">{text}</span>
        {here?.branch && <span className="ellipsis muted">{safeToolText(here.branch)}</span>}
      </div>
      {p.reason && <p className="perm-reason muted ellipsis">{safeToolText(p.reason)}</p>}
      <Disclosure className="perm-more" summary="Подробности"><PermissionDetails permission={p} cwd={here?.cwd} /></Disclosure>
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
            data-tip={!headless && optionLabel(o).length > 60 ? safeToolText(optionLabel(o)) : undefined}
          >
            {safeToolText(headless ? HEADLESS_LABEL(o) : ACP_LABEL(o))}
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
