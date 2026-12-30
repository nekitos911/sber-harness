import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Minimize2, X } from 'lucide-react'
import { getState, sessionContinuityId, useStore, type State } from '../../store'
import { catalogModel, modelChoices, pickerModels } from '../../lib/models'
import { modelLoad } from '../../lib/modelLoad'
import { chatDetailCommand, contextBlocked, contextBusy, contextCommandBlock, contextWindowRequest, profileBusy } from '../../lib/chatContextEstimate'
import { useNow } from '../../lib/useNow'
import { deliver, deliveryCancelled, outboxSessionId, useOutbox } from '../../lib/outbox'
import { fullTime, plural, tokens } from '../../lib/format'
import { useSettings } from '../../lib/agents'
import type { Session } from '../../types'
import { Button, Popover } from '../ui'
import { ContextAnalysis } from './ContextAnalysis'
import { compactionSummary } from './contextCompaction'
import { CompressionActivity } from './ContextDivider'
import { contextReading, lastCompression, ringModel, usagePercent } from './contextRingUsage'
import '../model-context.css'

const R = 7
const C = 2 * Math.PI * R
const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
const windowSources = {
  'context-command': 'Команда CLI', catalogue: 'Каталог CLI', acp: 'Номинал CLI по ACP',
  'catalogue-label': 'Имя в каталоге CLI', configured: 'Настройки модели', 'global-fallback': 'Общие настройки',
}

const windowCommand = '/context'
const windowActionAccess = (state: State, id: string) => ({
  connected: state.conn === 'open',
  allowed: !state.authExpired,
  pendingStop: state.jobs.some(job => job.actionKey === `stop:${id}`),
  executionWaiting: !!state.executionBudget?.waitReasons?.[id],
})

