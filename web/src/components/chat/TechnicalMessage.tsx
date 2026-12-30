import { useId, useState } from 'react'
import { Check, ChevronRight, CircleCheck, Info, ListTree, SquareTerminal, TriangleAlert } from 'lucide-react'
import { Disclosure } from '../ui'
import { Markdown } from '../Markdown'
import { planNotice } from '../../lib/planNotice'
import { stepCaption } from '../../lib/planCaption'
import { numberedRoles } from '../../lib/workerName'
import type { Message } from '../../types'
import { openSession, useStore } from '../../store'

function ResultStep({ task, state, showProject }: {
  task: NonNullable<Message['planTasks']>[number]; state: string; showProject: boolean
}) {
  const chat = useStore(st => task.sessionId && st.sessions.find(s => s.id === task.sessionId && !s.archived)?.id)
  const name = stepCaption(task.title, task.role)
  const content = <>
    {state === 'accepted' && <Check aria-hidden />}
    <span className="ellipsis">{name}</span>
    {showProject && task.project && <span className="muted ellipsis">{task.project}</span>}
    {chat && <ChevronRight className="chev" aria-hidden />}
  </>
  return <li>
    {chat ? <button type="button" className="result-step" aria-label={'Открыть чат · ' + name} data-tip={task.title}
      onClick={() => openSession(chat)}>{content}</button>
      : <div className="result-step" data-tip={task.title}>{content}</div>}
    {state === 'accepted' && task.summary && <span className="plan-result-summary">{task.summary}</span>}
    {task.verification === 'review_only' && <small>Принято по ревью. Автопроверка не подтверждена.</small>}
    {task.verification === 'tests_skipped' && <small>Тесты пропущены по запросу.</small>}
  </li>
}

export function TechnicalMessage({ text, source, harness = false, tasks, contextCompactions = false }: {
  text: string; source: string; harness?: boolean; tasks?: Message['planTasks']; contextCompactions?: boolean
}) {
  const [open, setOpen] = useState(false)
  const detailsId = useId()
  const plan = harness ? planNotice(text) : null
  const [first, ...more] = text.trim().split(/\r?\n/)
  const fold = (more.some(Boolean) || first.length > 200) && !contextCompactions
  const steps = first === 'План:' && more.length > 0
  const heading = steps ? 'План' : open && first.length > 200 ? 'Свернуть сообщение' : first
  if (harness && first.startsWith('Фоновая команда')) {
    return <Disclosure className="shell-notice" chevron="end" summary={<><SquareTerminal aria-hidden /><span>{first.replaceAll(String.fromCharCode(96), '')}</span></>}>
      <Markdown text={more.join('\n')} />
    </Disclosure>
  }
  const roles = open && tasks ? numberedRoles(tasks, task => task.role) : undefined
  const results = open ? tasks?.map(task => roles?.has(task.id) ? { ...task, role: roles.get(task.id) } : task) : undefined
  const taskNames = new Map(results?.filter(task => task.title).map(task => [task.id, task]))
  const complete = plan && plan.total > 0 && plan.accepted === plan.total
  const failed = plan?.groups.some(group => group.state === 'failed' || group.state === 'blocked')
  const title = complete ? 'План выполнен' : failed ? 'План с ошибками' : 'Итог плана'
  const hasReports = results?.some(task => task.summary)
  const assignments = open && plan && <>
    {results?.map(task => <p key={task.id}><strong>{task.role || task.id}</strong> · {task.title}</p>)}
    <pre>{text}</pre>
  </>
  const project = tasks?.length && tasks.every(t => t.project === tasks[0].project) ? tasks[0].project : ''
  const states = plan && [...new Set(plan.groups.map(group => group.state))]
  return <article className="technical-message" data-plan={!!plan || undefined} data-fold={fold || undefined} aria-label={plan ? 'Итог плана' : source}>
    {!plan && (steps ? <ListTree aria-hidden /> : <Info aria-hidden />)}
    <div className="technical-content">
      <small className={harness && !plan ? 'technical-source' : 'sr-only'}>{source}</small>
      {plan ? <>
        <button type="button" className="technical-plan-head" aria-expanded={open} aria-controls={detailsId}
          aria-label={`${failed ? title : 'Итог плана'}. Принято ${plan.accepted} из ${plan.total}. Подробности`} onClick={() => setOpen(!open)}>
          <span className="plan-result-icon" data-complete={complete || undefined} data-failed={failed || undefined}>
            {complete ? <CircleCheck aria-hidden /> : failed ? <TriangleAlert aria-hidden /> : <ListTree aria-hidden />}
          </span>
          <span className="plan-result-text">
            <span className="ellipsis"><strong>{title}</strong>{project && <span className="plan-result-project"> · {project}</span>}</span>
            <span className="num"><span className="plan-count-label">Принято </span>{plan.accepted} из {plan.total}</span>
          </span>
          <ChevronRight className="chev" aria-hidden />
        </button>
        <div className="plan-result-details" id={detailsId} hidden={!open}>
          {open && <ul className="technical-plan">{states?.map(state => {
            const groups = plan.groups.filter(group => group.state === state)
            return <li key={state} data-state={state}>
              {!complete && <div><strong>{groups[0].label}</strong> · {groups.reduce((n, group) => n + group.ids.length, 0)}</div>}
              {groups.map(group => <div key={group.reason}>
                {group.ids.some(id => taskNames.has(id)) && <ul className="technical-tasks">{group.ids.map(id =>
                  taskNames.has(id) && <ResultStep key={id} state={state} task={taskNames.get(id)!} showProject={!project} />)}</ul>}
                {group.reason && <p>{group.reason}</p>}
              </div>)}
            </li>
          })}</ul>}
          {open && <div className="plan-assignments" data-reports={hasReports || undefined}>
            {hasReports ? <Disclosure className="technical-note" chevron="end" summary="Поручения и статусы">
              {assignments}
            </Disclosure> : assignments}
          </div>}
        </div>
      </> : fold ? <Disclosure className="technical-note" chevron="end" open={open} onToggle={setOpen}
        summary={<span className="ellipsis">{heading}</span>}>
        <Markdown text={first.length > 200 ? text : more.join(steps ? '\n\n' : '\n')} />
      </Disclosure>
        : <Markdown text={text} contextCompactions={contextCompactions} />}
    </div>
  </article>
}
