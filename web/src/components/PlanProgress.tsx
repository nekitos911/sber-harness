import { useMemo, useRef, useState } from 'react'
import { ChevronUp, FolderGit2, GitCompare, Info, ListTree, X } from 'lucide-react'
import { StateIcon, statusText } from './bits'
import type { Session, SessionPlan } from '../types'
import { groupPlanNodes, type nodeFacts } from '../lib/planProgress'
import { openPlanItems, planSummary } from '../lib/planSummary'
import { planCaption } from '../lib/planCaption'
import { workerName } from '../lib/workerName'
import { toolRunSummary } from '../lib/toolRun'
import { openSession, openWorktreeOverview, showPanel, useStore } from '../store'
import { ScrollList } from './ScrollList'
import { Button, Disclosure, IconButton, Popover } from './ui'

type PlanNode = SessionPlan['nodes'][number]
const integrationLabel = {
  merged: 'Изменения объединены, требуется проверка', identical_edits: 'Совпадающие правки учтены',
  text_conflict: 'Обнаружен конфликт интеграции', checks_failed: 'Проверка объединённого результата не прошла',
  verified: 'Объединённый результат проверен', unknown: 'Исход интеграции требует сверки',
} as const

function NodeRow({ node, plan, status }: { node: PlanNode; plan: SessionPlan; status: ReturnType<typeof nodeFacts> }) {
  const session = useStore(st => node.sessionId ? st.sessions.find(s => s.id === node.sessionId) : undefined)
  const activity = useStore(st => {
    if (!session || status.group !== 'running' || session.lastEventKind !== 'tool_running') return ''
    const tool = st.messages[session.id]?.findLast(m => m.kind === 'tool')
    return tool?.tool?.status === 'running' ? toolRunSummary([tool], true, session.cwd) : ''
  })
  const path = node.integrationPath || session?.worktreePath || session?.cwd
  const { primary: title, secondary, details } = workerName(session, plan, node)
  const detail = node.evidence?.summary
  const [expanded, setExpanded] = useState(false)
  const hasDetails = !!(detail || node.attemptRevision || node.dependencies?.length || title !== node.goal || node.workspace || session?.branch || node.reason || node.integrationOutcome)
  const state = status.label
  const caption = planCaption(activity || secondary, title, node.workspace)
  return <div className="plan-node" data-state={status.group} data-node-id={node.id}>
    <div className="plan-node-head">
      <button type="button" className="plan-node-title" onClick={() => session ? openSession(session.id) : setExpanded(!expanded)}
        aria-expanded={session ? undefined : expanded} title={`${details}\n${state}`}>
        <span className="plan-state"><StateIcon state={status.icon} label={state} /></span>
        <span>{title}{caption && <span className="plan-secondary"> · {caption}</span>}</span>
      </button>
      <span className="plan-actions" data-expanded={expanded || undefined}>
        {path && <>
          <button type="button" className="icon-btn icon-btn-sm" aria-label={`Рабочее дерево: ${title}`} data-tip={path}
            onClick={() => { openWorktreeOverview(path); showPanel('files') }}><FolderGit2 aria-hidden /></button>
          <button type="button" className="icon-btn icon-btn-sm" aria-label={`Изменения: ${title}`} data-tip="Изменения в рабочей копии"
            onClick={() => { openWorktreeOverview(path); showPanel('changes') }}><GitCompare aria-hidden /></button>
        </>}
        {session && hasDetails && <button type="button" className="icon-btn icon-btn-sm" aria-expanded={expanded} aria-label={`Подробности шага: ${title}`}
          data-tip="Подробности шага" onClick={() => setExpanded(!expanded)}><Info aria-hidden /></button>}
      </span>
    </div>
    {expanded && <div className="plan-node-details">
      <p>{state}</p>
      {node.reason && <p>{node.reason}</p>}
      {(node.workspace || session?.branch) && <p>{[node.workspace, session?.branch].filter(Boolean).join(' · ')}</p>}
      {title !== node.goal && <p>{node.goal}</p>}
      {node.attemptRevision && <p>Попытка по редакции плана {node.attemptRevision}</p>}
      {!!node.dependencies?.length && <p>Зависит от {node.dependencies.map(id => plan.nodes.find(n => n.id === id)?.goal.split('\n')[0] ?? id).join(', ')}</p>}
      {node.integrationOutcome && <>
        <p>{integrationLabel[node.integrationOutcome.kind]}</p>
        {!!node.integrationOutcome.conflicts?.length && <p>{node.integrationOutcome.conflicts.join(', ')}</p>}
        {node.integrationOutcome.repairSessionId && node.integrationOutcome.repairSessionId !== node.sessionId &&
          <button type="button" className="link-btn" onClick={() => openSession(node.integrationOutcome!.repairSessionId!)}>Открыть чат интеграции</button>}
      </>}
      {detail && <p>{detail}</p>}
    </div>}
  </div>
}

