import { useRef, useState } from 'react'
import { useStore } from '../../store'
import { tryApi } from '../../api'
import { catalogModel } from '../../lib/models'
import { deliver } from '../../lib/outbox'
import { tokens } from '../../lib/format'
import { normModels, useSettings } from '../../lib/agents'
import type { Session } from '../../types'
import { Button, Popover } from '../ui'

const R = 7
const C = 2 * Math.PI * R

/**
 * How full the model's context window is: a small ring left of «Отправить» (neutral < 60 %, amber to 85 %, red above),
 * The popover also works before the CLI reports usage.
 */
export function ContextRing({ session, running }: { session: Session; running: boolean }) {
  const agent = useStore((s) => s.agents.find((a) => a.id === session.agent))
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState(false)
  const [busy, setBusy] = useState(false)
  const [checking, setChecking] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  const grades = useSettings()?.agents?.[session.agent]?.modelGrades ?? {}
  const used = session.context?.tokens
  const compress = agent?.compressCommand
  const ctx = session.context
  // the chat's model, else what the CLI reported it runs, else the agent's default (a grade is not a model id)
  const modelId = session.cliModel || session.model || agent?.defaultModel || (grades.default && agent?.models?.some((m) => (typeof m === 'string' ? m : m.id) === grades.default) ? grades.default : null)
  const limit = session.contextLimit
  // a model whose window is unknown (not in its name, not in the catalogue): the tokens still show, without a share
  const share = limit && used != null ? Math.min(1, used / limit) : null
  const usedLabel = used == null ? '—' : tokens(used)
  const pct = share == null ? null : Math.round(share * 100)
  const level = share == null ? 'unknown' : share > 0.85 ? 'high' : share >= 0.6 ? 'mid' : 'low'
  const hint = pct != null && limit ? `Контекст: ${pct}% (${usedLabel} из ${tokens(limit)})`
    : used != null ? `Контекст: ${usedLabel} токенов, размер окна неизвестен` : 'Контекст: расход токенов пока неизвестен'
  const turn = { input: ctx?.lastTurn?.input ?? ctx?.input, output: ctx?.lastTurn?.output ?? ctx?.output, cached: ctx?.lastTurn?.cacheRead ?? ctx?.cached }
  const model = catalogModel(modelId, normModels(agent?.models))
  const checkWindow = async () => {
    if (checking) return
    setChecking(true)
    try { await tryApi('GET', '/sessions/' + encodeURIComponent(session.id) + '/context') }
    finally { setChecking(false) }
  }
  const sendCompress = async () => {
    if (!compress) return
    setBusy(true)
    setOpen(false)
    try { await deliver(session.id, compress, 'queue') } finally { setBusy(false) }
  }
  const summary = <>
    <div className="ctx-head"><strong>Контекст</strong><span className="num">{limit ? `${usedLabel}/${tokens(limit)}` : usedLabel}</span></div>
    {pct != null && <div className="ctx-bar" data-level={level} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label="Заполнение контекста">
      <span style={{ width: `${pct}%` }} />
    </div>}
  </>
  return (
    <>
      <div className="ctx-anchor" onMouseEnter={() => setPreview(true)} onMouseLeave={() => setPreview(false)}
        onFocus={() => setPreview(true)} onBlur={() => setPreview(false)} onKeyDown={e => { if (e.key === 'Escape') setPreview(false) }}>
      <button ref={btn} type="button" className="ctx-ring" data-level={level} aria-label={hint} aria-expanded={open}
        onClick={() => { setPreview(false); setOpen(!open) }}>
        <svg viewBox="0 0 18 18" width="18" height="18" aria-hidden>
          <circle cx="9" cy="9" r={R} className="ctx-track" />
          {share != null && share > 0 && <circle cx="9" cy="9" r={R} className="ctx-fill" strokeDasharray={C} strokeDashoffset={C * (1 - share)} transform="rotate(-90 9 9)" />}
        </svg>
      </button>
      {preview && !open && <div className="ctx-preview" aria-hidden="true">{summary}{!limit && <small>Размер окна неизвестен</small>}</div>}
      </div>
      <Popover anchor={btn} open={open} onClose={() => setOpen(false)} placement="top-end" label="Контекст" className="ctx-pop">
        {summary}
        {used == null && <span className="muted">Агент пока не сообщил расход токенов.</span>}
        <dl className="ctx-rows">
          {(turn.input !== undefined || turn.output !== undefined) && (
            <><dt>Последний ход</dt><dd className="num">
              {[turn.input !== undefined && `вход ${tokens(turn.input)}`, turn.output !== undefined && `выход ${tokens(turn.output)}`, turn.cached && `из кэша ${tokens(turn.cached)}`].filter(Boolean).join(' · ')}
            </dd></>
          )}
          {session.tokensIn + session.tokensOut > 0 && <><dt>Всего в сессии</dt><dd className="num">вход {tokens(session.tokensIn)}, выход {tokens(session.tokensOut)}</dd></>}
          <dt>Модель</dt><dd>{model?.label ?? modelId ?? 'Модель не определена'} · {limit ? `окно ${tokens(limit)}` : 'размер окна неизвестен'}</dd>
        </dl>
        {compress && (
          <Button size="sm" busy={busy} disabled={running || busy} onClick={() => void sendCompress()} tip={running ? 'Дождитесь конца хода' : `Отправить агенту ${compress}`}>Сжать контекст</Button>
        )}
        {agent?.contextCommand && !limit && modelId && <Button size="sm" variant="ghost" busy={checking} disabled={checking}
          onClick={() => void checkWindow()} tip={`Запросить ${agent.contextCommand} для выбранной модели`}>Узнать размер окна</Button>}
      </Popover>
    </>
  )
}
