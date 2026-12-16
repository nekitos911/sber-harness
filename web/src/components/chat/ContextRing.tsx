import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Minimize2, X } from 'lucide-react'
import { getState, sessionContinuityId, useStore, type State } from '../../store'
import { catalogModel } from '../../lib/models'
import { modelLoad } from '../../lib/modelLoad'
import { contextBlocked, contextBusy, contextCommandBlock, contextWindowRequest, profileBusy } from '../../lib/chatContextEstimate'
import { useNow } from '../../lib/useNow'
import { deliver, deliveryCancelled, outboxSessionId, useOutbox } from '../../lib/outbox'
import { tokens } from '../../lib/format'
import { normModels, useSettings } from '../../lib/agents'
import type { Session } from '../../types'
import { Button, Popover } from '../ui'
import { ContextAnalysis } from './ContextAnalysis'
import { compactionSummary } from './contextCompaction'
import { CompressionActivity } from './ContextDivider'
import { lastCompression } from './contextRingUsage'
import '../model-context.css'

const R = 7
const C = 2 * Math.PI * R
const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
const smallPercent = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 })
const windowSources = {
  'context-command': 'Команда CLI', catalogue: 'Каталог CLI',
  'catalogue-label': 'Имя в каталоге CLI', configured: 'Настройки модели', 'global-fallback': 'Общие настройки',
}

const windowCommand = '/context'
const windowActionAccess = (state: State, id: string) => ({
  connected: state.conn === 'open',
  allowed: !state.authExpired,
  pendingStop: state.jobs.some(job => job.actionKey === `stop:${id}`),
  executionWaiting: !!state.executionBudget?.waitReasons?.[id],
})