export function ContextRing({ session, running, pendingModel }: {
  session: Session; running: boolean; pendingModel?: { value: string | null } | null
}) {
  const agent = useStore((s) => s.agents.find((a) => a.id === session.agent))
  const [open, setOpen] = useState(false)
  const agentBusy = useStore(s => open && profileBusy(s.sessions, session.agent))
  const waiting = running || agentBusy || contextBusy(session)
  const blocked = contextBlocked(session)
  const connected = useStore(s => s.conn === 'open')
  const allowed = useStore(s => !s.authExpired)
  const pendingStop = useStore(s => s.jobs.some(job => job.actionKey === `stop:${session.id}`))
  const executionWaiting = useStore(s => !!s.executionBudget?.waitReasons?.[session.id])
  const outbox = useOutbox(session.id)
  const pendingDelivery = outbox.some(o => outboxSessionId(o) === session.id && !deliveryCancelled(o) && o.receipt?.state !== 'completed')
  const sentSinceOutboxRender = useRef(false)
  useLayoutEffect(() => {
    sentSinceOutboxRender.current = false
    if (!open) return
    const onSent = (event: Event) => {
      const id = (event as CustomEvent<string>).detail
      if (sessionContinuityId(getState().sessions, id) === session.id) sentSinceOutboxRender.current = true
    }
    // Deliver publishes this synchronously, before React commits the new outbox.
    globalThis.window.addEventListener('harness:sent', onSent)
    return () => globalThis.window.removeEventListener('harness:sent', onSent)
  }, [open, outbox, session.id])
  const sendingWindow = useRef(false)
  const refreshingEstimate = useRef(false)
  const [estimateRefreshing, setEstimateRefreshing] = useState(false)
  const markEstimateRefreshing = useCallback((value: boolean) => {
    refreshingEstimate.current = value
    setEstimateRefreshing(value)
  }, [])
  const [windowSending, setWindowSending] = useState(false)
  const windowHelpId = useId()
  const [preview, setPreview] = useState(false)
  const [busy, setBusy] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  const settings = useSettings()?.agents?.[session.agent]
  const catalog = useMemo(() => pickerModels(agent?.models, settings?.models), [agent?.models, settings?.models])
  const choices = useMemo(() => modelChoices(catalog), [catalog])
  const configured = catalogModel(settings?.model || settings?.modelGrades?.default, choices.models)?.id
  const provider = agent?.defaultModel?.trim()
  const fallback = settings?.model && configured ? configured : provider && !choices.unavailable(provider) ? provider : configured
  const selected = pendingModel ? pendingModel.value : session.model
  const { model, modelId, window, ctx, gauge, sameModel, matches } =
    ringModel(session, catalog, selected, fallback ?? null, { saving: !!pendingModel, fallbackTokens: settings?.contextFallbackTokens })
  const [expiry, setExpiry] = useState(0)
  const now = Math.max(useNow(), expiry, Date.now())
  const expiresAt = open ? model?.load?.expiresAt : null
  useEffect(() => {
    if (!expiresAt || expiresAt <= Date.now()) return
    const timer = setTimeout(() => setExpiry(expiresAt), expiresAt - Date.now())
    return () => clearTimeout(timer)
  }, [expiresAt])
  const compress = agent?.compressCommand?.trim()
  const compression = session.compression
  const cannotSend = blocked || waiting || windowSending || estimateRefreshing || !!pendingModel
  const compressContext = async () => {
    if (!compress || busy || cannotSend) return
    setBusy(true)
    setOpen(false)
    try { await deliver(session.id, compress, 'queue') } finally { setBusy(false) }
  }
  const used = ctx?.tokens
  const measured = gauge?.used ?? used
  const needEstimate = !running && measured == null && !session.context
  const messages = useStore(s => needEstimate ? s.messages[session.id] : undefined)
  const partial = useStore(s => !!(s.transcripts[session.id]?.before || s.transcripts[session.id]?.offset))
  const result = useMemo(() => messages && lastCompression(session, messages, partial, compress), [session, messages, partial, compress])
  // A plain transcript may lack a model note. Keep the result tied to the model that first displayed this turn.
  const [origin, setOrigin] = useState<{ sessionId: string; requestId: string; model: string | null }>()
  if (result && (origin?.sessionId !== session.id || origin.requestId !== result.requestId || (!origin.model && modelId))) {
    setOrigin({ sessionId: session.id, requestId: result.requestId, model: modelId })
  }
  const compressed = matches && result && sameModel(result.model ?? origin?.model) && sameModel(session.model) ? result : null
  const compressedThrough = compression?.state === 'completed' ? compression.turn : compressed?.turn
  const amount = measured ?? compressed?.after
  const gaugeUsed = amount != null && Number.isSafeInteger(amount) && amount >= 0 ? amount : null
  const fullLimit = window?.limit ?? (modelId && model?.available !== false && (compressed ||
    (ctx && session.contextMatchesWindow === true)) ? session.contextLimit : null)
  const reading = contextReading(window, gauge, gaugeUsed, !!compressed, fullLimit)
  const { percent: pct, level, estimated, remaining } = reading
  const share = pct == null ? null : Math.min(1, pct / 100)
  const approximateShare = estimated || gauge?.rounded
  const pctLabel = pct == null ? null : (approximateShare ? '≈' : '') + usagePercent(pct)
  const basis = reading.basis === 'auto' ? 'Порог автосжатия' : reading.basis === 'effective' ? 'Эффективное окно'
    : window?.source === 'acp' ? 'Номинал CLI по ACP' : 'Полное окно'
  const shownWindow = fullLimit ? (window?.precision === 'approximate' ? '≈' : '') + number.format(fullLimit) : null
  const limitLabel = reading.basis === 'nominal' ? shownWindow :
    reading.limit && (estimated ? '≈' : '') + number.format(reading.limit)
  const usage = !matches ? 'Для выбранной модели пока нет замера'
    : gaugeUsed == null ? 'Расход пока неизвестен'
    : gauge?.estimated ? `Оценка CLI ≈${number.format(gaugeUsed)} токенов`
    : `${compressed ? 'После сжатия ≈' : gauge?.rounded ? 'Занято ≈' : 'Занято '}${number.format(gaugeUsed)}${pct != null && limitLabel ? ' из ' + limitLabel : ''} токенов`
  const balance = remaining == null ? null :
    (remaining < 0 ? (reading.basis === 'auto' ? 'Порог автосжатия превышен на ' : 'Лимит превышен на ')
      : reading.basis === 'auto' ? 'До автосжатия ' : reading.basis === 'effective' ? 'До границы эффективного окна ' : 'До границы окна ') +
    (approximateShare ? '≈' : '') + number.format(Math.abs(remaining)) + ' ' + plural(Math.abs(remaining), 'токен', 'токена', 'токенов')
  const fullWindow = shownWindow && fullLimit && (pct == null || reading.basis !== 'nominal')
    ? 'Полное окно ' + shownWindow + ' ' + plural(fullLimit, 'токен', 'токена', 'токенов') : null
  const windowRequest = contextWindowRequest(window, fullLimit)
  const limitNote = windowRequest === 'stale' ? 'Размер окна устарел'
    : windowRequest === 'missing' ? 'Размер окна неизвестен'
    : windowRequest === 'fallback' ? 'Размер окна предварительный' : null
  const canRequestWindow = !!windowRequest && agent?.contextCommand?.trim() === windowCommand
  const detailCommand = !windowRequest && matches ? chatDetailCommand(session, agent) : null
  const windowBlocked = pendingModel || agent?.enabled === false || choices.unavailable(modelId) || !sameModel(selected ?? fallback)
    ? 'Команда недоступна для выбранной модели или профиля.'
    : contextCommandBlock(session, { connected, allowed, pendingStop, pendingDelivery, executionWaiting,
      profileRunning: running || agentBusy || estimateRefreshing })
  async function requestWindow() {
    if ((!canRequestWindow && !detailCommand) || windowBlocked || busy || sentSinceOutboxRender.current ||
        sendingWindow.current || refreshingEstimate.current) return
    const state = getState()
    const chat = state.sessions.find(s => s.id === session.id)
    const profile = state.agents.find(a => a.id === session.agent)
    const currentModel = catalogModel(modelId, pickerModels(profile?.models, state.settings?.agents[session.agent]?.models))
    if (currentModel?.id !== model?.id || currentModel?.available === false ||
        (currentModel?.contextWindow && !currentModel.contextWindow.stale && currentModel.contextWindow !== model?.contextWindow)) return
    if (!chat || chat.agent !== session.agent || chat.model !== session.model || chat.cliModel !== session.cliModel ||
        profile?.contextCommand?.trim() !== windowCommand || profile.enabled === false || profile.defaultModel !== agent?.defaultModel ||
        chat.contextWindow !== session.contextWindow || (detailCommand && chatDetailCommand(chat, profile) !== detailCommand) ||
        contextCommandBlock(chat, { ...windowActionAccess(state, chat.id), pendingDelivery, profileRunning: profileBusy(state.sessions, chat.agent) })) return
    sendingWindow.current = true
    setWindowSending(true)
    try { await deliver(chat.id, detailCommand ?? windowCommand, 'queue') }
    finally { sendingWindow.current = false; setWindowSending(false) }
  }
  const hint = ['Контекст чата', approximateShare && pctLabel && 'оценка', pctLabel, usage, pctLabel && basis, balance, fullWindow, limitNote].filter(Boolean).join(' · ')
  const load = modelLoad(model, now)
  const missingLoad = load.level === 'unknown' && !load.stale
  const turn = { input: ctx?.lastTurn?.input ?? ctx?.input, output: ctx?.lastTurn?.output ?? ctx?.output, cached: ctx?.lastTurn?.cacheRead ?? ctx?.cached }
  const summary = <>
    <div className="ctx-head">
      <strong>Контекст чата{approximateShare && pct != null ? ' · оценка' : ''}</strong>
      {pctLabel && <span className="num">{pctLabel}</span>}
      {open && <button className="icon-btn icon-btn-sm" type="button" aria-label="Закрыть сведения о контексте"
        onClick={() => { setOpen(false); btn.current?.focus({ preventScroll: true }) }}><X aria-hidden /></button>}
    </div>
    {share != null && <div className="ctx-bar" data-level={level} role="meter" aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={share * 100} aria-label={basis} aria-valuetext={hint}>
      <span style={{ width: `${share * 100}%` }} />
    </div>}
    <div className="ctx-usage">
      <span className="num">{usage}</span>
      {pct != null && <small className="muted">{basis}</small>}
    </div>
    {balance && <span className="num">{balance}</span>}
    {fullWindow && <span className="num">{fullWindow}</span>}
    {limitNote && <small className={window?.stale ? 'ctx-stale' : 'muted'}>{limitNote}</small>}
    {matches && session.context && !ctx && <small className="muted">Расход другой модели или профиля не учитывается.</small>}
  </>
  return (
    <>
      <div className="ctx-anchor" onMouseEnter={() => setPreview(!open)} onMouseLeave={() => setPreview(false)}
        onFocus={() => setPreview(!open)} onBlur={() => setPreview(false)} onKeyDown={e => { if (e.key === 'Escape') setPreview(false) }}>
      <button ref={btn} type="button" className="ctx-ring" data-level={level} data-compressed={!!compressed || undefined} aria-label={hint} aria-expanded={open} aria-haspopup="dialog"
        aria-description={modelId ? 'Модель ' + modelId : undefined} data-tip-off
        onClick={() => { setPreview(false); setOpen(!open) }}>
        <svg key={modelId} viewBox="0 0 18 18" width="18" height="18" aria-hidden>
          <circle cx="9" cy="9" r={R} className="ctx-track" />
          {share != null && share > 0 && <circle cx="9" cy="9" r={R} className="ctx-fill" strokeDasharray={C} strokeDashoffset={C * (1 - share)} transform="rotate(-90 9 9)" />}
        </svg>
      </button>
      {preview && !open && <div className="ctx-preview" aria-hidden="true">{summary}</div>}
      </div>
      <Popover anchor={btn} open={open} onClose={() => setOpen(false)} placement="top-end" label="Контекст" className="ctx-pop">
        {summary}
        {compressedThrough != null && <small role="status">Сжатие завершено{compressed && ' · ≈ ' + compactionSummary(compressed.before, compressed.after)}</small>}
        {compression?.state === 'running' && <small role="status"><CompressionActivity session={session} /></small>}
        {compression?.state === 'stopped' && <small role="status">Сжатие остановлено.</small>}
        {compression?.state === 'failed' && <small role="status">Не удалось сжать контекст.</small>}
        {(canRequestWindow || detailCommand && !windowBlocked) && <div className="ctx-window-action">
          <Button size="sm" busy={windowSending} disabled={!!windowBlocked || busy} aria-describedby={windowHelpId}
            onClick={() => void requestWindow()}>
            {detailCommand ? 'Показать состав контекста' : windowRequest === 'fallback' ? 'Уточнить размер окна' : 'Получить размер окна'}
          </Button>
          <small className="muted" id={windowHelpId}>Отправит <code>{detailCommand ?? windowCommand}</code> в этот чат.
            {windowBlocked && <> {windowBlocked}</>}</small>
        </div>}
        <details className="ctx-info">
          <summary>Модель · {model?.label || modelId || 'Не определена'}</summary>
          <dl className="ctx-rows">
            <dt>Полное окно</dt><dd className="num">{shownWindow ?? 'Размер неизвестен'}{window && ' · ' + windowSources[window.source]}
              {window?.displays?.nominal && ' · ' + window.displays.nominal}</dd>
            {pct != null && reading.basis !== 'nominal' && gauge?.limitDisplay && <><dt>{basis}</dt><dd className="num">{gauge.limitDisplay}</dd></>}
            {!!ctx?.at && <><dt>Замер расхода</dt><dd className="num">{fullTime(ctx.at)}</dd></>}
            {model?.label && model.label !== modelId && <><dt>Модель</dt><dd>{modelId}</dd></>}
            {session.cliModel && !sameModel(session.cliModel) && <><dt>{running ? 'Сейчас в CLI' : 'Последний ход'}</dt><dd>{session.cliModel}</dd></>}
            {(turn.input != null || turn.output != null) && (
              <><dt>Последний шаг</dt><dd className="num">
                {[turn.input != null && `вход ${tokens(turn.input)}`, turn.output != null && `выход ${tokens(turn.output)}`, turn.cached != null && `из кэша ${tokens(turn.cached)}`].filter(Boolean).join(' · ')}
              </dd></>
            )}
            {selected && !sameModel(selected) && <><dt>Запрошена</dt><dd>{selected}</dd></>}
          </dl>
        </details>
        <small className="muted">{missingLoad
          ? <>CLI не передал данные о загрузке модели.{canRequestWindow && <> Команда <code>/context</code> их не возвращает.</>}</>
          : load.text}</small>
        {open && matches && !pendingModel && !session.virtual &&
          <ContextAnalysis key={[session.id, session.agent, modelId, session.cliModel, session.turnCount, running, session.compression?.state].join('/')}
            sessionId={session.id} model={session.cliModel ?? session.model ?? modelId} liveUsed={used} liveAt={ctx?.at} running={waiting}
            blocked={blocked || !connected || !allowed || pendingDelivery || pendingStop || windowSending}
            profileRunning={agentBusy} onRefreshing={markEstimateRefreshing} canReport={!detailCommand && !!agent?.contextCommand?.trim() && agent.enabled}
            compressedThrough={compressedThrough} limit={pct == null ? null : reading.limit} basis={basis} />}
        {!session.virtual && compress && <footer className="ctx-actions">
          <Button size="sm" icon={<Minimize2 />} disabled={cannotSend || busy}
            onClick={() => void compressContext()}>Сжать контекст</Button>
          {cannotSend && !compression && <small className="muted">{blocked ? 'Сжатие сейчас недоступно.' : 'Сжатие доступно после ответа агента.'}</small>}
        </footer>}
      </Popover>
    </>
  )
}