export function PlanProgress({ plan, owner, live = false }: { plan?: SessionPlan; owner?: Session; live?: boolean }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const sessions = useStore(st => st.sessions)
  const waits = useStore(st => st.executionBudget?.waitReasons)
  const connected = useStore(st => st.conn === 'open')
  const groups = useMemo(() => plan ? groupPlanNodes(plan, sessions, waits, connected) : [], [plan, sessions, waits, connected])
  const items = useMemo(() => openPlanItems(owner?.planOpen), [owner?.planOpen])
  if (!groups.length && !items.length) return null
  const { progress, status, remaining, current } = planSummary(groups, items.length, connected, plan?.settledAt)
  const label = groups.length ? 'План команды' : 'План GigaCode'
  const chatStatus = owner && connected ? `Чат · ${statusText(owner)}` : ''
  const preview = [status || (!groups.length && chatStatus), current].filter(Boolean).join(' · ')
  const summary = <span className="plan-summary">
    <span className="plan-count num">{progress}</span>
    {preview && <span className="plan-preview ellipsis">{preview}</span>}
  </span>
  const content = <div className="plan-node-list">
    {plan && groups.length > 0 && <>
      <p className="plan-totals">{progress} · Осталось {remaining}{status && ` · ${status}`}</p>
      {groups.map(group => <PlanGroup key={group.key} group={group} plan={plan} />)}
      <PlanDependencies plan={plan} />
    </>}
    {items.length > 0 && <section className="plan-native">
      <h4>Открытые пункты GigaCode · {items.length}</h4>
      <p className="plan-totals">{chatStatus || 'Нет связи'}</p>
      <ScrollList items={items} size={8} search={items.length > 12 ? { label: 'Поиск по пунктам', text: item => item.text } : undefined}
        render={item => <div key={item.index} className="plan-native-row">{item.text}</div>} />
    </section>}
  </div>
  if (!live) return <Disclosure className="ov-plan plan-progress" summary={<><strong>{label}</strong>{summary}</>}>{content}</Disclosure>
  return <>
    <Button ref={anchor} size="sm" variant="ghost" className="chat-activity-toggle plan-trigger"
      aria-label={[label, progress, preview].filter(Boolean).join(' · ')}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}
      tip={[label, progress, preview].filter(Boolean).join(' · ')}>
      <ListTree aria-hidden /><span>План</span>{summary}<ChevronUp aria-hidden className="chat-activity-chevron" />
    </Button>
    <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} placement="top-center" preferAbove
      className="chat-activity-pop plan-pop" label={label}>
      <div className="plan-pop-head">
        <strong>{label}</strong>
        <IconButton size="sm" label="Закрыть план" icon={<X />} onClick={() => { setOpen(false); anchor.current?.focus() }} />
      </div>
      {content}
    </Popover>
  </>
}

function PlanDependencies({ plan }: { plan: SessionPlan }) {
  const linked = plan.nodes.filter(n => n.dependencies?.length)
  if (!linked.length) return null
  const goals = new Map(plan.nodes.map(n => [n.id, n.goal.split('\n')[0]]))
  return <details className="plan-dependencies">
    <summary>Связи шагов</summary>
    <ul>{linked.map(n => <li key={n.id}>
      {n.dependencies!.map(id => goals.get(id) ?? id).join(', ')} → {goals.get(n.id)}
    </li>)}</ul>
  </details>
}

function PlanGroup({ group, plan }: { group: ReturnType<typeof groupPlanNodes>[number]; plan: SessionPlan }) {
  const [open, setOpen] = useState(group.key === 'running' || group.key === 'attention')
  return <section className="plan-group" data-group={group.key} aria-label={group.label}>
    <button className="plan-group-toggle" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span aria-hidden>{open ? '▾' : '▸'}</span>{group.label} <span className="num">{group.rows.length}</span>
    </button>
    {open && <ScrollList size={8} items={group.rows}
      search={group.rows.length > 12 ? { label: 'Поиск по шагам', text: ({ node }) => [node.goal, node.workspace, node.reason].join(' ') } : undefined}
      render={({ node, status }) => <NodeRow key={node.id} node={node} status={status} plan={plan} />} />}
  </section>
}