export function ContextRing({ session, running }: { session: Session; running: boolean }) {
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
  const grades = useSettings()?.agents?.[session.agent]?.modelGrades ?? {}
  const compress = agent?.compressCommand?.trim()
  const compression = session.compression
  const cannotSend = blocked || waiting || windowSending || estimateRefreshing
  const compressContext = async () => {
    if (!compress || busy || cannotSend) return
    setBusy(true)
    setOpen(false)
    try { await deliver(session.id, compress, 'queue') } finally { setBusy(false) }
  }
  // Prefer the model reported by the CLI over the requested model.
  const modelId = session.cliModel || session.model || agent?.defaultModel || session.contextWindow?.model ||
    (grades.default && agent?.models?.some((m) => (typeof m === 'string' ? m : m.id) === grades.default) ? grades.default : null)
  const catalog = normModels(agent?.models)
  const model = catalogModel(modelId, catalog)
  const now = useNow()
  const ctx = session.contextMatchesWindow === false || (session.context?.model && modelId && session.context.model !== modelId)
    ? null : session.context
  const used = ctx?.tokens
  const sessionWindow = session.contextWindow?.model === (model?.id ?? modelId) ? session.contextWindow : null
  const window = model?.available !== false ? sessionWindow ?? model?.contextWindow : null
  const gauge = session.contextGauge
  const measured = gauge?.used ?? used
  const needEstimate = !running && measured == null && gauge?.percent == null && !session.context
  const messages = useStore(s => needEstimate ? s.messages[session.id] : undefined)
  const partial = useStore(s => !!(s.transcripts[session.id]?.before || s.transcripts[session.id]?.offset))
  const result = useMemo(() => messages && lastCompression(session, messages, partial, compress), [session, messages, partial, compress])
  // A plain transcript may lack a model note. Keep the result tied to the model that first displayed this turn.
  const [origin, setOrigin] = useState<{ sessionId: string; requestId: string; model: string | null }>()
  if (result && (origin?.sessionId !== session.id || origin.requestId !== result.requestId || (!origin.model && modelId))) {
    setOrigin({ sessionId: session.id, requestId: result.requestId, model: modelId })
  }
  const sameModel = (id: string | null | undefined) => !id ||
    (catalogModel(id, catalog)?.id ?? id).toLowerCase() === (model?.id ?? modelId)?.toLowerCase()
  const compressed = result && sameModel(result.model ?? origin?.model) && sameModel(session.model) && sameModel(session.contextWindow?.model)
    ? result : null
  const compressedThrough = compression?.state === 'completed' ? compression.turn : compressed?.turn
  const gaugeUsed = measured ?? compressed?.after
  const fullLimit = window?.limit ?? (compressed && modelId && model?.available !== false ? session.contextLimit : null)
  const shownWindow = window?.displays?.nominal ?? (fullLimit ? number.format(fullLimit) : null)
  const nominal = gauge?.percent == null && fullLimit && !window?.stale && fullLimit > 0 && gaugeUsed != null && gaugeUsed >= 0
    ? 100 * gaugeUsed / fullLimit : null
  const pct = gauge?.percent ?? nominal
  const limitLabel = nominal != null ? shownWindow : compressed ? null : gauge?.limitDisplay ?? (gauge?.limit ? number.format(gauge.limit) : null)
  const share = pct == null ? null : Math.max(0, Math.min(1, pct / 100))
  const usageOnly = share == null && gaugeUsed != null && Number.isFinite(gaugeUsed) && gaugeUsed >= 0
  const estimated = !!compressed || gauge?.estimated || (pct != null && (nominal != null ? window?.precision === 'approximate'
    : sessionWindow?.policyPrecision === 'approximate' || sessionWindow?.policyScope === 'estimate'))
  const pctLabel = pct == null ? null : pct > 0 && pct < 0.01 ? '<0,01%'
    : `${estimated ? '≈' : ''}${(pct < 1 ? smallPercent : number).format(pct)}%`
  const basis = nominal != null ? 'Полное окно' : gauge?.basis === 'auto' ? 'Порог автосжатия' : 'Эффективное окно'
  const remaining = compressed ? null : gauge?.basis === 'auto' && gauge.limit && gaugeUsed != null && gaugeUsed > gauge.limit
    ? 'Порог автосжатия превышен на ' + number.format(gaugeUsed - gauge.limit)
    : gauge?.remaining == null ? null : (gauge.basis === 'auto' ? 'До автосжатия' : 'Свободно') + ' · ' + number.format(gauge.remaining)
  const level = nominal != null ? 'nominal' : ({ hard: 'critical', auto: 'high', warn: 'mid', safe: 'low', unknown: 'unknown' } as const)[gauge?.level ?? 'unknown']
  const usage = compressed ? `После сжатия ≈${number.format(compressed.after)} токенов`
    : gaugeUsed == null ? (compressedThrough != null ? 'Сжатие завершено' : 'Нет данных о расходе')
    : `${number.format(gaugeUsed)}${limitLabel ? ' из ' + limitLabel : ''} токенов`
  const windowRequest = contextWindowRequest(window, fullLimit)
  const limitNote = windowRequest === 'stale' ? 'Размер окна устарел'
    : windowRequest === 'missing' ? 'Размер окна неизвестен'
    : windowRequest === 'fallback' ? 'Размер окна предварительный' : null
  const canRequestWindow = !!windowRequest && agent?.contextCommand?.trim() === windowCommand
  const windowBlocked = agent?.enabled === false || model?.available === false || !sameModel(session.model ?? agent?.defaultModel)
    ? 'Команда недоступна для выбранной модели или профиля.'
    : contextCommandBlock(session, { connected, allowed, pendingStop, pendingDelivery, executionWaiting,
      profileRunning: running || agentBusy || estimateRefreshing })
  async function requestWindow() {
    if (!canRequestWindow || windowBlocked || busy || sentSinceOutboxRender.current ||
        sendingWindow.current || refreshingEstimate.current) return
    const state = getState()
    const chat = state.sessions.find(s => s.id === session.id)
    const profile = state.agents.find(a => a.id === session.agent)
    const currentModel = catalogModel(modelId, normModels(profile?.models))
    if (currentModel?.id !== model?.id || currentModel?.available === false ||
        (currentModel?.contextWindow && !currentModel.contextWindow.stale && currentModel.contextWindow !== model?.contextWindow)) return
    if (!chat || chat.agent !== session.agent || chat.model !== session.model || chat.cliModel !== session.cliModel ||
        profile?.contextCommand?.trim() !== windowCommand || profile.enabled === false || profile.defaultModel !== agent?.defaultModel ||
        chat.contextWindow !== session.contextWindow ||
        contextCommandBlock(chat, { ...windowActionAccess(state, chat.id), pendingDelivery, profileRunning: profileBusy(state.sessions, chat.agent) })) return
    sendingWindow.current = true
    setWindowSending(true)
    try { await deliver(chat.id, windowCommand, 'queue') }
    finally { sendingWindow.current = false; setWindowSending(false) }
  }
  const hint = ['Контекст', estimated && 'оценка', pctLabel, usage, pctLabel && basis, remaining, limitNote].filter(Boolean).join(' · ')
  const load = modelId ? modelLoad(model, Math.max(now, Date.now())) : undefined
  const loadText = load?.text
  const missingLoad = !load || (load.level === 'unknown' && !load.stale)
  const turn = { input: ctx?.lastTurn?.input ?? ctx?.input, output: ctx?.lastTurn?.output ?? ctx?.output, cached: ctx?.lastTurn?.cacheRead ?? ctx?.cached }
  const summary = <>
    <div className="ctx-head">
      <strong>Контекст{estimated ? ' · оценка' : ''}</strong>
      {pctLabel && <span className="num">{pctLabel}</span>}
      {open && <button className="icon-btn icon-btn-sm" type="button" aria-label="Закрыть сведения о контексте"
        onClick={() => { setOpen(false); btn.current?.focus({ preventScroll: true }) }}><X aria-hidden /></button>}
    </div>
    {pct != null && <div className="ctx-bar" data-level={level} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100,pct)} aria-label={basis} aria-valuetext={hint}>
      <span style={{ width: `${Math.min(100,pct)}%` }} />
    </div>}
    {(!open || !compression || gaugeUsed != null) && <div className="ctx-usage">
      {open && compressed ? <span role="status">Сжатие завершено · ≈ {compactionSummary(compressed.before, compressed.after)}</span>
        : <span className="num">{usage}</span>}
      {limitLabel && <small className="muted">{basis}{(compressed || pct == null) && ' · ' + limitLabel}</small>}
    </div>}
    {remaining && <small className="muted num">{remaining} токенов</small>}
    {limitNote && <small className={window?.stale ? 'ctx-stale' : 'muted'}>{limitNote}</small>}
    {open && missingLoad
      ? <small className="muted">CLI не передал данные о загрузке модели. Команда <code>/context</code> их не возвращает.</small>
      : loadText && <small className="muted">{loadText}</small>}
    {session.context && !ctx && <small className="muted">Расход другой модели или профиля не учитывается.</small>}
  </>
  return (
    <>
      <div className="ctx-anchor" onMouseEnter={() => setPreview(!open)} onMouseLeave={() => setPreview(false)}
        onFocus={() => setPreview(!open)} onBlur={() => setPreview(false)} onKeyDown={e => { if (e.key === 'Escape') setPreview(false) }}>
      <button ref={btn} type="button" className="ctx-ring" data-level={level} data-compressed={!!compressed || undefined} aria-label={hint} aria-expanded={open} aria-haspopup="dialog"
        aria-description={loadText} data-show-count={usageOnly || undefined}
        onClick={() => { setPreview(false); setOpen(!open) }}>
        {usageOnly && <span className="ctx-used-count" aria-hidden>{tokens(gaugeUsed)}</span>}
        <svg viewBox="0 0 18 18" width="18" height="18" aria-hidden>
          <circle cx="9" cy="9" r={R} className="ctx-track" />
          {share != null && share > 0 && <circle cx="9" cy="9" r={R} className="ctx-fill" strokeDasharray={C} strokeDashoffset={C * (1 - share)} transform="rotate(-90 9 9)" />}
        </svg>
      </button>
      {preview && !open && <div className="ctx-preview" aria-hidden="true">{summary}
        {pct == null && !limitNote && shownWindow && <small>Окно {shownWindow}</small>}
      </div>}
      </div>
      <Popover anchor={btn} open={open} onClose={() => setOpen(false)} placement="top-end" label="Контекст" className="ctx-pop">
        {summary}
        {compressedThrough != null && !compressed && <small role="status">Сжатие завершено</small>}
        {compression?.state === 'running' && <small role="status"><CompressionActivity session={session} /></small>}
        {compression?.state === 'stopped' && <small role="status">Сжатие остановлено.</small>}
        {compression?.state === 'failed' && <small role="status">Не удалось сжать контекст.</small>}
        {canRequestWindow && <div className="ctx-window-action">
          <Button size="sm" busy={windowSending} disabled={!!windowBlocked || busy} aria-describedby={windowHelpId}
            onClick={() => void requestWindow()}>
            {windowRequest === 'fallback' ? 'Уточнить размер окна' : 'Получить размер окна'}
          </Button>
          <small className="muted" id={windowHelpId}>Отправит <code>/context</code> в этот чат.
            {windowBlocked && <> {windowBlocked}</>}</small>
        </div>}
        <details className="ctx-info">
          <summary>Модель и полное окно</summary>
        <dl className="ctx-rows">
          <dt>Полное окно</dt><dd className="num">{window ? `${window.precision === 'approximate' ? '≈' : ''}${shownWindow} · ${windowSources[window.source]}`
            : shownWindow ?? 'CLI пока не сообщил размер'}</dd>
          <dt>{session.cliModel ? 'Модель CLI' : session.model ? 'Выбрана' : 'По умолчанию'}</dt>
          <dd>{model?.label && model.label !== modelId ? `${model.label} (${modelId})` : modelId ?? 'Не определена'}</dd>
            {(turn.input != null || turn.output != null) && (
              <><dt>Последний ход</dt><dd className="num">
                {[turn.input != null && `вход ${tokens(turn.input)}`, turn.output != null && `выход ${tokens(turn.output)}`, turn.cached && `из кэша ${tokens(turn.cached)}`].filter(Boolean).join(' · ')}
              </dd></>
            )}
            {session.cliModel && session.model && session.model !== session.cliModel && <><dt>Запрошена</dt><dd>{session.model}</dd></>}
          </dl>
        </details>
        {open && !session.virtual && <ContextAnalysis key={[session.id, modelId, session.turnCount, session.compression?.state].join('/')}
          sessionId={session.id} model={modelId} liveUsed={used} liveAt={ctx?.at} running={waiting} blocked={blocked || !connected || !allowed || pendingDelivery || pendingStop || windowSending}
          profileRunning={agentBusy} onRefreshing={markEstimateRefreshing} canReport={!!agent?.contextCommand?.trim() && agent.enabled}
          compressedThrough={compressedThrough}
          limit={gauge?.limit ?? window?.limit} basis={basis} />}
        {!session.virtual && compress && <footer className="ctx-actions">
          <Button size="sm" icon={<Minimize2 />} disabled={cannotSend || busy}
            onClick={() => void compressContext()}>Сжать контекст</Button>
          {cannotSend && !compression && <small className="muted">{blocked ? 'Сжатие сейчас недоступно.' : 'Сжатие доступно после ответа агента.'}</small>}
        </footer>}
      </Popover>
    </>
  )
}
