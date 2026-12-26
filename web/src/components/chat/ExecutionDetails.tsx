import { useRef, useState } from 'react'
import { Bot, ChevronDown, Workflow, X } from 'lucide-react'
import { showPanel } from '../../store'
import { needsPullReview } from '../../lib/sessionState'
import type { Session } from '../../types'
import { IconButton, Popover } from '../ui'

const grades: Record<string, string> = {
  fast: 'быстрые задачи', explore: 'поиск и анализ', review: 'ревью',
  strong: 'сложные задачи', senior: 'сложные задачи', middle: 'реализация', default: 'основная',
}

export function ExecutionDetails({ session }: { session: Session }) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const route = session.workRoute
  const plan = session.orchestrationPlan
  const selected = session.modelSelection
  if (!route && !plan && !selected?.grade) return null
  const team = route?.executionMode === 'team' || (plan?.nodes.length ?? 0) > 1
  const assessment = plan ? undefined : route?.assessmentStatus
  const label = route?.state === 'selection_required' || assessment === 'selection_required' ? 'Нужен выбор'
    : assessment === 'unresolved' ? 'Объём не определён'
    : assessment === 'ended' ? 'Ход завершён'
    : assessment === 'working' ? 'Выполняется в этом чате'
    : assessment === 'inactive' && !session.interrupted?.noticeOnly && !needsPullReview(session) ? 'Детали хода'
    : assessment === 'pending' || route?.assessmentPending && !plan ? 'Оценка задачи'
    : route?.executionMode === 'plan' ? 'Только план' : team ? 'Команда'
    : session.parentId ? 'Исполнитель' : route?.strategy === 'direct' ? 'Ответ в чате' : 'Один агент'
  const Icon = team ? Workflow : Bot
  const model = session.cliModel || selected?.chosen || session.model
  const accepted = plan?.nodes.filter(n => n.state === 'accepted').length
  return <>
    <button ref={anchor} type="button" className="btn btn-ghost btn-sm execution-trigger" aria-haspopup="dialog"
      aria-expanded={open} aria-label={'Как выполняется задача · ' + label} data-tip={'Как выполняется задача · ' + label} onClick={() => setOpen(!open)}>
      <Icon aria-hidden /><span>{label}</span><ChevronDown aria-hidden />
    </button>
    <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} placement="bottom-end" label="Как выполняется задача" className="execution-info">
      <div className="sb-mcp-head"><strong>{label}</strong>
        <IconButton label="Закрыть" icon={<X />} onClick={() => { setOpen(false); anchor.current?.focus() }} />
      </div>
      {route?.reason && <p>{route.reason}</p>}
      <dl>
        {model && <><dt>{session.cliModel ? 'Модель' : 'Выбрана'}</dt><dd>{model}</dd></>}
        {selected?.grade && <><dt>Назначение</dt><dd>{grades[selected.grade] ?? selected.grade}</dd></>}
        {plan && <><dt>Принято</dt><dd>{accepted} из {plan.nodes.length}</dd></>}
      </dl>
      {selected?.reason && <p>{selected.reason}</p>}
      {plan && <button className="btn" type="button" onClick={() => { setOpen(false); showPanel('overview') }}>Открыть план</button>}
    </Popover>
  </>
}
