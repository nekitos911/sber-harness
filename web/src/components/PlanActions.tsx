import { useEffect, useState } from 'react'
import { Archive, RotateCcw } from 'lucide-react'
import { api, errorText } from '../api'
import { toast } from '../store'
import { safePlanText } from '../lib/planSummary'
import type { Session, SessionPlan } from '../types'
import { Button, Dialog } from './ui'

type Choices = {
  planId: string; revision: number; turn: number; retryable: string[]; canRetire: boolean
  trackingTaskId?: string; reason?: string; shellAfter: boolean
}
export type PlanChoice = { offer: Choices; action: 'retry' | 'retire' }
type Props = { owner: Session; plan: SessionPlan }

const route = (id: string) => '/sessions/' + encodeURIComponent(id) + '/plan-actions'

export function PlanActionBar({ owner, plan, choose }: Props & { choose: (value: PlanChoice) => void }) {
  const [offer, setOffer] = useState<Choices>()
  const [error, setError] = useState('')
  const waitingForMcp = plan.nodes.some(n => n.waitReason === 'required_mcp')
  useEffect(() => {
    const controller = new AbortController()
    setOffer(undefined)
    setError('')
    api<Choices>('GET', route(owner.id), undefined, { signal: controller.signal }).then(
      result => { if (!controller.signal.aborted && result.planId === plan.id && result.revision === plan.revision) setOffer(result) },
      e => { if (!controller.signal.aborted) setError(errorText(e)) })
    return () => controller.abort()
  }, [owner.id, owner.status, owner.turnCount, owner.queued, owner.turnClosing, plan.id, plan.revision, plan.settledAt, waitingForMcp])
  if (error) return <small role="alert" className="field-error">{error}</small>
  if (!offer) return null
  return <div className="plan-decision-bar">
    {offer.reason ? <small>{offer.reason}</small>
      : plan.settledAt ? <small>Попытки завершены. История и файлы сохранены.</small>
        : offer.canRetire ? <small>Ни один шаг не начался. Можно закрыть план и составить новый.</small> : null}
    {!!offer.retryable.length && <Button size="sm" icon={<RotateCcw />} onClick={() => choose({ action: 'retry', offer })}>
      Повторить шаги…
    </Button>}
    {offer.canRetire && <Button size="sm" icon={<Archive />} onClick={() => choose({ action: 'retire', offer })}>
      Закрыть план…
    </Button>}
  </div>
}

export function PlanDecision({ owner, plan, choice, onClose }: Props & { choice: PlanChoice; onClose: () => void }) {
  const [selected, setSelected] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { action, offer } = choice
  const retry = action === 'retry'
  const stale = offer.planId !== plan.id || offer.revision !== plan.revision || offer.turn !== owner.turnCount
  const submit = async () => {
    if (busy || stale || retry && !selected.length) return
    setBusy(true)
    setError('')
    try {
      await api('POST', route(owner.id), { action, planId: offer.planId, revision: offer.revision, turn: offer.turn,
        ...(retry && { nodeIds: selected }) })
      toast(retry ? 'Шаги переданы планировщику' : 'План закрыт. Можно продолжать в этом чате.', 'ok')
      onClose()
    } catch (e) { setError(errorText(e)) }
    finally { setBusy(false) }
  }
  return <Dialog title={retry ? 'Повторить шаги плана' : 'Закрыть план команды?'}
    submitLabel={retry ? 'Повторить (' + selected.length + ')' : 'Закрыть план'} busy={busy} lockWhileBusy
    disabled={stale || retry && !selected.length} onSubmit={() => void submit()} onClose={onClose}>
    {retry ? <>
      <p>Проверьте результаты прежних попыток. Для выбранных шагов будут запущены новые исполнители. Возможны повторные вызовы внешних сервисов и расход токенов.</p>
      <div className="plan-decision-list">
        {plan.nodes.map((n, i) => offer.retryable.includes(n.id) && <label key={n.id}>
          <input type="checkbox" checked={selected.includes(n.id)} disabled={busy} onChange={() =>
            setSelected(old => old.includes(n.id) ? old.filter(id => id !== n.id) : [...old, n.id])} />
          <span>{i + 1}. {safePlanText(n.goal)}<small>{[n.workspace, n.taskId, n.id].filter(Boolean).join(' · ')}</small></span>
        </label>)}
      </div>
      <p className="muted">Шаги, ожидавшие результата, смогут продолжиться после его приёмки. Предыдущие рабочие деревья сохранятся.</p>
    </> : <>
      <p>План уйдёт в историю с текущими результатами. Невыполненные шаги останутся непринятыми. Чаты, файлы и рабочие деревья сохранятся.</p>
      {offer.trackingTaskId && <p>Карточка {offer.trackingTaskId} останется на доске без назначения координатору.</p>}
      <p>{offer.shellAfter ? 'На следующем ходе доступен терминал общей папки.' :
        'Инструменты следующего хода определят настройки профиля и режим доступа.'} В этом чате можно будет создать новый план.</p>
    </>}
    {(error || stale) && <p role="alert" className="field-error">{error || 'План изменился. Откройте список заново.'}</p>}
  </Dialog>
}
