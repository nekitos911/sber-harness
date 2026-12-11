import { useMemo, useState } from 'react'
import { FolderGit2, GitCompare, Info, ListTree } from 'lucide-react'
import { StateIcon } from './bits'
import type { SessionPlan } from '../types'
import { groupPlanNodes, type nodeFacts, planCounts } from '../lib/planProgress'
import { planCaption } from '../lib/planCaption'
import { workerName } from '../lib/workerName'
import { toolRunSummary } from '../lib/toolRun'
import { loadDraft, saveDraft } from '../lib/draft'
import { openSession, openWorktreeOverview, showPanel, useStore } from '../store'
import { PagedList } from './PagedList'
import { Disclosure } from './ui'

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

export function PlanProgress({ plan, live = false, title }: { plan: SessionPlan; live?: boolean; title?: string }) {
  const counts = planCounts(plan)
  const key = `plan:${plan.id}:${counts.settled ? 'settled' : 'active'}`
  return <PlanBlock key={key} plan={plan} live={live} title={title} counts={counts} storageKey={key} />
}

function PlanBlock({ plan, live, title, counts, storageKey }: { plan: SessionPlan; live: boolean; title?: string; counts: ReturnType<typeof planCounts>; storageKey: string }) {
  const [open, setOpen] = useState(() => live ? loadDraft<boolean>(storageKey) ?? !counts.settled : false)
  const sessions = useStore(st => st.sessions)
  const waits = useStore(st => st.executionBudget?.waitReasons)
  const connected = useStore(st => st.conn === 'open')
  const groups = useMemo(() => groupPlanNodes(plan, sessions, waits, connected), [plan, sessions, waits, connected])
  const running = groups.find(group => group.key === 'running')?.rows.length ?? 0
  const issues = groups.filter(group => ['attention', 'blocked', 'failed', 'unknown', 'interrupted'].includes(group.key))
    .reduce((count, group) => count + group.rows.length, 0)
  return <Disclosure className={`ov-plan plan-progress${live ? ' chat-plan' : ''}`} open={open} onToggle={next => {
    setOpen(next)
    if (live) saveDraft(storageKey, next)
  }} summary={<>
    <ListTree aria-hidden /><strong className="plan-label ellipsis" title={title}>Команда</strong>
    {!connected && !counts.settled && <span className="muted">Связь потеряна</span>}
    {running > 0 && <span className="muted">Работают {running}</span>}
    <span className="num">Принято {counts.accepted} из {plan.nodes.length}</span>
    {!open && issues > 0 && <span className="muted">Требуют внимания {issues}</span>}
  </>}>
    <div className="plan-node-list">
    {plan.nodes.some(n => n.dependencies?.length) && <details className="plan-dependencies">
      <summary>Связи шагов</summary>
      <ul>{plan.nodes.filter(n => n.dependencies?.length).map(n => <li key={n.id}>
        {n.dependencies!.map(id => plan.nodes.find(dep => dep.id === id)?.goal.split('\n')[0] ?? id).join(', ')} → {n.goal.split('\n')[0]}
      </li>)}</ul>
    </details>}
    {groups.map(group => <PlanGroup key={group.key} group={group} plan={plan} />)}
    </div>
  </Disclosure>
}

function PlanGroup({ group, plan }: { group: ReturnType<typeof groupPlanNodes>[number]; plan: SessionPlan }) {
  const [open, setOpen] = useState(plan.nodes.length <= 5 && group.key === 'running')
  return <section className="plan-group" data-group={group.key} aria-label={group.label}>
    <button className="plan-group-toggle" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span aria-hidden>{open ? '▾' : '▸'}</span>{group.label} <span className="num">{group.rows.length}</span>
    </button>
    {open && <PagedList size={8} items={group.rows} render={({ node, status }) => <NodeRow key={node.id} node={node} status={status} plan={plan} />} />}
  </section>
}
