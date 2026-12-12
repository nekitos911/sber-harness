import { Info, ListTree, SquareTerminal } from 'lucide-react'
import { Disclosure } from '../ui'
import { Markdown } from '../Markdown'
import { planNotice } from '../../lib/planNotice'

export function TechnicalMessage({ text, source, harness = false, tasks, contextCompactions = false }: {
  text: string; source: string; harness?: boolean; tasks?: { id: string; title: string }[]; contextCompactions?: boolean
}) {
  const plan = harness ? planNotice(text) : null
  const [first, ...more] = text.trim().split(/\r?\n/)
  const fold = (more.some(Boolean) || first.length > 200) && !contextCompactions
  if (harness && first.startsWith('Фоновая команда')) {
    return <Disclosure className="shell-notice" chevron="end" summary={<><SquareTerminal aria-hidden /><span>{first.replaceAll(String.fromCharCode(96), '')}</span></>}>
      <Markdown text={more.join('\n')} />
    </Disclosure>
  }
  const taskNames = new Map(tasks?.filter(task => task.title && task.title !== task.id).map(task => [task.id, task.title]))
  const states = plan && [...new Set(plan.groups.map(group => group.state))]
  return <article className="technical-message" data-plan={!!plan || undefined} aria-label={plan ? 'Итог плана' : source}>
    {plan ? <ListTree aria-hidden /> : <Info aria-hidden />}
    <div className="technical-content">
      <small className={harness && !plan ? 'technical-source' : 'sr-only'}>{source}</small>
      {plan ? <>
        <div className="technical-plan-head"><strong>Проверка результатов</strong><span>Принято {plan.accepted} из {plan.total}</span></div>
        <ul className="technical-plan">{states?.map(state => {
          const groups = plan.groups.filter(group => group.state === state)
          return <li key={state} data-state={state}>
            <div><strong>{groups[0].label}</strong> · {groups.reduce((n, group) => n + group.ids.length, 0)}</div>
            {groups.map(group => <div key={group.reason}>
              {group.ids.some(id => taskNames.has(id)) && <ul className="technical-tasks">{group.ids.map(id =>
                taskNames.has(id) && <li key={id}>{taskNames.get(id)}</li>)}</ul>}
              {group.reason && <p>{group.reason}</p>}
            </div>)}
          </li>
        })}</ul>
        <details><summary>Исходное сообщение</summary><pre>{text}</pre></details>
      </> : fold ? <details><summary>{first.length > 200 ? first.slice(0, 199) + '…' : first}</summary>
        <Markdown text={first.length > 200 ? text : more.join('\n')} /></details>
        : <Markdown text={text} contextCompactions={contextCompactions} />}
    </div>
  </article>
}
